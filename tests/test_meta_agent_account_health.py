"""B11 read-only account health. No network and no card data."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.account_health import (
    ACCOUNT_STATUS,
    DISABLE_REASON,
    HEALTH_FLAG,
    build_snapshot,
    confirm_checklist,
    map_account_status,
    map_disable_reason,
    portal_shared_text,
    raise_alerts,
    read_account_health,
)
from ptt_meta.alert_dispatch import MemoryDispatchStore
from ptt_meta.audit_stub import AuditEvent


NOW = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)


class ListSink:
    def __init__(self) -> None:
        self.events: list[AuditEvent] = []

    def record(self, event: AuditEvent) -> None:
        self.events.append(event)


class TestFlagOff(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(HEALTH_FLAG, None)

    def test_flag_off_does_not_read(self) -> None:
        os.environ[HEALTH_FLAG] = "0"
        called = {"n": 0}

        def reader(_query: dict) -> dict:
            called["n"] += 1
            return {"account_status": 2}

        outcome = read_account_health({"external_account_id": "act"}, reader=reader)
        self.assertTrue(outcome["skipped"])
        self.assertEqual(called["n"], 0)
        self.assertFalse(outcome["writes_meta"])


class TestMapping(unittest.TestCase):
    def test_every_appendix_code(self) -> None:
        for code, name in ACCOUNT_STATUS.items():
            self.assertEqual(map_account_status(code), name)
        for code, name in DISABLE_REASON.items():
            self.assertEqual(map_disable_reason(code), name)
        self.assertEqual(map_disable_reason(2), "UNKNOWN_2")
        self.assertEqual(map_account_status(4), "UNKNOWN_4")


class TestAlerts(unittest.TestCase):
    def setUp(self) -> None:
        os.environ[HEALTH_FLAG] = "1"

    def tearDown(self) -> None:
        os.environ.pop(HEALTH_FLAG, None)

    def _body(self, **overrides: object) -> dict:
        body = {
            "account_status": 1,
            "disable_reason": 0,
            "spend_cap": 100,
            "amount_spent": 10,
            "balance": 5,
            "age": 40,
            "is_prepay_account": False,
            "funding_source_details": {"type": "card", "funding_ok": True},
            "ads": [],
        }
        body.update(overrides)
        return body

    def test_disabled_and_unsettled_are_critical_once(self) -> None:
        account = {"tenant_id": "t", "external_account_id": "act1"}
        for code in (2, 3):
            store = MemoryDispatchStore()
            snapshot = build_snapshot(account, self._body(account_status=code), now=NOW)
            self.assertIn(snapshot["account_status"], {"DISABLED", "UNSETTLED"})
            first = raise_alerts(snapshot, store)
            second = raise_alerts(snapshot, store)
            self.assertIn("account_status", first)
            self.assertEqual(second, [])
            self.assertEqual(len(store.rows), 2)
            self.assertTrue(all(row.severity == "critical" for row in store.rows))
            self.assertEqual({row.channel for row in store.rows}, {"in_app_ops", "zalo"})

    def test_active_with_none_is_quiet(self) -> None:
        snapshot = build_snapshot(
            {"tenant_id": "t", "external_account_id": "act"},
            self._body(),
            now=NOW,
        )
        self.assertEqual(raise_alerts(snapshot, MemoryDispatchStore()), [])

    def test_spend_cap_bands_and_zero_cap(self) -> None:
        account = {"tenant_id": "t", "external_account_id": "act"}
        quiet = build_snapshot(account, self._body(amount_spent=79), now=NOW)
        self.assertNotIn("spend_cap_80", raise_alerts(quiet, MemoryDispatchStore()))
        high = build_snapshot(account, self._body(amount_spent=80), now=NOW)
        self.assertIn("spend_cap_80", raise_alerts(high, MemoryDispatchStore()))
        higher = build_snapshot(account, self._body(amount_spent=95), now=NOW)
        codes = raise_alerts(higher, MemoryDispatchStore())
        self.assertIn("spend_cap_80", codes)
        self.assertIn("spend_cap_95", codes)
        zero = build_snapshot(account, self._body(spend_cap=0, amount_spent=10), now=NOW)
        self.assertIsNone(zero["spend_cap_used_pct"])
        self.assertFalse(any(code.startswith("spend_cap") for code in raise_alerts(zero, MemoryDispatchStore())))

    def test_rejection_spike_is_high_and_does_not_block(self) -> None:
        account = {"tenant_id": "t", "external_account_id": "act"}
        ads = [
            {
                "id": f"ad{i}",
                "effective_status": "DISAPPROVED",
                "ad_review_feedback": {"global": "policy"},
                "rejected_at": (NOW - timedelta(hours=2)).isoformat(),
            }
            for i in range(3)
        ]
        snapshot = build_snapshot(account, self._body(ads=ads), now=NOW)
        self.assertEqual(snapshot["rejected_ads_7d"], 3)
        self.assertEqual(snapshot["rejected_ads_30d"], 3)
        self.assertFalse(snapshot["writes_meta"])
        store = MemoryDispatchStore()
        self.assertIn("rejected_spike", raise_alerts(snapshot, store))
        self.assertTrue(all(row.severity == "high" for row in store.rows))
        old = [
            {
                "id": "old",
                "effective_status": "DISAPPROVED",
                "rejected_at": (NOW - timedelta(days=10)).isoformat(),
            }
        ]
        counted = build_snapshot(account, self._body(ads=old), now=NOW)
        self.assertEqual(counted["rejected_ads_7d"], 0)
        self.assertEqual(counted["rejected_ads_30d"], 1)
        rate_ok = [
            {
                "id": f"ad{i}",
                "effective_status": "ACTIVE" if i else "DISAPPROVED",
                "rejected_at": NOW.isoformat(),
            }
            for i in range(5)
        ]
        below = build_snapshot(account, self._body(ads=rate_ok), now=NOW)
        self.assertNotIn("rejected_spike", raise_alerts(below, MemoryDispatchStore()))

    def test_card_details_are_not_stored(self) -> None:
        snapshot = build_snapshot(
            {"tenant_id": "t", "external_account_id": "act"},
            self._body(
                funding_source_details={
                    "type": "card",
                    "display_string": "Visa 4111111111111111",
                    "last4": "1111",
                    "funding_ok": True,
                }
            ),
            now=NOW,
        )
        blob = str(snapshot)
        self.assertNotIn("4111111111111111", blob)
        self.assertNotIn("display_string", blob)
        self.assertNotIn("last4", blob)
        self.assertEqual(snapshot["method_type"], "card")
        self.assertTrue(snapshot["funding_ok"])
        self.assertIsNone(portal_shared_text(snapshot))

    def test_checklist_confirmation_is_audited(self) -> None:
        sink = ListSink()
        outcome = confirm_checklist(
            tenant_id="t",
            item="admins_with_2fa",
            actor_id="staff-1",
            value=2,
            sink=sink,
        )
        self.assertTrue(outcome["ok"])
        self.assertEqual(sink.events[0].action, "onboarding_checklist_confirm")
        self.assertEqual(sink.events[0].actor, "staff-1")
        self.assertEqual(sink.events[0].object_ref, "admins_with_2fa")
        self.assertNotIn("@", str(sink.events[0]))
        short = confirm_checklist(
            tenant_id="t",
            item="admins_with_2fa",
            actor_id="staff-1",
            value=1,
            sink=sink,
        )
        self.assertFalse(sink.events[-1].after["meets_minimum"])
        self.assertFalse(short["writes_meta"])

    def test_portal_shares_only_the_rejection_count(self) -> None:
        snapshot = build_snapshot(
            {"tenant_id": "t", "external_account_id": "act"},
            self._body(
                account_status=2,
                ads=[
                    {
                        "id": "ad",
                        "effective_status": "WITH_ISSUES",
                        "rejected_at": NOW.isoformat(),
                    }
                ],
            ),
            now=NOW,
        )
        text = portal_shared_text(snapshot)
        self.assertEqual(text, "Ad bị từ chối 7 ngày: 1.")
        self.assertNotIn("DISABLED", text or "")
