"""PB-04 keeps the budget total. Pacing stays quiet while its alert threshold is null."""
from __future__ import annotations

import os
import unittest

from ptt_meta.pacing_forecast import project_month_pacing
from ptt_meta.policy_params import policy_param
from ptt_meta.rec_allocation import propose_allocation


def _row(**kwargs):
    base = {
        "id": "a",
        "ad_account_id": "act_000001",
        "currency": "VND",
        "budget": 100,
        "cpl": 50,
        "results": 8,
        "learning": False,
        "hours_since_edit": 48,
    }
    base.update(kwargs)
    return base


class TestAllocation(unittest.TestCase):
    def test_total_is_unchanged_and_a_large_step_needs_approval(self) -> None:
        rows = propose_allocation(
            [_row(id="best", cpl=20, budget=100), _row(id="worst", cpl=80, budget=100)],
            tenant_id="t",
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["metric"], "CPL nền tảng")
        self.assertEqual(rows[0]["total_before"], rows[0]["total_after"])
        self.assertTrue(rows[0]["needs_approval"])
        self.assertGreater(max(item["pct"] for item in rows[0]["changes"]), 10)

    def test_does_not_mix_currencies_and_skips_learning_pins_and_fresh_edits(self) -> None:
        rows = propose_allocation(
            [
                _row(id="vnd-best", cpl=10),
                _row(id="vnd-worst", cpl=90),
                _row(id="usd", currency="USD", cpl=1, budget=50),
                _row(id="learn", learning=True, cpl=1),
                _row(id="pinned", cpl=1),
                _row(id="fresh", hours_since_edit=2, cpl=1),
            ],
            tenant_id="t",
            pins={"pinned"},
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["currency"], "VND")
        ids = {item["id"] for item in rows[0]["changes"]}
        self.assertEqual(ids, {"vnd-best", "vnd-worst"})


class TestPacing(unittest.TestCase):
    def test_flag_off_does_not_compute_and_null_threshold_does_not_alert(self) -> None:
        daily = [
            {"performance_date": "2026-12-01", "value": 10},
            {"performance_date": "2026-12-02", "value": 10},
        ]
        previous = os.environ.get("PTT_META_AGENT_PACING_FORECAST_ENABLED")
        try:
            os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = "0"
            off = project_month_pacing(daily_rows=daily, month_budget=300, days_in_month=30, days_elapsed=2, currency="VND")
            self.assertFalse(off["computed"])
            os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = "1"
            self.assertIsNone(policy_param("allocation.pacing_alert_pct").value)
            on = project_month_pacing(daily_rows=daily, month_budget=300, days_in_month=30, days_elapsed=2, currency="VND")
            self.assertTrue(on["computed"])
            self.assertEqual(on["currency"], "VND")
            self.assertIsNone(on["interval"])
            self.assertIsNone(on["alert"])
            self.assertGreater(on["point"], 0)
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_PACING_FORECAST_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_PACING_FORECAST_ENABLED"] = previous


if __name__ == "__main__":
    unittest.main()
