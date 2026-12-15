"""B13 signal quality from fixtures. No network and no stored PII."""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch
from datetime import date

from ptt_meta.capi_dispatch import build_lead_event, check_capi_params
from ptt_meta.gateway import read_dataset_quality
from ptt_meta.signal_quality import (
    MISSING,
    SIGNAL_FLAG,
    check_event_params,
    collect_browser_signals,
    evaluate_signal_rules,
    internal_coverage,
    match_key_coverage,
    parse_dataset_quality,
    signal_quality_enabled,
)


DAY = date(2026, 12, 15)
HASH = "a" * 64
FIXTURE = {
    "data": [
        {
            "event_name": "Purchase",
            "event_match_quality": {
                "composite_score": 6.2,
                "match_key_feedback": [
                    {"identifier": "em", "coverage": {"percentage": 80}},
                    {"identifier": "ph", "coverage": {"percentage": 40}},
                ],
            },
            "event_coverage": {"percentage": 70},
            "dedupe_key_feedback": [{"identifier": "event_id"}],
            "data_freshness": {"upload_frequency": "real_time"},
        },
        {"event_name": "Lead"},
    ]
}


class TestSignalQuality(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(SIGNAL_FLAG, None)

    def test_flag_off_by_default(self) -> None:
        self.assertFalse(signal_quality_enabled())

    def test_fixture_stores_scores_and_missing_fields(self) -> None:
        rows = parse_dataset_quality(FIXTURE, tenant_id="t", dataset_id="px", snapshot_date=DAY)
        self.assertEqual(rows[0]["emq_score"], 6.2)
        self.assertEqual(rows[0]["match_keys"], {"em": 80.0, "ph": 40.0})
        self.assertEqual(rows[0]["event_coverage_pct"], 70.0)
        self.assertEqual(rows[0]["source"], "api")
        self.assertIsNone(rows[1]["emq_score"])
        self.assertEqual(rows[1]["emq_label"], MISSING)
        self.assertEqual(rows[1]["coverage_label"], MISSING)

    def test_crm_events_are_internal_not_emq(self) -> None:
        row = internal_coverage(sent_ok=3, crm_count=4, event_name="Lead")
        self.assertEqual(row["source"], "internal")
        self.assertEqual(row["label"], "chỉ số nội bộ, không phải EMQ của Meta")
        self.assertIsNone(row["emq_score"])
        self.assertEqual(row["event_coverage_pct"], 75.0)
        covered = match_key_coverage(
            [{"user_data": {"em": HASH, "ph": HASH, "external_id": HASH}}],
            web=False,
        )
        self.assertEqual(covered["label"], row["label"])
        self.assertEqual(covered["percents"]["em"], 100.0)
        self.assertEqual(covered["percents"]["fbc"], 0.0)
        self.assertNotIn(HASH, str(covered["percents"]))

    def test_bad_hash_and_hashed_fbc_are_flags_only(self) -> None:
        email = "person@example.com"
        event = {
            "action_source": "website",
            "event_source_url": "https://example.com/landing",
            "user_data": {"em": email, "fbc": HASH, "fbp": "fb.1.1.click"},
        }
        result = check_event_params(event)
        self.assertFalse(result["checks"]["em_hashed"])
        self.assertFalse(result["checks"]["fbc_not_hashed"])
        self.assertFalse(result["ok"])
        self.assertFalse(result["blocks_send"])
        blob = str(result)
        self.assertNotIn(email, blob)
        self.assertNotIn(HASH, blob)
        wrapped = check_capi_params(event)
        self.assertEqual(wrapped["checks"]["em_hashed"], False)

    def test_thresholds_and_no_network(self) -> None:
        quiet = evaluate_signal_rules({"emq_score": 2, "event_coverage_pct": 90})
        self.assertEqual(quiet[0]["note"], "chưa đặt ngưỡng")
        self.assertFalse(any(row["code"] == "AUD-31" for row in quiet))
        low = evaluate_signal_rules({"emq_score": 2, "event_coverage_pct": 70}, emq_alert=5)
        codes = {row["code"] for row in low}
        self.assertIn("AUD-30", codes)
        self.assertIn("AUD-31", codes)
        self.assertTrue(all(row.get("blocks") is False or row.get("skipped") for row in low))
        with patch.dict(os.environ, {"PTT_META_GRAPH_VERSION": "v22.0"}, clear=False):
            outcome = read_dataset_quality(account={"external_account_id": "act"}, dataset_id="px")
        self.assertEqual(outcome["error"], "mock_required")
        self.assertEqual(outcome["request"]["path"], "dataset_quality")
        self.assertTrue(outcome["request"]["version"].startswith("v"))

    def test_send_payload_is_unchanged_by_the_flag(self) -> None:
        args = {
            "lead_id": 7,
            "client_id": "client",
            "email": "a@example.com",
            "phone": "0901234567",
            "external_id": "ext",
            "event_time": 1700000000,
            "event_source_url": "https://example.com",
        }
        os.environ[SIGNAL_FLAG] = "0"
        off = build_lead_event(**args)
        os.environ[SIGNAL_FLAG] = "1"
        on = build_lead_event(**args)
        self.assertEqual(off, on)

    def test_browser_signals_are_not_collected(self) -> None:
        secret = "fb.1.170000.click-secret"
        result = collect_browser_signals({"cookie": secret, "ip": "203.0.113.10"})
        self.assertEqual(result["values"], {})
        self.assertEqual(result["reason"], "owner_not_confirmed")
        self.assertNotIn(secret, str(result))
        self.assertNotIn("203.0.113.10", str(result))
