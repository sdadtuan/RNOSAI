"""PB-04 keeps an integer budget total inside one campaign or one objective."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.pacing_forecast import project_month_pacing
from ptt_meta.policy_params import policy_param
from ptt_meta.rec_allocation import allocation_needs_approval, allocation_risk, propose_allocation
from ptt_meta.recommendations import RecommendationStore, publish_allocation

TENANT = "00000000-0000-4000-8000-00000000000a"
CLIENT = "00000000-0000-4000-8000-0000000000c1"


def _row(**kwargs):
    base = {
        "id": "a",
        "tenant_id": TENANT,
        "client_id": CLIENT,
        "ad_account_id": "act_000001",
        "level": "adset",
        "campaign_id": "camp-1",
        "cbo": False,
        "objective": "OUTCOME_LEADS",
        "currency": "VND",
        "budget_kind": "daily",
        "budget": 100_000,
        "cpl": 50,
        "results": 8,
        "learning": False,
        "hours_since_edit": 48,
    }
    base.update(kwargs)
    return base


class TestAllocation(unittest.TestCase):
    def test_equal_budgets_stay_inside_ten_percent(self) -> None:
        rows = propose_allocation(
            [_row(id="best", cpl=20, budget=100_000), _row(id="worst", cpl=80, budget=100_000)],
            tenant_id=TENANT,
        )
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["metric_branch"], "FR-6.27 (3)")
        self.assertEqual(row["total_before"], row["total_after"])
        self.assertIsInstance(row["total_before"], int)
        self.assertFalse(row["needs_approval"])
        self.assertEqual(row["risk_level"], "R2")
        self.assertEqual(row["confidence"], "thấp")
        self.assertIsNone(policy_param("PB-04.min_gap_pct").value)
        self.assertIn("không có số", row["evidence"]["question"])
        for change in row["changes"]:
            self.assertLessEqual(change["pct"], 10)
            self.assertIsInstance(change["old"], int)
            self.assertIsInstance(change["new"], int)

    def test_small_winner_increase_is_capped_and_the_cut_matches(self) -> None:
        rows = propose_allocation(
            [_row(id="best", cpl=10, budget=100_000), _row(id="worst", cpl=90, budget=1_000_000)],
            tenant_id=TENANT,
        )
        self.assertEqual(len(rows), 1)
        by_id = {item["id"]: item for item in rows[0]["changes"]}
        self.assertEqual(by_id["best"]["new"] - by_id["best"]["old"], 10_000)
        self.assertEqual(by_id["best"]["pct"], 10)
        self.assertEqual(by_id["worst"]["old"] - by_id["worst"]["new"], 10_000)
        self.assertEqual(rows[0]["total_before"], rows[0]["total_after"])
        self.assertEqual(rows[0]["risk_level"], "R2")

    def test_risk_follows_the_r2_band_not_the_ten_percent_step(self) -> None:
        self.assertEqual(allocation_risk([{"id": "a", "pct": 15, "direction": "increase"}]), "R2")
        self.assertTrue(allocation_needs_approval([{"id": "a", "pct": 15, "direction": "increase"}]))
        self.assertEqual(allocation_risk([{"id": "a", "pct": 10.9, "direction": "increase"}]), "R2")
        self.assertTrue(allocation_needs_approval([{"id": "a", "pct": 10.9, "direction": "increase"}]))
        self.assertEqual(allocation_risk([{"id": "a", "pct": 25, "direction": "increase"}]), "R3")
        self.assertEqual(allocation_risk([{"id": "a", "pct": 60, "direction": "decrease"}]), "R3")
        self.assertEqual(allocation_risk([{"id": "a", "pct": 10, "direction": "increase"}]), "R2")
        self.assertFalse(allocation_needs_approval([{"id": "a", "pct": 10, "direction": "increase"}]))
        wide = [{"id": str(index), "pct": 1, "direction": "increase"} for index in range(11)]
        self.assertEqual(allocation_risk(wide), "R4")

    def test_does_not_silently_drop_the_worst_objects(self) -> None:
        objects = [_row(id=f"ad-{index}", cpl=index, budget=100_000) for index in range(1, 13)]
        rows = propose_allocation(objects, tenant_id=TENANT)
        self.assertEqual(len(rows), 1)
        self.assertLessEqual(len(rows[0]["changes"]), 10)
        ids = {item["id"] for item in rows[0]["changes"]}
        self.assertIn("ad-1", ids)
        self.assertIn("ad-12", ids)
        self.assertGreaterEqual(len(rows[0]["evidence"]["excluded"]), 1)
        self.assertIn("max_objects_per_request", rows[0]["evidence"]["excluded"][0]["reason"])

    def test_groups_by_campaign_or_objective_and_skips_cbo(self) -> None:
        rows = propose_allocation(
            [
                _row(id="same-best", cpl=10),
                _row(id="same-worst", cpl=90),
                _row(id="other-campaign", campaign_id="camp-2", cpl=1),
                _row(id="cbo", cbo=True, cpl=1),
                _row(id="lifetime", budget_kind="lifetime", cpl=1),
                _row(id="usd", currency="USD", cpl=1, budget=50),
                _row(id="learn", learning=True, cpl=1),
                _row(id="pinned", cpl=1),
                _row(id="fresh", hours_since_edit=2, cpl=1),
                _row(id="zero", budget=0, cpl=1),
                _row(id="missing-budget", budget=None, cpl=1),
                _row(
                    id="camp-best",
                    level="campaign",
                    objective="OUTCOME_LEADS",
                    campaign_id=None,
                    cpl=15,
                    budget=200_000,
                ),
                _row(
                    id="camp-worst",
                    level="campaign",
                    objective="OUTCOME_LEADS",
                    campaign_id=None,
                    cpl=40,
                    budget=200_000,
                ),
                _row(
                    id="other-goal",
                    level="campaign",
                    objective="OUTCOME_SALES",
                    campaign_id=None,
                    cpl=1,
                    budget=200_000,
                ),
            ],
            tenant_id=TENANT,
            pins={"pinned"},
        )
        by_scope = {row["scope_id"]: row for row in rows}
        self.assertEqual(set(by_scope), {"camp-1", "OUTCOME_LEADS"})
        self.assertEqual({item["id"] for item in by_scope["camp-1"]["changes"]}, {"same-best", "same-worst"})
        self.assertEqual(by_scope["camp-1"]["budget_kind"], "daily")
        self.assertEqual({item["id"] for item in by_scope["OUTCOME_LEADS"]["changes"]}, {"camp-best", "camp-worst"})

    def test_equal_cpl_is_not_proposed_and_missing_cap_is_recorded(self) -> None:
        self.assertEqual(
            propose_allocation(
                [_row(id="a", cpl=20), _row(id="b", cpl=20)],
                tenant_id=TENANT,
            ),
            [],
        )
        rows = propose_allocation(
            [_row(id="best", cpl=10), _row(id="worst", cpl=40)],
            tenant_id=TENANT,
        )
        self.assertEqual(rows[0]["evidence"]["hard_cap"], "chưa kiểm trần, thiếu cấu hình")
        blocked = propose_allocation(
            [_row(id="best", cpl=10, budget=100_000), _row(id="worst", cpl=40, budget=100_000)],
            tenant_id=TENANT,
            hard_caps={"daily_client": {"value": 50_000, "currency": "VND"}},
        )
        self.assertEqual(blocked, [])
        allowed = propose_allocation(
            [_row(id="best", cpl=10, budget=100_000), _row(id="worst", cpl=40, budget=100_000)],
            tenant_id=TENANT,
            hard_caps={"daily_client": {"value": 500_000, "currency": "VND"}},
        )
        self.assertEqual(allowed[0]["evidence"]["hard_cap"], "đã kiểm trần, không vượt")

    def test_engine_persists_only_when_the_flag_is_on(self) -> None:
        from ptt_meta.audit_stub import NullAuditSink, set_audit_sink

        set_audit_sink(NullAuditSink())
        previous = os.environ.get("PTT_META_AGENT_RECOMMENDATIONS_ENABLED")
        now = datetime(2026, 12, 15, tzinfo=timezone.utc)
        objects = [_row(id="best", cpl=10), _row(id="worst", cpl=40)]
        store = RecommendationStore()
        try:
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "0"
            self.assertEqual(
                publish_allocation(store=store, tenant_id=TENANT, objects=objects, now=now),
                [],
            )
            self.assertEqual(store.write_requests, [])
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "1"
            saved = publish_allocation(store=store, tenant_id=TENANT, objects=objects, now=now)
            again = publish_allocation(store=store, tenant_id=TENANT, objects=objects, now=now)
            self.assertEqual(len(saved), 1)
            self.assertEqual(saved[0].id, again[0].id)
            self.assertEqual(saved[0].playbook_code, "PB-04")
            self.assertEqual(saved[0].risk_level, "R2")
            self.assertEqual(saved[0].confidence, "thấp")
            self.assertEqual(saved[0].evidence["metric_branch"], "FR-6.27 (3)")
            self.assertEqual(saved[0].expires_at, now + timedelta(hours=24))
            self.assertEqual(store.write_requests, [])
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_RECOMMENDATIONS_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = previous
            set_audit_sink(NullAuditSink())


class TestPacing(unittest.TestCase):
    def test_flag_off_does_not_compute_and_null_threshold_does_not_alert(self) -> None:
        daily = [
            {"performance_date": "2026-12-01", "value": 10},
            {"performance_date": "2026-12-02", "value": 10},
        ]
        previous = os.environ.get("PTT_META_AGENT_PACING_FORECAST_ENABLED")
        now = datetime(2026, 12, 15, tzinfo=timezone.utc)
        try:
            os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = "0"
            off = project_month_pacing(daily_rows=daily, month_budget=300, currency="VND", now=now)
            self.assertFalse(off["computed"])
            os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = "1"
            self.assertIsNone(policy_param("allocation.pacing_alert_pct").value)
            on = project_month_pacing(daily_rows=daily, month_budget=300, currency="VND", now=now)
            self.assertTrue(on["computed"])
            self.assertEqual(on["currency"], "VND")
            self.assertIsNone(on["interval"])
            self.assertIsNone(on["alert"])
            self.assertEqual(on["spent"], 20)
            self.assertEqual(on["days_elapsed"], 2)
            self.assertGreater(on["point"], 0)
            zero = project_month_pacing(daily_rows=daily, month_budget=0, currency="VND", now=now)
            self.assertIsNone(zero["alert"])
            self.assertIn("bằng 0", zero["alert_reason"])
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_PACING_FORECAST_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = previous

    def test_month_boundary_uses_ict_and_skips_an_unfinished_today(self) -> None:
        previous = os.environ.get("PTT_META_AGENT_PACING_FORECAST_ENABLED")
        os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = "1"
        try:
            # 2026-11-30 17:30Z is 2026-12-01 00:30 in UTC+7.
            now = datetime(2026, 11, 30, 17, 30, tzinfo=timezone.utc)
            rows = project_month_pacing(
                daily_rows=[
                    {"performance_date": "2026-11-30", "value": 100},
                    {"performance_date": "2026-11-30T17:30:00+00:00", "value": 7, "complete": False},
                ],
                month_budget=300,
                currency="VND",
                now=now,
            )
            self.assertEqual(rows["today_ict"], "2026-12-01")
            self.assertEqual(rows["spent"], 7)
            self.assertEqual(rows["days_elapsed"], 0)
            finished = project_month_pacing(
                daily_rows=[
                    {"performance_date": "2026-11-30", "value": 100},
                    {"performance_date": "2026-12-01", "value": 7, "complete": True},
                ],
                month_budget=300,
                currency="VND",
                now=datetime(2026, 12, 1, 20, 0, tzinfo=timezone.utc),
            )
            self.assertEqual(finished["today_ict"], "2026-12-02")
            self.assertEqual(finished["spent"], 7)
            self.assertEqual(finished["days_elapsed"], 1)
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_PACING_FORECAST_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = previous


if __name__ == "__main__":
    unittest.main()
