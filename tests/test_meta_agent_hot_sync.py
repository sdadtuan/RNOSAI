"""B8: hot sync lock, CPA, and thresholds from spec or config."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ptt_meta.anomaly import safe_cpa
from ptt_meta.alerts import build_hot_sync_alerts
from ptt_meta.hot_sync import (
    HOT_SYNC_FLAG,
    advisory_lock_sql,
    hot_sync_interval_minutes,
    is_stale,
    mark_synced,
    read_hot_slice,
    reset_hot_sync_state,
    run_hot_sync,
)
from ptt_meta.insights_sync import _filter_hourly_accounts, meta_insights_hourly_enabled

WHEN = datetime(2026, 12, 15, 2, 0, tzinfo=timezone.utc)


class TestHotSyncSchedule(unittest.TestCase):
    def setUp(self) -> None:
        reset_hot_sync_state()
        os.environ.pop(HOT_SYNC_FLAG, None)

    def test_flag_off_keeps_hourly_schedule(self) -> None:
        os.environ["PTT_META_INSIGHTS_HOURLY"] = "1"
        os.environ["PTT_META_INSIGHTS_HOURLY_CLIENTS"] = "client-a"
        try:
            self.assertTrue(meta_insights_hourly_enabled())
            kept = _filter_hourly_accounts([{"client_id": "client-a"}, {"client_id": "client-b"}])
            self.assertEqual([row["client_id"] for row in kept], ["client-a"])
            calls: list[str] = []
            outcome = run_hot_sync([{"tenant_id": "t", "external_account_id": "act_1"}], lambda account: calls.append("x") or {})
            self.assertEqual(outcome["reason"], "hot_sync_disabled")
            self.assertEqual(calls, [])
        finally:
            os.environ.pop("PTT_META_INSIGHTS_HOURLY", None)
            os.environ.pop("PTT_META_INSIGHTS_HOURLY_CLIENTS", None)

    def test_interval_defaults_and_floor(self) -> None:
        self.assertEqual(hot_sync_interval_minutes(""), 15)
        self.assertEqual(hot_sync_interval_minutes("5"), 10)
        self.assertEqual(hot_sync_interval_minutes("20"), 20)

    def test_only_one_overlapping_run(self) -> None:
        os.environ[HOT_SYNC_FLAG] = "1"
        calls: list[str] = []

        def runner(account: dict) -> dict:
            calls.append(account["external_account_id"])
            nested = run_hot_sync([account], lambda _a: {"ok": True})
            self.assertEqual(nested["skipped"], 1)
            self.assertEqual(nested["ran"], 0)
            return {"ok": True, "synced_at": WHEN, "object_ids": ["camp-1"]}

        outcome = run_hot_sync([{"tenant_id": "t1", "external_account_id": "act_1"}], runner)
        self.assertEqual(outcome["ran"], 1)
        self.assertEqual(calls, ["act_1"])
        self.assertFalse(is_stale("act_1", WHEN))
        self.assertFalse(is_stale("camp-1", WHEN + timedelta(minutes=30)))
        self.assertTrue(is_stale("camp-1", WHEN + timedelta(minutes=31)))

    def test_timer_file_is_not_an_install(self) -> None:
        timer = Path("deploy/systemd/ptt-meta-hot-sync.timer").read_text(encoding="utf-8")
        service = Path("deploy/systemd/ptt-meta-hot-sync.service").read_text(encoding="utf-8")
        self.assertIn("OnUnitActiveSec=15min", timer)
        self.assertIn("Do not install", timer)
        self.assertIn("not_installed", service)
        self.assertIn("pg_try_advisory_lock", advisory_lock_sql())


class TestHotRules(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(HOT_SYNC_FLAG, None)

    def test_cpa_is_safe_and_alerts_above_target(self) -> None:
        self.assertIsNone(safe_cpa(100, 0))
        self.assertIsNone(safe_cpa(100, None))
        self.assertEqual(safe_cpa(100, 4), 25)
        os.environ[HOT_SYNC_FLAG] = "0"
        self.assertEqual(build_hot_sync_alerts({"spend": 100, "conversions": 2, "target_cpa": 10}), [])
        os.environ[HOT_SYNC_FLAG] = "1"
        under = build_hot_sync_alerts({"spend": 100, "conversions": 4, "target_cpa": 30, "leads": 4, "object_id": "adset-1"})
        self.assertNotIn("cpa_high", {row["code"] for row in under})
        tripped = build_hot_sync_alerts({"spend": 100, "conversions": 2, "target_cpa": 40, "leads": 2, "object_id": "adset-1"})
        self.assertEqual(tripped[0]["code"], "cpa_high")

    def test_optional_thresholds_stay_off_until_configured(self) -> None:
        os.environ[HOT_SYNC_FLAG] = "1"
        quiet = build_hot_sync_alerts(
            {
                "spend": 500,
                "leads": 0,
                "conversions": 0,
                "target_cpa": 100,
                "forecast_spend": 900,
                "month_budget": 100,
                "delivery": 1,
                "delivery_previous": 100,
                "frequency": 9,
                "impressions": 100,
                "ad_status": "active",
                "capi_last_sent_at": WHEN - timedelta(days=3),
                "now": WHEN,
                "hours_since_start": 24,
                "is_last_active_adset": False,
                "object_id": "obj",
            }
        )
        codes = {row["code"] for row in quiet}
        self.assertNotIn("pacing_off", codes)
        self.assertNotIn("delivery_drop", codes)
        self.assertNotIn("capi_silent", codes)
        self.assertIn("spend_no_leads", codes)
        self.assertNotIn("frequency_high", codes)
        loud = build_hot_sync_alerts(
            {
                "spend": 10,
                "leads": 1,
                "conversions": 1,
                "target_cpa": 100,
                "forecast_spend": 200,
                "month_budget": 100,
                "pacing_alert_pct": 50,
                "delivery": 10,
                "delivery_previous": 100,
                "delivery_drop_pct": 50,
                "frequency": 4,
                "impressions": 5000,
                "audience_temperature": "cold",
                "ad_status": "disapproved",
                "capi_last_sent_at": WHEN - timedelta(minutes=90),
                "capi_silent_minutes": 60,
                "now": WHEN,
                "object_id": "obj-2",
            }
        )
        loud_codes = {row["code"] for row in loud}
        self.assertEqual(
            loud_codes,
            {"pacing_off", "delivery_drop", "frequency_high", "ad_rejected", "capi_silent"},
        )

    def test_pb02_waits_24_hours_and_skips_the_last_adset(self) -> None:
        os.environ[HOT_SYNC_FLAG] = "1"
        base = {
            "spend": 500,
            "leads": 0,
            "conversions": 0,
            "target_cpa": 100,
            "object_id": "adset",
        }
        early = build_hot_sync_alerts({**base, "hours_since_start": 23, "is_last_active_adset": False})
        self.assertNotIn("spend_no_leads", {row["code"] for row in early})
        last = build_hot_sync_alerts({**base, "hours_since_start": 24, "is_last_active_adset": True})
        self.assertNotIn("spend_no_leads", {row["code"] for row in last})
        ready = build_hot_sync_alerts({**base, "hours_since_start": 24, "is_last_active_adset": False})
        self.assertIn("spend_no_leads", {row["code"] for row in ready})

    def test_frequency_3_applies_only_to_cold_audience(self) -> None:
        os.environ[HOT_SYNC_FLAG] = "1"
        cold = build_hot_sync_alerts(
            {
                "frequency": 3.1,
                "impressions": 5000,
                "audience_temperature": "cold",
                "leads": 1,
                "conversions": 1,
                "spend": 1,
                "object_id": "cold",
            }
        )
        warm = build_hot_sync_alerts(
            {
                "frequency": 9,
                "impressions": 9000,
                "audience_temperature": "warm",
                "frequency_7d_warm": None,
                "leads": 1,
                "conversions": 1,
                "spend": 1,
                "object_id": "warm",
            }
        )
        self.assertIn("frequency_high", {row["code"] for row in cold})
        self.assertNotIn("frequency_high", {row["code"] for row in warm})


class TestHotReadUsesGateway(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop("PTT_META_AGENT_GATEWAY_ENABLED", None)

    def test_refuses_without_gateway(self) -> None:
        os.environ["PTT_META_AGENT_GATEWAY_ENABLED"] = "0"
        outcome = read_hot_slice({"external_account_id": "act_1", "since": "2026-01-01", "until": "2026-01-01"})
        self.assertEqual(outcome["error"], "gateway_required")
