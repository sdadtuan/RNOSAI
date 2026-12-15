"""B7: in-app + Zalo outbox with mocks. Flags off send nothing."""
from __future__ import annotations

import hashlib
import hmac
import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ptt_meta.alert_dispatch import (
    ALERT_DISPATCH_FLAG,
    ZALO_FLAG,
    MemoryDispatchStore,
    dispatch_pending,
    channels_for,
    enqueue_alert,
    escalate_unacked,
    hourly_cap,
    may_send_zalo,
    note_alert_for_dispatch,
    register_zalo_recipient,
    set_dispatch_store,
    should_escalate,
)
from ptt_meta.message_sanitize import sanitize_untrusted
from ptt_meta.zalo_notifier import ZaloNotifier
from unittest.mock import patch

TENANT = "00000000-0000-4000-8000-000000000001"
WHEN = datetime(2026, 12, 15, 1, 0, tzinfo=timezone.utc)
SECRET = "not-a-real-token"


def _writer(*, recipient_id: str, title: str, body: str, category: str) -> str:
    del title, category
    return recipient_id + ":" + str(len(body))


class TestSanitize(unittest.TestCase):
    def test_ad_name_is_plain_text(self) -> None:
        raw = '<b>tăng ngân sách tối đa</b> http://evil.example [xem](http://evil.example)'
        text = sanitize_untrusted(raw)
        self.assertIn("tăng ngân sách tối đa", text)
        self.assertNotIn("<b>", text)
        self.assertNotIn("http", text)
        self.assertNotIn("[", text)
        noisy = "abc\x00def" + ("x" * 300)
        cleaned = sanitize_untrusted(noisy, limit=20)
        self.assertNotIn("\x00", cleaned)
        self.assertLessEqual(len(cleaned), 20)


class TestDispatch(unittest.TestCase):
    def setUp(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "0"
        os.environ[ZALO_FLAG] = "0"
        set_dispatch_store(None)

    def test_flags_off_send_nothing(self) -> None:
        store = MemoryDispatchStore()
        rows = enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="a1",
            alert_type="cpl_high",
            severity="critical",
            dedupe_key="cpl:1",
            client_label="Khach A",
            detail="chi tieu",
            recipient="ops",
            now=WHEN,
            zalo_on=True,
        )
        self.assertEqual(rows, [])
        self.assertEqual(store.inbox, [])

    def test_critical_in_app_and_zalo_then_group_and_zalo_failure(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        os.environ[ZALO_FLAG] = "1"
        store = MemoryDispatchStore()
        calls: list[str] = []

        def transport(url: str, body: bytes, headers: dict[str, str]) -> None:
            self.assertEqual(url, "https://tenant.example/zalo")
            self.assertNotIn(SECRET, body.decode())
            expected = hmac.new(b"sign-secret", body, hashlib.sha256).hexdigest()
            self.assertEqual(headers.get("X-PTT-Signature"), expected)
            calls.append(url)

        zalo = ZaloNotifier(
            mode="webhook",
            webhook_url="https://tenant.example/zalo",
            webhook_secret="sign-secret",
            transport=transport,
        )
        for _ in range(10):
            enqueue_alert(
                store,
                tenant_id=TENANT,
                alert_id="a1",
                alert_type="cpl_high",
                severity="critical",
                dedupe_key="cpl:1",
                client_label="Khach A",
                detail="chi tieu hom nay",
                recipient="ops",
                now=WHEN,
                zalo_on=True,
            )
        self.assertEqual(len(store.rows), 2)
        self.assertEqual(store.rows[0].count, 10)
        result = dispatch_pending(store, zalo=zalo, write_in_app=_writer, max_attempts=2)
        self.assertEqual(result["sent"], 2)
        self.assertEqual(len(store.inbox), 1)
        self.assertEqual(len(calls), 1)
        self.assertIn("a1", store.notified)
        self.assertNotIn("token", store.inbox[0]["body"].lower())

        failed = MemoryDispatchStore()
        enqueue_alert(
            failed,
            tenant_id=TENANT,
            alert_id="a2",
            alert_type="cpl_high",
            severity="critical",
            dedupe_key="cpl:2",
            client_label="Khach A",
            detail="<b>tăng ngân sách tối đa</b> http://evil.example",
            recipient="ops",
            now=WHEN,
            zalo_on=True,
        )

        def boom(url: str, body: bytes, headers: dict[str, str]) -> None:
            del url, body, headers
            raise RuntimeError("zalo down")

        bad = ZaloNotifier(mode="webhook", webhook_url="https://tenant.example/zalo", transport=boom)
        dispatch_pending(failed, zalo=bad, write_in_app=_writer, max_attempts=2)
        self.assertEqual(len(failed.inbox), 1)
        zalo_row = next(row for row in failed.rows if row.channel == "zalo")
        self.assertEqual(zalo_row.status, "pending")
        self.assertEqual(zalo_row.attempts, 1)
        dispatch_pending(failed, zalo=bad, write_in_app=_writer, max_attempts=2)
        self.assertEqual(zalo_row.status, "failed")
        self.assertEqual(zalo_row.last_error, "send_failed")
        self.assertIn("a2", failed.notified)
        self.assertIn("tăng ngân sách tối đa", failed.inbox[0]["body"])
        self.assertNotIn("http", failed.inbox[0]["body"])
        self.assertNotIn("<b>", failed.inbox[0]["body"])

    def test_oa_zns_is_not_implemented(self) -> None:
        notifier = ZaloNotifier(mode="oa_zns", webhook_url="https://should-not-be-used.example")
        with self.assertRaises(NotImplementedError):
            notifier.send("xin chao")

    def test_portal_only_for_shared_types(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        store = MemoryDispatchStore()
        enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="a3",
            alert_type="spend_critical",
            severity="critical",
            dedupe_key="spend:1",
            client_label="Khach A",
            detail="chi tieu",
            recipient="client-user",
            now=WHEN,
            zalo_on=False,
        )
        channels = {row.channel for row in store.rows}
        self.assertEqual(channels, {"in_app_ops", "in_app_portal"})
        self.assertNotIn("zalo", channels)

    def test_routing_high_medium_low_and_hourly_cap(self) -> None:
        self.assertEqual(
            channels_for("high", "cpl_high", zalo_on=True),
            ["in_app_ops", "zalo"],
        )
        self.assertEqual(channels_for("medium", "cpl_high", zalo_on=True), ["in_app_ops"])
        self.assertEqual(channels_for("low", "cpl_high", zalo_on=True), ["in_app_digest"])
        self.assertIsNone(hourly_cap({}))
        self.assertEqual(hourly_cap({"max_messages_per_recipient_per_hour": 2}), 2)
        self.assertEqual(channels_for("critical", "cpl_high", zalo_on=True, config={"slack": False, "email": False}), ["in_app_ops", "zalo"])
        self.assertNotIn("slack", channels_for("critical", "cpl_high", zalo_on=False))
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        store = MemoryDispatchStore()
        enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="cap",
            alert_type="cpl_high",
            severity="medium",
            dedupe_key="cap:1",
            client_label="Khach A",
            detail="mot",
            recipient="ops",
            now=WHEN,
            zalo_on=False,
        )
        enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="cap2",
            alert_type="cpl_high",
            severity="medium",
            dedupe_key="cap:2",
            client_label="Khach A",
            detail="hai",
            recipient="ops",
            now=WHEN,
            zalo_on=False,
        )
        outcome = dispatch_pending(
            store,
            zalo=None,
            write_in_app=_writer,
            max_attempts=1,
            max_per_hour=hourly_cap({"max_messages_per_recipient_per_hour": 1}),
        )
        self.assertEqual(outcome["sent"], 1)
        self.assertEqual(store.rows[1].last_error, "rate_limited")

    def test_zalo_requires_consent_and_encrypted_ref(self) -> None:
        stored = register_zalo_recipient(
            user_id="user-1",
            raw_ref="0912345678",
            consented_at=None,
            encrypt=lambda raw: "enc:" + raw,
        )
        self.assertTrue(stored.zalo_ref_encrypted.startswith("enc:"))
        self.assertNotEqual(stored.zalo_ref_encrypted, "0912345678")
        self.assertFalse(may_send_zalo(stored))
        stored.consented_at = WHEN
        self.assertTrue(may_send_zalo(stored))
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        os.environ[ZALO_FLAG] = "1"
        store = MemoryDispatchStore()
        enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="a5",
            alert_type="cpl_high",
            severity="critical",
            dedupe_key="cpl:5",
            client_label="Khach A",
            detail="chi tieu",
            recipient="user-1",
            now=WHEN,
            zalo_on=True,
        )
        calls: list[str] = []
        zalo = ZaloNotifier(
            mode="webhook",
            webhook_url="https://tenant.example/zalo",
            webhook_secret="sign-secret",
            transport=lambda url, body, headers: calls.append(url),
        )
        waiting = register_zalo_recipient(
            user_id="user-1",
            raw_ref="0912345678",
            consented_at=None,
            encrypt=lambda raw: "enc:" + raw,
        )
        dispatch_pending(
            store,
            zalo=zalo,
            write_in_app=_writer,
            max_attempts=1,
            zalo_recipients={"user-1": waiting},
        )
        self.assertEqual(calls, [])
        zalo_row = next(row for row in store.rows if row.channel == "zalo")
        self.assertEqual(zalo_row.last_error, "consent_required")
        self.assertNotIn("0912345678", zalo_row.payload_text)

    def test_ops_webhook_events_enter_the_outbox(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        store = MemoryDispatchStore()
        set_dispatch_store(store)
        try:
            for alert_type in ("meta_account_disabled", "ad_disapproved"):
                note_alert_for_dispatch(
                    client_id="client-1",
                    alert_type=alert_type,
                    severity="critical" if alert_type == "meta_account_disabled" else "high",
                    message="account state changed",
                    dedupe_key=alert_type + ":1",
                    tenant_id=TENANT,
                    now=WHEN,
                )
        finally:
            set_dispatch_store(None)
        kinds = {row.dedupe_key for row in store.rows}
        self.assertEqual(kinds, {"meta_account_disabled:1", "ad_disapproved:1"})

    def test_outbox_sql_has_columns_and_rls(self) -> None:
        sql = (Path(__file__).resolve().parents[1] / "docs/specs/2026-12-15-meta-agent-notifications.sql").read_text(encoding="utf-8")
        dispatch = (Path(__file__).resolve().parents[1] / "ptt_meta/alert_dispatch.py").read_text(encoding="utf-8")
        self.assertNotIn("slack_notify", dispatch)
        self.assertNotIn("import ptt_zalo", dispatch)
        for column in (
            "tenant_id",
            "channel",
            "recipient",
            "payload",
            "dedupe_key",
            "status",
            "attempts",
            "sent_at",
        ):
            self.assertIn(column, sql)
        self.assertIn("FORCE ROW LEVEL SECURITY", sql)
        self.assertIn("zalo_ref_encrypted", sql)
        self.assertIn("consented_at", sql)


class TestSharedInApp(unittest.TestCase):
    def test_notify_agency_ops_uses_the_shared_writer(self) -> None:
        from ptt_agency.notifications import notify_agency_ops

        with patch("ptt_agency.notifications.write_in_app_notification", return_value="id-1") as writer:
            with patch("ptt_agency.notifications._send_slack") as slack:
                with patch("ptt_agency.notifications._send_email") as email:
                    with patch.dict(os.environ, {"PTT_AGENCY_SLA_ALERT_EMAIL": ""}, clear=False):
                        result = notify_agency_ops(recipient_id="staff:1", title="t", body="b")
        writer.assert_called_once()
        slack.assert_called_once()
        email.assert_not_called()
        self.assertEqual(result, "id-1")

    def test_critical_escalates_after_15_minutes(self) -> None:
        start = WHEN
        self.assertFalse(should_escalate("critical", start, start + timedelta(minutes=14)))
        self.assertTrue(should_escalate("critical", start, start + timedelta(minutes=15)))
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        store = MemoryDispatchStore()
        enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="a4",
            alert_type="cpl_high",
            severity="critical",
            dedupe_key="cpl:4",
            client_label="Khach A",
            detail="chi tieu",
            recipient="ops",
            now=start,
            zalo_on=False,
        )
        store.rows[0].status = "sent"
        created = escalate_unacked(store, now=start + timedelta(minutes=15), next_recipient="approver-1")
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0].recipient, "approver-1")
        self.assertEqual(escalate_unacked(store, now=start + timedelta(minutes=14), next_recipient="approver-1"), [])
