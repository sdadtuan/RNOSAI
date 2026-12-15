"""B9 digest reports: templates, outbox, verifier. No network, no LLM."""
from __future__ import annotations

import inspect
import os
import unittest
from typing import Any
from datetime import datetime, timezone

from ptt_meta.alert_dispatch import MemoryDispatchStore
from ptt_meta.digest_report import (
    DIGEST_FLAG,
    NOT_ENOUGH,
    VERIFIER_RESULTS,
    WEAK_LABEL,
    build_daily_report,
    build_weekly_report,
    deliver_report,
    digest_enabled,
    local_hour,
    unexplained_terms,
    verify_report,
)
from ptt_meta.report_schedule import digest_schedule_enabled, run_schedule


FIXTURE = {
    "client_label": "Khach A",
    "day_label": "15/12",
    "spend": 100,
    "leads": 4,
    "conversions": 2,
    "currency": "VND",
}


class TestDigestFlagOff(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(DIGEST_FLAG, None)

    def test_off_does_not_send_and_email_schedule_is_unchanged(self) -> None:
        os.environ[DIGEST_FLAG] = "0"
        self.assertFalse(digest_enabled())
        self.assertFalse(digest_schedule_enabled())
        outcome = deliver_report(MemoryDispatchStore(), build_daily_report(FIXTURE), FIXTURE, tenant_id="t")
        self.assertTrue(outcome["skipped"])
        source = inspect.getsource(run_schedule)
        self.assertNotIn("digest_report", source)
        self.assertIn("send_email_with_attachment", source)


class TestDailyAndWeekly(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(DIGEST_FLAG, None)

    def test_daily_numbers_match_and_cpql_is_not_enough(self) -> None:
        os.environ[DIGEST_FLAG] = "1"
        report = build_daily_report(FIXTURE)
        self.assertIn("Chi tiêu: 100", report["text"])
        self.assertIn("Lead: 4", report["text"])
        self.assertIn("CPL: 25", report["text"])
        self.assertIn("CPA: 50", report["text"])
        self.assertIn(f"CPQL: {NOT_ENOUGH}", report["text"])
        self.assertIn(f"Doanh thu deal: {NOT_ENOUGH}", report["text"])
        self.assertNotIn("@", report["text"])
        check = verify_report(report["text"], FIXTURE)
        self.assertTrue(check["ok"])

    def test_weekly_has_both_sections_and_weak_label(self) -> None:
        os.environ[DIGEST_FLAG] = "1"
        report = build_weekly_report(
            {
                "changes": [
                    {
                        "object": "nhom quang cao",
                        "old": "ngan sach 100",
                        "new": "ngan sach 80",
                        "reason": "chi nhieu hon muc",
                        "actor": "media buyer",
                    }
                ],
                "results": [{"object": "nhom quang cao", "before": "CPL 25", "after": None}],
                "figures": {"cpl": 25},
            }
        )
        self.assertIn("Tuần này đã đổi gì", report["text"])
        self.assertIn("Kết quả sau thay đổi", report["text"])
        self.assertIn("ngan sach 100 → ngan sach 80", report["text"])
        self.assertIn("Người làm: media buyer", report["text"])
        self.assertIn(f"sau {NOT_ENOUGH}", report["text"])
        self.assertIn(WEAK_LABEL, report["text"])
        self.assertIn("Mức tin cậy: thấp", report["text"])
        self.assertNotIn("vì vậy", report["text"])
        self.assertNotIn("do đó", report["text"])
        self.assertEqual(unexplained_terms(report["text"], ["CPL", "CPA"]), [])

    def test_unexplained_term_blocks_send(self) -> None:
        os.environ[DIGEST_FLAG] = "1"
        report = build_weekly_report(
            {
                "changes": [
                    {
                        "object": "nhom",
                        "old": "a",
                        "new": "b",
                        "reason": "ROAS tang",
                        "actor": "am",
                    }
                ],
                "results": [{"object": "nhom", "before": "1", "after": "2"}],
            }
        )
        outcome = deliver_report(
            MemoryDispatchStore(),
            report,
            {},
            tenant_id="t",
            forbidden_terms=["ROAS"],
        )
        self.assertEqual(outcome["error"], "unexplained_term")
        self.assertFalse(outcome["sent"])

    def test_tampered_number_is_blocked(self) -> None:
        os.environ[DIGEST_FLAG] = "1"
        report = build_daily_report(FIXTURE)
        report["text"] = report["text"].replace("Chi tiêu: 100", "Chi tiêu: 999")
        store = MemoryDispatchStore()
        outcome = deliver_report(store, report, FIXTURE, tenant_id="t")
        self.assertEqual(outcome["error"], "verifier_blocked")
        self.assertEqual(outcome["verifier"]["mismatches"], ["spend"])
        self.assertFalse(VERIFIER_RESULTS[-1]["ok"])
        written: list[tuple[str, tuple[Any, ...]]] = []
        again = deliver_report(
            MemoryDispatchStore(),
            report,
            FIXTURE,
            tenant_id="00000000-0000-4000-8000-000000000001",
            verifier_writer=lambda sql, params: written.append((sql, params)),
        )
        self.assertEqual(again["error"], "verifier_blocked")
        self.assertIn("INSERT INTO meta_verifier_results", written[0][0])
        self.assertFalse(written[0][1][3])
        self.assertEqual(len(store.rows), 1)
        self.assertEqual(store.rows[0].channel, "in_app_ops")
        self.assertNotIn("Chi tiêu: 999", store.rows[0].payload_text)

    def test_send_uses_outbox_and_skips_email_by_default(self) -> None:
        os.environ[DIGEST_FLAG] = "1"
        store = MemoryDispatchStore()
        outcome = deliver_report(store, build_daily_report(FIXTURE), FIXTURE, tenant_id="tenant-a")
        self.assertTrue(outcome["sent"])
        self.assertFalse(outcome["email"])
        channels = {row.channel for row in store.rows}
        self.assertEqual(channels, {"in_app_ops", "zalo"})
        self.assertTrue(all(row.tenant_id == "tenant-a" for row in store.rows))

    def test_send_hour_follows_configured_timezone(self) -> None:
        moment = datetime(2026, 12, 15, 3, 30, tzinfo=timezone.utc)
        self.assertEqual(local_hour(moment, "Asia/Ho_Chi_Minh"), 10)
        self.assertEqual(local_hour(moment, "UTC"), 3)
