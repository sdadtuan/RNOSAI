"""PB-02 and PB-03 fixtures. Null parameters do not invent a branch."""
from __future__ import annotations

import unittest

from ptt_meta.policy_params import policy_param
from ptt_meta.rec_fatigue import ctr_drop_from_daily, propose_fatigue_pauses, score_ad
from ptt_meta.rec_pause import propose_pauses
from ptt_meta.recommendations import RecommendationStore, publish_pause_and_fatigue

RULES = {"field": "audience", "cold": ["cold"], "warm": ["warm"]}
TENANT = "00000000-0000-4000-8000-00000000000a"
CLIENT = "00000000-0000-4000-8000-0000000000c1"


def _adset(**kwargs):
    base = {
        "id": "adset-1",
        "campaign_id": "camp-1",
        "status": "active",
        "spend": 300,
        "target_cpl": 100,
        "results": 0,
        "hours_since_start": 30,
        "cpl": 50,
    }
    base.update(kwargs)
    return base


class TestPause(unittest.TestCase):
    def test_positive_when_spend_has_no_result_and_another_adset_remains(self) -> None:
        rows = propose_pauses(
            [_adset(), _adset(id="adset-2", spend=10, results=4, hours_since_start=48)],
            tenant_id="00000000-0000-4000-8000-00000000000a",
            pins=set(),
        )
        self.assertEqual([row["object_id"] for row in rows], ["adset-1"])
        self.assertIn("spend_without_result", rows[0]["reasons"])
        self.assertNotIn("cpl_multiple", rows[0]["reasons"])

    def test_skips_the_last_active_adset_and_pins(self) -> None:
        alone = propose_pauses([_adset()], tenant_id="t", pins=set())
        self.assertEqual(alone, [])
        pinned = propose_pauses(
            [_adset(), _adset(id="adset-2", results=3)],
            tenant_id="t",
            pins={"adset-1"},
        )
        self.assertEqual(pinned, [])
        from ptt_meta.rec_pause import read_pin_state

        self.assertEqual(read_pin_state("t", None).state, "unknown")
        self.assertEqual(propose_pauses([_adset(), _adset(id="adset-2", results=3)], tenant_id="t"), [])

    def test_null_cpl_multiple_does_not_fire(self) -> None:
        self.assertIsNone(policy_param("pause.cpl_multiple_m").value)
        rows = propose_pauses(
            [
                _adset(id="adset-1", spend=10, results=5, cpl=900, hours_since_start=48),
                _adset(id="adset-2", spend=10, results=5, cpl=10, hours_since_start=48),
            ],
            tenant_id="t",
            pins=set(),
        )
        self.assertEqual(rows, [])


class TestFatigue(unittest.TestCase):
    def test_score_uses_only_signals_that_have_thresholds(self) -> None:
        self.assertIsNone(policy_param("PB-03.weights").value)
        self.assertIsNone(policy_param("PB-03.frequency_7d_warm").value)
        tired = score_ad(
            {"impressions": 6000, "audience": "cold", "frequency_7d": 4.2, "ctr_drop_pct": 40},
            audience_rules=RULES,
        )
        self.assertEqual(tired["audience"], "cold")
        self.assertEqual(tired["score"], 100)
        self.assertTrue(tired["recommend"])
        self.assertIn("trọng số chưa cấu hình", tired["notes"][0])
        fresh = score_ad(
            {"impressions": 6000, "audience": "cold", "frequency_7d": 1.2, "ctr_drop_pct": 5},
            audience_rules=RULES,
        )
        self.assertEqual(fresh["score"], 0)
        self.assertFalse(fresh["recommend"])
        small = score_ad(
            {"impressions": 100, "audience": "cold", "frequency_7d": 9, "ctr_drop_pct": 80},
            audience_rules=RULES,
        )
        self.assertFalse(small["eligible"])
        unknown = score_ad({"impressions": 6000, "frequency_7d": 9, "ctr_drop_pct": 1})
        self.assertEqual(unknown["audience"], "unknown")
        self.assertNotIn("frequency_7d", unknown["signals"])
        self.assertIn("không xác định lạnh/ấm", " ".join(unknown["notes"]))

    def test_good_ad_must_be_running_and_eligible(self) -> None:
        tired = {
            "id": "ad-1",
            "adset_id": "set-1",
            "status": "active",
            "impressions": 8000,
            "audience": "cold",
            "frequency_7d": 5,
            "ctr_drop_pct": 30,
        }
        good = {
            "id": "ad-2",
            "adset_id": "set-1",
            "status": "active",
            "impressions": 8000,
            "audience": "cold",
            "frequency_7d": 1,
            "ctr_drop_pct": 1,
        }
        rows = propose_fatigue_pauses([tired, good], tenant_id=TENANT, pins=set(), audience_rules=RULES)
        self.assertEqual(len(rows), 1)
        newbie = {**good, "id": "ad-new", "impressions": 100}
        self.assertEqual(
            propose_fatigue_pauses([tired, newbie], tenant_id=TENANT, pins=set(), audience_rules=RULES),
            [],
        )
        paused = {**good, "status": "paused"}
        self.assertEqual(
            propose_fatigue_pauses([tired, paused], tenant_id=TENANT, pins=set(), audience_rules=RULES),
            [],
        )

    def test_ctr_peak_is_computed_and_recent_window_stays_null(self) -> None:
        self.assertIsNone(policy_param("PB-03.recent_ctr_window_days").value)
        result = ctr_drop_from_daily(
            [
                {"date": "2026-12-01", "impressions": 0, "clicks": 0},
                {"date": "2026-12-02", "impressions": 1000, "clicks": 40},
                {"date": "2026-12-03", "impressions": 1000, "clicks": 10},
                {"date": "2026-12-04", "impressions": 1000, "clicks": 20},
                {"date": "2026-12-05", "impressions": 1000, "clicks": 5},
            ]
        )
        self.assertEqual(result["evidence"]["first_delivery_days"], ["2026-12-02", "2026-12-03", "2026-12-04"])
        self.assertEqual(result["evidence"]["peak_ctr"], 0.04)
        self.assertIsNone(result["ctr_drop_pct"])
        self.assertIsNone(result["evidence"]["recent_window_days"])
        self.assertIn("không có trong spec", result["evidence"]["question"])

    def test_pinned_ad_is_not_paused(self) -> None:
        tired = {
            "id": "ad-1",
            "adset_id": "set-1",
            "status": "active",
            "impressions": 8000,
            "audience": "cold",
            "frequency_7d": 5,
            "ctr_drop_pct": 30,
        }
        good = {
            "id": "ad-2",
            "adset_id": "set-1",
            "status": "active",
            "impressions": 8000,
            "audience": "cold",
            "frequency_7d": 1,
            "ctr_drop_pct": 1,
        }
        self.assertEqual(
            propose_fatigue_pauses([tired, good], tenant_id=TENANT, pins={"ad-1"}, audience_rules=RULES),
            [],
        )
        from ptt_meta.rec_pause import read_pin_state

        self.assertEqual(read_pin_state(TENANT, None).reason, "pin_state_unknown")

    def test_engine_persists_only_when_the_flag_is_on(self) -> None:
        import os
        from datetime import datetime, timedelta, timezone

        from ptt_meta.audit_stub import NullAuditSink, set_audit_sink

        set_audit_sink(NullAuditSink())
        previous = os.environ.get("PTT_META_AGENT_RECOMMENDATIONS_ENABLED")
        now = datetime(2026, 12, 15, tzinfo=timezone.utc)
        adsets = [_adset(), _adset(id="adset-2", spend=10, results=4)]
        store = RecommendationStore()
        try:
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "0"
            self.assertEqual(
                publish_pause_and_fatigue(
                    store=store,
                    tenant_id=TENANT,
                    client_id=CLIENT,
                    ad_account_id="act_000001",
                    adsets=adsets,
                    ads=[],
                    now=now,
                ),
                [],
            )
            self.assertEqual(store.write_requests, [])
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "1"
            saved = publish_pause_and_fatigue(
                store=store,
                tenant_id=TENANT,
                client_id=CLIENT,
                ad_account_id="act_000001",
                adsets=adsets,
                ads=[],
                now=now,
                pins=set(),
            )
            again = publish_pause_and_fatigue(
                store=store,
                tenant_id=TENANT,
                client_id=CLIENT,
                ad_account_id="act_000001",
                adsets=adsets,
                ads=[],
                now=now,
                pins=set(),
            )
            self.assertEqual(len(saved), 1)
            self.assertEqual(saved[0].id, again[0].id)
            self.assertEqual(saved[0].confidence, "thấp")
            self.assertEqual(saved[0].risk_level, "R2")
            self.assertEqual(saved[0].playbook_code, "PB-02")
            self.assertEqual(saved[0].expires_at, now + timedelta(hours=24))
            self.assertEqual(store.write_requests, [])
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_RECOMMENDATIONS_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = previous
            set_audit_sink(NullAuditSink())


if __name__ == "__main__":
    unittest.main()
