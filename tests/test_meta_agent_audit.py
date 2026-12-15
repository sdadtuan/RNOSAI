"""B10 read-only structure sync and audit rules. No network."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timezone

from ptt_meta.audit_rules import run_audit
from ptt_meta.entity_sync import (
    AUDIT_FLAG,
    LEARNING_FLAG,
    detect_manual_edits,
    parse_learning_stage,
    sync_entities,
)


def _healthy() -> dict:
    return {
        "account_spend": 1000,
        "pixels": [{"id": "px", "last_event_age_days": 0}],
        "capi_enabled": True,
        "ads": [
            {
                "id": "ad1",
                "adset_id": "as1",
                "status": "active",
                "url": "https://example.com/l?utm_source=fb&utm_medium=paid&utm_campaign=c1&utm_content=ad1",
                "age_days": 2,
                "has_new_creative": True,
                "spend": 10,
            }
        ],
        "campaigns": [
            {
                "id": "c1",
                "mapped": True,
                "spend": 100,
                "advantage_plus": False,
                "advantage_plus_eligible": None,
            }
        ],
        "adsets": [
            {
                "id": "as1",
                "goal": "lead",
                "status": "ACTIVE",
                "learning_status": "SUCCESS",
                "days_in_learning": 1,
                "learning_conversions": 20,
                "ads_count": 4,
                "weekly_budget": 100000,
                "cpa": 100,
                "spend": 100,
                "conversions": 2,
                "hours_since_start": 48,
                "is_last_active_adset": False,
                "target_cpa": 80,
                "frequency": 1.1,
                "impressions": 100,
                "audience": "cold",
                "days_without_delivery": 0,
                "targeting_locations": ["VN"],
                "overlap": False,
            }
        ],
        "crm_leads": [{"id": "lead1", "ad_id": "ad1"}],
        "checklist": {
            "business_verified": True,
            "admins_with_2fa": 2,
            "backup_payment": True,
            "dedicated_ad_account": True,
        },
    }


class TestFlagsOff(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(AUDIT_FLAG, None)
        os.environ.pop(LEARNING_FLAG, None)

    def test_flags_off_do_not_run(self) -> None:
        os.environ[AUDIT_FLAG] = "0"
        os.environ[LEARNING_FLAG] = "0"
        audit = run_audit({"pixels": []})
        self.assertTrue(audit["skipped"])
        self.assertEqual(audit["findings"], [])
        sync = sync_entities({"external_account_id": "act"}, [{"id": "as"}], reader=lambda _q: {"called": True})
        self.assertTrue(sync["skipped"])
        self.assertEqual(sync["entities"], [])


class TestLearning(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(LEARNING_FLAG, None)

    def test_missing_learning_stage_is_unknown(self) -> None:
        parsed = parse_learning_stage(None, running=True, dynamic_creative=False)
        self.assertEqual(parsed["learning_status"], "UNKNOWN")
        self.assertIsNone(parsed["cooldown_until"])
        paused = parse_learning_stage(
            {"status": "SUCCESS", "conversions": 10, "last_sig_edit_ts": "2026-12-01T00:00:00Z"},
            running=False,
            dynamic_creative=False,
        )
        self.assertEqual(paused["learning_status"], "UNKNOWN")
        dynamic = parse_learning_stage({"status": "SUCCESS"}, running=True, dynamic_creative=True)
        self.assertEqual(dynamic["learning_status"], "UNKNOWN")

    def test_present_fields_keep_status_and_cooldown(self) -> None:
        parsed = parse_learning_stage(
            {"status": "LEARNING", "conversions": 4, "last_sig_edit_ts": "2026-12-01T00:00:00+00:00"},
            running=True,
            dynamic_creative=False,
        )
        self.assertEqual(parsed["learning_status"], "LEARNING")
        self.assertEqual(parsed["learning_conversions"], 4)
        self.assertEqual(parsed["cooldown_until"], "2026-12-08T00:00:00+00:00")

    def test_reader_is_used_only_when_flag_on(self) -> None:
        os.environ[LEARNING_FLAG] = "1"
        seen: list[str] = []

        def reader(query: dict) -> dict:
            seen.append(str(query["id"]))
            return {
                "effective_status": "ACTIVE",
                "learning_stage_info": {"status": "FAIL", "conversions": 1, "last_sig_edit_ts": "2026-12-01T00:00:00Z"},
            }

        outcome = sync_entities({"tenant_id": "t", "external_account_id": "act"}, [{"id": "as9"}], reader=reader)
        self.assertEqual(seen, ["as9"])
        self.assertEqual(outcome["entities"][0]["learning_status"], "FAIL")
        self.assertFalse(outcome["entities"][0]["writes_meta"])

    def test_gateway_required_without_reader(self) -> None:
        os.environ[LEARNING_FLAG] = "1"
        os.environ["PTT_META_AGENT_GATEWAY_ENABLED"] = "0"
        outcome = sync_entities({"external_account_id": "act"}, [{"id": "as"}])
        self.assertEqual(outcome["reason"], "gateway_required")
        os.environ.pop("PTT_META_AGENT_GATEWAY_ENABLED", None)

    def test_manual_edit_compares_snapshot(self) -> None:
        edits = detect_manual_edits(
            {"id": "as1", "daily_budget": 100, "status": "ACTIVE", "targeting": {"geo": ["VN"]}},
            {"id": "as1", "daily_budget": 80, "status": "ACTIVE", "targeting": {"geo": ["VN"]}},
            applied_change_requests=[],
        )
        self.assertEqual(edits[0]["field"], "daily_budget")
        self.assertFalse(edits[0]["writes_meta"])
        covered = detect_manual_edits(
            {"id": "as1", "daily_budget": 100, "status": "ACTIVE", "targeting": {}},
            {"id": "as1", "daily_budget": 80, "status": "ACTIVE", "targeting": {}},
            applied_change_requests=[{"object_id": "as1", "field": "daily_budget"}],
        )
        self.assertEqual(covered, [])


class TestAuditRules(unittest.TestCase):
    def setUp(self) -> None:
        os.environ[AUDIT_FLAG] = "1"

    def tearDown(self) -> None:
        os.environ.pop(AUDIT_FLAG, None)

    def _codes(self, snapshot: dict, config: dict | None = None) -> set[str]:
        return {row["code"] for row in run_audit(snapshot, config)["findings"]}

    def test_each_rule_positive_and_negative(self) -> None:
        base = _healthy()
        quiet = self._codes(base, {"allowed_locations": ["VN"]})
        self.assertNotIn("AUD-01", quiet)
        self.assertNotIn("AUD-08", quiet)
        self.assertNotIn("AUD-19", quiet)
        self.assertNotIn("AUD-20", quiet)

        cases = {
            "AUD-01": {**base, "pixels": []},
            "AUD-02": {**base, "capi_enabled": False},
            "AUD-04": {**base, "ads": [{**base["ads"][0], "url": "https://example.com/l"}]},
            "AUD-05": {**base, "campaigns": [{**base["campaigns"][0], "mapped": False, "spend": 50}]},
            "AUD-08": {**base, "adsets": [{**base["adsets"][0], "learning_status": "FAIL"}]},
            "AUD-16": {**base, "adsets": [{**base["adsets"][0], "frequency": 4, "impressions": 5000, "audience": "cold"}]},
            "AUD-19": {**base, "adsets": [{**base["adsets"][0], "spend": 200, "conversions": 0, "target_cpa": 80, "hours_since_start": 24}]},
            "AUD-20": {**base, "ads": [{**base["ads"][0], "status": "disapproved"}]},
            "AUD-23": {**base, "crm_leads": [{"id": "lead9"}]},
            "AUD-26": {**base, "campaigns": [{**base["campaigns"][0], "advantage_plus_eligible": True}]},
        }
        for code, snapshot in cases.items():
            with self.subTest(code=code):
                self.assertIn(code, self._codes(snapshot, {"allowed_locations": ["VN"]}))
                self.assertTrue(all(row["writes_meta"] is False for row in run_audit(snapshot)["findings"]))

        warm = {**base, "adsets": [{**base["adsets"][0], "frequency": 9, "impressions": 9000, "audience": "warm"}]}
        self.assertNotIn("AUD-16", self._codes(warm, {"allowed_locations": ["VN"], "frequency_7d_warm": None}))
        early = {**base, "adsets": [{**base["adsets"][0], "spend": 500, "conversions": 0, "target_cpa": 80, "hours_since_start": 10}]}
        self.assertNotIn("AUD-19", self._codes(early, {"allowed_locations": ["VN"]}))
        learning_short = {**base, "adsets": [{**base["adsets"][0], "learning_status": "LEARNING", "days_in_learning": 6}]}
        self.assertNotIn("AUD-08", self._codes(learning_short, {"allowed_locations": ["VN"]}))
        learning_long = {**base, "adsets": [{**base["adsets"][0], "learning_status": "LEARNING", "days_in_learning": 7}]}
        self.assertIn("AUD-08", self._codes(learning_long, {"allowed_locations": ["VN"]}))

    def test_optional_day_thresholds_stay_off(self) -> None:
        base = _healthy()
        stale = {
            **base,
            "pixels": [{"id": "px", "last_event_age_days": 40}],
            "ads": [{**base["ads"][0], "age_days": 40, "has_new_creative": False}],
            "adsets": [{**base["adsets"][0], "days_without_delivery": 40, "status": "ACTIVE"}],
        }
        codes = self._codes(stale, {"allowed_locations": ["VN"]})
        self.assertNotIn("AUD-01", codes)
        self.assertNotIn("AUD-12", codes)
        self.assertNotIn("AUD-13", codes)
        fired = self._codes(
            stale,
            {"allowed_locations": ["VN"], "pixel_silent_days": 3, "no_delivery_days": 3, "creative_max_age_days": 3},
        )
        self.assertIn("AUD-01", fired)
        self.assertIn("AUD-12", fired)
        self.assertIn("AUD-13", fired)

    def test_pacing_needs_a_configured_percent(self) -> None:
        base = {**_healthy(), "forecast_spend": 900, "month_budget": 100}
        self.assertNotIn("AUD-18", self._codes(base, {"allowed_locations": ["VN"]}))
        self.assertIn("AUD-18", self._codes(base, {"allowed_locations": ["VN"], "pacing_alert_pct": 50}))

    def test_aud25_fragmented_and_aud27_geo(self) -> None:
        base = _healthy()
        second = {**base["adsets"][0], "id": "as2", "ads_count": 1, "overlap": False}
        fragmented = {**base, "adsets": [base["adsets"][0], second]}
        self.assertIn("AUD-25", self._codes(fragmented, {"allowed_locations": ["VN"]}))
        single = self._codes(base, {"allowed_locations": ["VN"]})
        self.assertNotIn("AUD-25", single)

        missing_geo = run_audit(base)
        skip = [row for row in missing_geo["findings"] if row["code"] == "AUD-27"]
        self.assertEqual(skip[0]["severity"], "info")
        self.assertIn("bỏ qua", skip[0]["evidence"])
        outside = {**base, "adsets": [{**base["adsets"][0], "targeting_locations": ["US"], "spend": 100}]}
        outcome = run_audit(outside, {"allowed_locations": ["VN"]})
        critical = [row for row in outcome["findings"] if row["code"] == "AUD-27"]
        self.assertEqual(critical[0]["severity"], "critical")
        suggestion = run_audit(
            {**base, "campaigns": [{**base["campaigns"][0], "advantage_plus_eligible": True}]},
            {"allowed_locations": ["VN"]},
        )
        adv = next(row for row in suggestion["findings"] if row["code"] == "AUD-26")
        self.assertTrue(adv["suggestion_only"])
        self.assertFalse(adv["writes_meta"])

    def test_aud28_manual_checklist(self) -> None:
        base = _healthy()
        self.assertNotIn("AUD-28", self._codes(base, {"allowed_locations": ["VN"]}))
        thin = {**base, "checklist": {"business_verified": False, "admins_with_2fa": 1, "backup_payment": False, "dedicated_ad_account": False}}
        evidence = next(row["evidence"] for row in run_audit(thin, {"allowed_locations": ["VN"]})["findings"] if row["code"] == "AUD-28")
        self.assertIn("2fa", evidence)
        self.assertIn("business", evidence)

    def test_health_score_uses_spec_weights(self) -> None:
        snapshot = {**_healthy(), "pixels": [], "account_spend": 1000}
        outcome = run_audit(snapshot, {"allowed_locations": ["VN"]})
        measurement = outcome["health"]["by_group"]["measurement"]
        self.assertEqual(measurement, 75)
        self.assertEqual(outcome["health"]["rank"], "Tốt")
        self.assertLess(outcome["health"]["score"], 100)
        self.assertFalse(outcome["writes_meta"])


class TestCooldownClock(unittest.TestCase):
    def test_seven_days_from_spec(self) -> None:
        start = datetime(2026, 12, 1, tzinfo=timezone.utc)
        parsed = parse_learning_stage(
            {"status": "SUCCESS", "conversions": 1, "last_sig_edit_ts": start},
            running=True,
            dynamic_creative=False,
        )
        self.assertTrue(parsed["cooldown_until"].startswith("2026-12-08"))
