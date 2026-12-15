"""Policy scores only. L1 never auto-applies. The L2 column is a preview."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

from ptt_meta.meta_policy import PolicyStore, publish_simulation, simulate_policy
from ptt_meta.policy_params import policy_param

ROOT = Path(__file__).resolve().parents[1]


def _ready(**extra):
    base = {
        "caps": ["meta_agent_rec:decide"],
        "in_client_scope": True,
        "data_age_minutes": 5,
        "freshness_kind": "budget",
        "hours_since_edit": 48,
        "prior_pct_24h": 0,
        "cr_count_today": 0,
        "shift_pct_today": 0,
        "pinned": False,
        "hours_since_manual_edit": 48,
        "open_cr": False,
        "learning": False,
        "local_time": "12:00",
        "confidence": "thấp",
    }
    base.update(extra)
    return base


class TestPolicyMatrix(unittest.TestCase):
    def test_budget_boundaries_match_the_spec_examples(self) -> None:
        cases = [
            (8, "budget_increase", "REQUIRE_APPROVAL", "R2"),
            (10, "budget_increase", "REQUIRE_APPROVAL", "R2"),
            (10.01, "budget_increase", "REQUIRE_APPROVAL", "R2"),
            (15, "budget_increase", "REQUIRE_APPROVAL", "R2"),
            (25, "budget_increase", "REQUIRE_APPROVAL", "R3"),
            (8, "budget_decrease", "ALLOW_AUTO", "R2"),
            (10, "budget_decrease", "ALLOW_AUTO", "R2"),
            (15, "budget_decrease", "REQUIRE_APPROVAL", "R2"),
            (40, "budget_decrease", "REQUIRE_APPROVAL", "R2"),
            (60, "budget_decrease", "REQUIRE_APPROVAL", "R3"),
        ]
        for pct, code, shadow, risk in cases:
            with self.subTest(pct=pct, code=code):
                row = simulate_policy({"code": code, "pct": pct, "currency": "VND"}, _ready())
                self.assertEqual(row["shadow_if_l2"], shadow)
                self.assertEqual(row["risk_level"], risk)
                self.assertEqual(row["applied_level"], "L1")
                self.assertNotEqual(row["decision"], "ALLOW_AUTO")
                self.assertEqual(len(row["checks"]), 13)
                self.assertEqual([item["step"] for item in row["checks"]], list(range(1, 14)))

    def test_cumulative_change_and_hard_cap_and_unknown_action(self) -> None:
        stacked = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(prior_pct_24h=3),
        )
        self.assertEqual(stacked["shadow_if_l2"], "REQUIRE_APPROVAL")
        self.assertEqual(stacked["risk_level"], "R2")
        denied = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "budget_delta": 5},
            _ready(
                hard_caps={"daily_client": {"value": 10, "currency": "VND"}},
                running_budget=15,
                pending_budget=5,
                month_spend=0,
            ),
        )
        self.assertEqual(denied["decision"], "DENY")
        self.assertIn("trần cứng", denied["explanation"])
        evidence = denied["checks"][5]["evidence"]
        self.assertEqual(evidence["running_budget"], 15)
        self.assertEqual(evidence["pending_budget"], 5)
        self.assertEqual(evidence["action_delta"], 5)
        self.assertEqual(evidence["configured_sum"], 25)
        unknown = simulate_policy({"code": "not_in_matrix"}, _ready())
        self.assertTrue(unknown["decision_code"].startswith("DENY"))
        self.assertIn("ma trận", unknown["explanation"])
        self.assertTrue(_has_vietnamese(unknown["explanation"]))

    def test_tenant_cannot_raise_the_ten_percent_cap(self) -> None:
        rejected = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(tenant_auto_increase_pct=12),
        )
        self.assertEqual(rejected["decision"], "DENY")
        self.assertIn("10%", rejected["explanation"])
        tighter = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            _ready(tenant_auto_increase_pct=8),
        )
        self.assertEqual(tighter["shadow_if_l2"], "REQUIRE_APPROVAL")

    def test_pause_codes_always_need_a_person_and_missing_parts_warn(self) -> None:
        for code in ("pause_ad", "pause_adset", "pause_campaign_protective"):
            paused = simulate_policy({"code": code}, _ready())
            self.assertEqual(paused["shadow_if_l2"], "REQUIRE_APPROVAL", code)
            self.assertEqual(paused["risk_level"], "R2", code)
            self.assertNotEqual(paused["decision"], "DENY", code)
            self.assertIn("Câu 22", paused["explanation"])
        paused = simulate_policy({"code": "pause_ad"}, _ready())
        warns = {item["step"]: item for item in paused["checks"]}
        for step in (1, 2, 10):
            self.assertEqual(warns[step]["result"], "WARN")
            self.assertIn("chưa triển khai (GĐ3)", warns[step]["explanation"])
        self.assertEqual(policy_param("risk.budget.max_abs_change_per_day").value, None)
        self.assertEqual(warns[7]["result"], "WARN")
        legacy = simulate_policy({"code": "pause"}, _ready())
        self.assertTrue(legacy["decision_code"].startswith("DENY"))

    def test_review_edges_for_reallocate_freshness_caps_and_blackout(self) -> None:
        realloc = simulate_policy(
            {
                "code": "budget_reallocate",
                "currency": "VND",
                "changes": [{"id": "a", "pct": 10.01, "direction": "increase"}],
            },
            _ready(),
        )
        self.assertNotEqual(realloc["shadow_if_l2"], "ALLOW_AUTO")
        self.assertEqual(realloc["risk_level"], "R2")
        plus_15 = simulate_policy(
            {"code": "budget_reallocate", "currency": "VND", "changes": [{"id": "a", "pct": 15, "direction": "increase"}]},
            _ready(),
        )
        self.assertEqual(plus_15["risk_level"], "R2")
        self.assertEqual(plus_15["shadow_if_l2"], "REQUIRE_APPROVAL")
        plus_25 = simulate_policy(
            {"code": "budget_reallocate", "currency": "VND", "changes": [{"id": "a", "pct": 25, "direction": "increase"}]},
            _ready(),
        )
        self.assertEqual(plus_25["risk_level"], "R3")
        down_60 = simulate_policy(
            {"code": "budget_reallocate", "currency": "VND", "changes": [{"id": "a", "pct": 60, "direction": "decrease"}]},
            _ready(),
        )
        self.assertEqual(down_60["risk_level"], "R3")
        stacked = simulate_policy(
            {"code": "budget_reallocate", "currency": "VND", "changes": [{"id": "a", "pct": 8, "direction": "increase"}]},
            _ready(prior_pct_24h={"a": 3}),
        )
        self.assertEqual(stacked["shadow_if_l2"], "REQUIRE_APPROVAL")
        wide = [{"id": str(index), "pct": 1, "direction": "increase"} for index in range(11)]
        self.assertEqual(
            simulate_policy({"code": "budget_reallocate", "currency": "VND", "changes": wide}, _ready())["risk_level"],
            "R4",
        )
        self.assertEqual(
            simulate_policy({"code": "budget_increase", "pct": 8, "currency": "VND"}, _ready(hours_since_manual_edit=0))["decision"],
            "DENY",
        )
        self.assertEqual(
            simulate_policy({"code": "budget_increase", "pct": 8, "currency": "VND"}, _ready(data_age_minutes=0))["decision"],
            "REQUIRE_APPROVAL",
        )
        missing_age = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(data_age_minutes=None),
        )
        self.assertEqual(missing_age["decision"], "DENY")
        self.assertIn("E_STALE_DATA", missing_age["explanation"])
        unset_limit = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(freshness_limit=None),
        )
        self.assertEqual(unset_limit["checks"][3]["result"], "WARN")
        self.assertNotEqual(unset_limit["decision"], "DENY")
        month = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "budget_delta": 0},
            _ready(
                hard_caps={"monthly_client": {"value": 100, "currency": "VND"}},
                running_budget=10,
                pending_budget=0,
                month_spend=150,
            ),
        )
        self.assertEqual(month["decision"], "DENY")
        self.assertEqual(month["checks"][5]["evidence"]["month_spend"], 150)
        raised = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "budget_delta": 5, "raises_cap": True},
            _ready(
                hard_caps={"daily_client": {"value": 10, "currency": "VND"}},
                running_budget=15,
                pending_budget=5,
                month_spend=0,
            ),
        )
        self.assertNotEqual(raised["decision"], "DENY")
        self.assertEqual(raised["risk_level"], "R4")
        shifted = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "shift_pct": 8},
            _ready(shift_pct_today=25),
        )
        self.assertEqual(shifted["decision"], "DENY")
        self.assertIn("30%", shifted["explanation"])
        self.assertEqual(
            simulate_policy({"code": "budget_increase", "pct": 8, "currency": "VND"}, _ready(hours_since_edit=0))["decision"],
            "DENY",
        )
        self.assertNotEqual(
            simulate_policy({"code": "pause_ad"}, _ready(hours_since_edit=0))["decision"],
            "DENY",
        )
        held = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(local_time="03:00"),
        )
        self.assertTrue(held["on_hold"])
        self.assertIn("ON_HOLD", held["decision_code"])
        rolled = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "rollback": True},
            _ready(hours_since_edit=0, seconds_since_edit=31, local_time="03:00"),
        )
        self.assertNotEqual(rolled["decision"], "DENY")
        self.assertFalse(rolled["on_hold"])
        self.assertEqual(rolled["checks"][0]["result"], "WARN")
        self.assertEqual(rolled["checks"][9]["result"], "WARN")
        too_soon = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "rollback": True},
            _ready(hours_since_edit=0, seconds_since_edit=10),
        )
        self.assertEqual(too_soon["decision"], "DENY")
        self.assertIn("30 giây", too_soon["explanation"])

    def test_flag_off_writes_nothing(self) -> None:
        previous = os.environ.get("PTT_META_AGENT_POLICY_SIM_ENABLED")
        store = PolicyStore()
        try:
            os.environ["PTT_META_AGENT_POLICY_SIM_ENABLED"] = "0"
            quiet = publish_simulation(
                store=store,
                action={"code": "budget_increase", "pct": 8, "currency": "VND"},
                context=_ready(),
                recommendation_id=None,
            )
            self.assertFalse(quiet["evaluated"])
            self.assertEqual(quiet["note"], "chưa đánh giá policy")
            self.assertEqual(store.evaluations, [])
            self.assertEqual(store.write_requests, [])
            os.environ["PTT_META_AGENT_POLICY_SIM_ENABLED"] = "1"
            saved = publish_simulation(
                store=store,
                action={"code": "budget_increase", "pct": 8, "currency": "VND"},
                context=_ready(),
                recommendation_id=None,
            )
            self.assertTrue(saved["evaluated"])
            self.assertEqual(saved["stage"], "simulate")
            self.assertIsNone(saved["recommendation_id"])
            self.assertEqual(len(store.evaluations), 1)
            self.assertEqual(store.write_requests, [])
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_POLICY_SIM_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_POLICY_SIM_ENABLED"] = previous

    def test_every_failure_has_a_vietnamese_explanation(self) -> None:
        samples = [
            simulate_policy({"code": "create_draft", "status": "ACTIVE"}, _ready()),
            simulate_policy({"code": "budget_increase", "pct": 8, "currency": "VND"}, _ready(data_age_minutes=90)),
            simulate_policy({"code": "budget_increase", "pct": 8, "currency": "VND"}, _ready(pinned=True)),
            simulate_policy(
                {"code": "budget_increase", "pct": 8, "currency": "USD"},
                _ready(
                    hard_caps={"daily_client": {"value": 100, "currency": "VND"}},
                    running_budget=10,
                    pending_budget=0,
                    month_spend=0,
                ),
            ),
        ]
        for row in samples:
            self.assertEqual(row["decision"], "DENY")
            failed = [item for item in row["checks"] if item["result"] == "FAIL"]
            self.assertGreaterEqual(len(failed), 1)
            for item in failed:
                self.assertTrue(_has_vietnamese(item["explanation"]))

    def test_migration_sql_forces_rls_and_round_trips(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-policy.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-policy.down.sql").read_text(encoding="utf-8")
        recommendations = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-recommendations.sql").read_text(encoding="utf-8")
        recommendations_down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-recommendations.down.sql").read_text(encoding="utf-8")
        self.assertIn("recommendation_id  UUID", up)
        self.assertIn("'simulate'", up)
        self.assertIn("FORCE ROW LEVEL SECURITY", up)
        self.assertNotIn("campaign_write_requests", up)
        self.assertIn("DROP TABLE IF EXISTS meta_policy_evaluations", down)
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            return
        try:
            import psycopg2
        except ImportError:
            return
        conn = psycopg2.connect(url)
        conn.autocommit = True
        try:
            with conn.cursor() as cur:
                cur.execute(recommendations_down)
                cur.execute(recommendations)
                cur.execute(down)
                cur.execute(up)
                cur.execute(
                    "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'meta_policy_evaluations'"
                )
                self.assertEqual(cur.fetchone()[0], True)
                cur.execute(down)
                cur.execute("SELECT to_regclass('public.meta_policy_evaluations')")
                self.assertIsNone(cur.fetchone()[0])
                cur.execute(up)
                cur.execute(down)
                cur.execute(recommendations_down)
        finally:
            conn.close()


def _has_vietnamese(text: str) -> bool:
    return any(ord(char) > 127 for char in text)


if __name__ == "__main__":
    unittest.main()
