"""Content Agent E6 unit tests. Fake clock. No database and no network."""
from __future__ import annotations

import unittest
from datetime import datetime, timezone

from ptt_meta.business_time import (
    BusinessTimeError,
    add_business_hours,
    business_hours_between,
    calendar_configured,
)
from ptt_meta.content_approval import compute_level, text_shingle_jaccard, validate_approval_policy
from ptt_meta.content_approval_api import dispatch_approvals
from ptt_meta.content_approval_worker import run_once

WEEK = {
    "mon": [["08:00", "12:00"], ["13:00", "17:00"]],
    "tue": [["08:00", "12:00"], ["13:00", "17:00"]],
    "wed": [["08:00", "12:00"], ["13:00", "17:00"]],
    "thu": [["08:00", "12:00"], ["13:00", "17:00"]],
    "fri": [["08:00", "12:00"], ["13:00", "17:00"]],
}


class _Deps:
    def __init__(self, environ):
        self.environ = environ
        self.connect = None
        self.clock = None


class _Who:
    kind = "staff"
    tenant = "e6000000-0000-4000-8000-00000000000a"
    actor = "editor"
    client = ""
    client_scope = "*"


class TestComputeLevel(unittest.TestCase):
    def test_template_without_triggers_is_ca1(self) -> None:
        result = compute_level(text="Bài theo template", claims=[{"claim_type": "du_an"}])
        self.assertEqual(result["level"], "CA1")

    def test_price_claim_is_ca2(self) -> None:
        result = compute_level(claims=[{"claim_type": "gia"}], text="Căn hộ")
        self.assertEqual(result["level"], "CA2")
        self.assertIn("price_or_promo_claim", result["reasons"])

    def test_unknown_claim_type_is_ca2(self) -> None:
        result = compute_level(claims=[{"claim_type": "mystery"}], text="Bài")
        self.assertEqual(result["level"], "CA2")

    def test_real_estate_ai_is_ca2(self) -> None:
        result = compute_level(
            text="Phối cảnh",
            assets=[{"origin": "ai_generated", "params": {"real_estate_project": True, "photorealistic": False}}],
            real_estate_project=True,
        )
        self.assertEqual(result["level"], "CA2")
        self.assertIn("real_estate_ai", result["reasons"])

    def test_each_sac_and_housing_is_ca3(self) -> None:
        for sac in ("HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES", "ISSUES_ELECTIONS_POLITICS"):
            result = compute_level(sac_categories=[sac], text="Bài")
            self.assertEqual(result["level"], "CA3", sac)

    def test_none_sac_stays_ca1(self) -> None:
        result = compute_level(sac_categories=["NONE"], text="Bài thường")
        self.assertEqual(result["level"], "CA1")

    def test_restricted_industry_and_crisis_are_ca3(self) -> None:
        industry = compute_level(restricted_industries=["tài chính"], industry="tài chính", text="Bài")
        self.assertEqual(industry["level"], "CA3")
        crisis = compute_level(crisis_active=True, text="Bài", stored_level="CA1")
        self.assertEqual(crisis["level"], "CA3")

    def test_stored_level_is_not_lowered(self) -> None:
        result = compute_level(stored_level="CA3", text="Bài thường")
        self.assertEqual(result["level"], "CA3")

    def test_real_person_and_photoreal_are_ca2(self) -> None:
        person = compute_level(assets=[{"origin": "real", "params": {"has_real_person": True}}], text="Bài")
        self.assertEqual(person["level"], "CA2")
        photo = compute_level(assets=[{"origin": "ai_generated", "params": {}}], text="Bài", ai_disclosure_required=True)
        self.assertEqual(photo["level"], "CA2")


class TestBusinessTime(unittest.TestCase):
    def test_lunch_break_and_weekend(self) -> None:
        start = datetime(2026, 12, 24, 4, 0, tzinfo=timezone.utc)  # 11:00 Thursday ICT
        due = add_business_hours(
            start, 4, timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK, holidays=[], confirmed_years=[2026],
        )
        # 11:00-12:00 is 1h, lunch, 13:00 + 3h = 16:00 ICT = 09:00 UTC
        self.assertEqual(due, datetime(2026, 12, 24, 9, 0, tzinfo=timezone.utc))
        friday_late = datetime(2026, 12, 25, 9, 30, tzinfo=timezone.utc)  # 16:30 Friday ICT
        monday = add_business_hours(
            friday_late, 1, timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK, holidays=[], confirmed_years=[2026],
        )
        self.assertEqual(monday, datetime(2026, 12, 28, 1, 30, tzinfo=timezone.utc))

    def test_holiday_chain_and_optional_saturday(self) -> None:
        start = datetime(2026, 12, 31, 9, 0, tzinfo=timezone.utc)  # 16:00 Thursday ICT
        due = add_business_hours(
            start, 2, timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK,
            holidays=["2027-01-01"], confirmed_years=[2026, 2027],
        )
        self.assertEqual(due.astimezone(timezone.utc).day, 4)  # Friday 1 Jan holiday, weekend, Monday
        saturday = dict(WEEK)
        saturday["sat"] = [["08:00", "12:00"]]
        sat_due = add_business_hours(
            datetime(2027, 1, 1, 9, 0, tzinfo=timezone.utc), 1,
            timezone_name="Asia/Ho_Chi_Minh", weekly_hours=saturday, holidays=[], confirmed_years=[2027],
        )
        self.assertEqual(sat_due, datetime(2027, 1, 1, 10, 0, tzinfo=timezone.utc))

    def test_other_timezone_with_dst_and_year_boundary(self) -> None:
        week = {key: [["09:00", "17:00"]] for key in ("mon", "tue", "wed", "thu", "fri")}
        # 2026-03-06 is Friday before US DST starts 2026-03-08. 16:00 America/New_York is 21:00 UTC (EST).
        start = datetime(2026, 3, 6, 21, 0, tzinfo=timezone.utc)
        due = add_business_hours(
            start, 2, timezone_name="America/New_York", weekly_hours=week, holidays=[], confirmed_years=[2026],
        )
        # 1 hour left Friday, Monday 09:00-10:00 EDT = 13:00 UTC after DST.
        self.assertEqual(due, datetime(2026, 3, 9, 14, 0, tzinfo=timezone.utc))

    def test_unconfirmed_year_fails_closed(self) -> None:
        with self.assertRaises(BusinessTimeError) as caught:
            add_business_hours(
                datetime(2026, 12, 31, 9, 0, tzinfo=timezone.utc), 2,
                timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK, holidays=[], confirmed_years=[2026],
            )
        self.assertEqual(caught.exception.code, "holiday_year_unconfirmed")

    def test_row_alone_is_not_configured(self) -> None:
        self.assertFalse(calendar_configured({"timezone": "Asia/Ho_Chi_Minh", "weekly_hours": {}, "configured_at": None}))
        hours = business_hours_between(
            datetime(2026, 12, 24, 1, 0, tzinfo=timezone.utc),
            datetime(2026, 12, 24, 3, 0, tzinfo=timezone.utc),
            timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK, holidays=[], confirmed_years=[2026],
        )
        self.assertEqual(hours, 2)

    def test_invalid_policy_is_rejected(self) -> None:
        base = {
            "content_approval.ca3.internal_sla_business_hours": 4,
            "content_approval.ca3.client_sla_business_hours": 24,
            "content_approval.ca3.total_sla_business_hours": 48,
            "content_approval.ca3.reminder_pcts": [50, 80],
            "content_approval.min_lead_business_hours": 48,
            "content_approval.min_lead_business_hours_delegated": 48,
            "content_approval.approval_ttl_hours": None,
            "content_approval.backup_approver_ids": [],
        }
        validate_approval_policy(base)
        bad = dict(base)
        bad["content_approval.ca3.total_sla_business_hours"] = 0
        with self.assertRaises(Exception):
            validate_approval_policy(bad)
        bad = dict(base)
        bad["content_approval.ca3.internal_sla_business_hours"] = True
        with self.assertRaises(Exception):
            validate_approval_policy(bad)


class TestFlagOff(unittest.TestCase):
    def test_flag_off_is_404_before_database(self) -> None:
        status, body = dispatch_approvals(_Deps({}), _Who(), "GET", "/content-approvals", {}, b"")
        self.assertEqual((status, body["error"]), (404, "content_approval_disabled"))

    def test_worker_does_not_run_when_flag_off(self) -> None:
        def boom():
            raise AssertionError("database opened")

        result = run_once(boom, environ={})
        self.assertEqual(result, {"ran": False, "reason": "content_approval_disabled"})

    def test_ca1_auto_flag_is_not_read(self) -> None:
        import pathlib
        text = pathlib.Path(__file__).resolve().parents[1].joinpath("ptt_meta/content_approval.py").read_text()
        self.assertNotIn("PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED", text)
        self.assertNotIn("ca1_auto_approve", text)

    def test_shingles(self) -> None:
        self.assertGreater(text_shingle_jaccard("mở bán căn hộ mẫu", "mở bán căn hộ mẫu"), 0.9)


if __name__ == "__main__":
    unittest.main()
