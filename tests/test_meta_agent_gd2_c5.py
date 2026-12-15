"""Learning blocks optimisation. PB-13 only proposes a pause. PB-14 stays off."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timezone
from pathlib import Path

from ptt_meta.meta_policy import simulate_policy
from ptt_meta.policy_params import policy_param
from ptt_meta.rec_learning import (
    LearningStore,
    attach_policy,
    optimization_block,
    place_change_batch,
    propose_consecutive_breach,
    propose_creative_batch,
    propose_merge,
    propose_scale_step,
    publish_batch,
    significant_edit_label,
)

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
        "learning": "SUCCESS",
        "local_time": "12:00",
        "confidence": "thấp",
    }
    base.update(extra)
    return base


class TestLearningGate(unittest.TestCase):
    def test_unknown_and_cooldown_block_optimisation_except_protection(self) -> None:
        self.assertIsNotNone(optimization_block("UNKNOWN", None))
        self.assertIsNotNone(optimization_block(None, None))
        self.assertIsNotNone(optimization_block("LEARNING", None))
        self.assertIsNotNone(optimization_block("SUCCESS", 6))
        self.assertIsNone(optimization_block("SUCCESS", 7))
        self.assertIsNone(optimization_block("LEARNING", 0, playbook="PB-01"))
        self.assertIsNone(optimization_block("LEARNING", 0, playbook="AUD-27"))
        self.assertIsNone(optimization_block("LEARNING", 0, hard_cap_breach=True))
        self.assertIsNone(significant_edit_label(20))
        self.assertEqual(significant_edit_label(20.01), "có nguy cơ học lại")
        blocked = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(learning="LEARNING"),
        )
        self.assertEqual(blocked["checks"][10]["result"], "FAIL")
        allowed = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND", "playbook_code": "PB-01"},
            _ready(learning="LEARNING"),
        )
        self.assertEqual(allowed["checks"][10]["result"], "PASS")
        cooling = simulate_policy(
            {"code": "budget_increase", "pct": 8, "currency": "VND"},
            _ready(learning="SUCCESS", days_since_significant_edit=0),
        )
        self.assertEqual(cooling["checks"][10]["result"], "FAIL")


class TestPlaybooks(unittest.TestCase):
    def test_merge_breach_scale_and_creative_batch(self) -> None:
        merged = propose_merge(
            [
                {"id": "a", "objective": "OUTCOME_LEADS", "ads": 1, "weekly_results": 10},
                {"id": "b", "objective": "OUTCOME_LEADS", "ads": 1, "weekly_results": 20},
                {"id": "c", "objective": "OUTCOME_LEADS", "ads": 5, "weekly_results": 40},
                {"id": "d", "objective": "OUTCOME_SALES", "ads": 1, "weekly_results": 3},
            ]
        )
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["risk_level"], "R3")
        self.assertEqual(merged[0]["adset_ids"], ["a", "b"])
        self.assertEqual(merged[0]["weekly_results_estimate"], 30)
        self.assertEqual(merged[0]["weekly_results_reference"], 50)
        self.assertTrue(merged[0]["needs_approval"])
        self.assertFalse(policy_param("PB-13.auto_pause").value)
        breach = propose_consecutive_breach(
            {"id": "adset-1", "target_cpl": 100},
            [{"cpl": 140}, {"cpl": 131}],
        )
        self.assertIsNotNone(breach)
        assert breach is not None
        self.assertFalse(breach["auto_pause"])
        self.assertTrue(breach["needs_approval"])
        self.assertEqual(breach["code"], "pause_adset")
        self.assertIsNone(propose_consecutive_breach({"id": "adset-1", "target_cpl": 100}, [{"cpl": 140}]))
        self.assertIsNone(
            propose_consecutive_breach({"id": "adset-1", "target_cpl": 100}, [{"cpl": 130}, {"cpl": 140}])
        )
        self.assertFalse(policy_param("PB-14.enabled").value)
        self.assertFalse(propose_scale_step({"learning_status": "SUCCESS", "days_since_scale_step": 3})["proposed"])
        stepped = propose_scale_step(
            {"learning_status": "SUCCESS", "days_since_scale_step": 3, "currency": "VND", "days_since_significant_edit": 8},
            enabled=True,
        )
        self.assertTrue(stepped["proposed"])
        self.assertEqual(stepped["pct"], 10)
        self.assertFalse(
            propose_scale_step(
                {"learning_status": "LEARNING", "days_since_scale_step": 3},
                enabled=True,
            )["proposed"]
        )
        self.assertFalse(
            propose_scale_step(
                {"learning_status": "SUCCESS", "days_since_scale_step": 2, "days_since_significant_edit": 8},
                enabled=True,
            )["proposed"]
        )
        creative = propose_creative_batch(
            {"id": "set-1", "learning_status": "SUCCESS", "days_since_significant_edit": 8},
            ["cr-1", "cr-2"],
            batches_in_window=0,
        )
        self.assertIsNotNone(creative)
        assert creative is not None
        self.assertEqual(creative["batches"], 1)
        self.assertEqual(creative["window_days"], 7)
        self.assertIsNone(
            propose_creative_batch(
                {"id": "set-1", "learning_status": "SUCCESS", "days_since_significant_edit": 8},
                ["cr-3"],
                batches_in_window=1,
            )
        )
        self.assertIsNone(
            propose_creative_batch(
                {"id": "set-1", "learning_status": "UNKNOWN"},
                ["cr-3"],
                batches_in_window=0,
            )
        )

    def test_batches_stay_on_tuesday_or_friday_and_cap_at_two(self) -> None:
        now = datetime(2026, 12, 15, 15, 0, tzinfo=timezone.utc)
        first = place_change_batch(
            [
                {"adset_id": "set-1", "recommendation_id": "r1"},
                {"adset_id": "set-1", "recommendation_id": "r2"},
            ],
            existing=[],
            now=now,
            tenant_id="00000000-0000-4000-8000-00000000000a",
            ad_account_id="act_000001",
        )
        self.assertEqual(first["status"], "simulated")
        self.assertEqual(first["scheduled_at"].weekday(), 1)
        self.assertEqual(first["adset_ids"], ["set-1"])
        self.assertEqual(first["recommendation_ids"], ["r1", "r2"])
        wednesday = place_change_batch(
            [{"adset_id": "set-2"}],
            existing=[],
            now=datetime(2026, 12, 16, 8, 0, tzinfo=timezone.utc),
            tenant_id="t",
            ad_account_id="act_000001",
        )
        self.assertEqual(wednesday["scheduled_at"].weekday(), 4)
        week = first["week"]
        full = place_change_batch(
            [{"adset_id": "set-3"}],
            existing=[{"week": week, "status": "simulated"}, {"week": week, "status": "simulated"}],
            now=now,
            tenant_id="t",
            ad_account_id="act_000001",
        )
        self.assertEqual(full["status"], "skipped_full")
        self.assertIsNone(full["scheduled_at"])

    def test_policy_flag_and_publish_do_not_write_requests(self) -> None:
        proposal = propose_consecutive_breach({"id": "adset-1", "target_cpl": 100}, [{"cpl": 140}, {"cpl": 150}])
        assert proposal is not None
        previous_policy = os.environ.get("PTT_META_AGENT_POLICY_SIM_ENABLED")
        previous_rec = os.environ.get("PTT_META_AGENT_RECOMMENDATIONS_ENABLED")
        store = LearningStore()
        try:
            os.environ["PTT_META_AGENT_POLICY_SIM_ENABLED"] = "0"
            quiet = attach_policy(proposal, _ready())
            self.assertEqual(quiet["policy_note"], "chưa đánh giá policy")
            os.environ["PTT_META_AGENT_POLICY_SIM_ENABLED"] = "1"
            scored = attach_policy(proposal, _ready())
            self.assertNotEqual(scored["policy"]["decision"], "ALLOW_AUTO")
            self.assertEqual(scored["policy"]["shadow_if_l2"], "REQUIRE_APPROVAL")
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "0"
            self.assertIsNone(publish_batch(store, {"status": "simulated"}))
            self.assertEqual(store.batches, [])
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "1"
            self.assertIsNotNone(publish_batch(store, {"status": "simulated"}))
            self.assertEqual(store.write_requests, [])
        finally:
            if previous_policy is None:
                os.environ.pop("PTT_META_AGENT_POLICY_SIM_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_POLICY_SIM_ENABLED"] = previous_policy
            if previous_rec is None:
                os.environ.pop("PTT_META_AGENT_RECOMMENDATIONS_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = previous_rec

    def test_migration_sql_forces_rls_and_round_trips(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-learning-batches.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-learning-batches.down.sql").read_text(encoding="utf-8")
        self.assertIn("recommendation_ids", up)
        self.assertIn("'simulated'", up)
        self.assertIn("FORCE ROW LEVEL SECURITY", up)
        self.assertNotIn("campaign_write_requests", up)
        self.assertIn("DROP TABLE IF EXISTS meta_change_batches", down)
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
                cur.execute(down)
                cur.execute(up)
                cur.execute(
                    "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'meta_change_batches'"
                )
                self.assertEqual(cur.fetchone()[0], True)
                cur.execute(down)
                cur.execute("SELECT to_regclass('public.meta_change_batches')")
                self.assertIsNone(cur.fetchone()[0])
                cur.execute(up)
                cur.execute(down)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
