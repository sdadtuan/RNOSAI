"""Learning blocks optimisation. PB-13 only proposes a pause. PB-14 stays off."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from ptt_meta.meta_policy import simulate_policy
from ptt_meta.policy_params import STATUS_UNSET, PolicyParam, policy_param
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
        now = datetime(2026, 12, 15, 15, 0, tzinfo=timezone.utc)
        common = {
            "tenant_id": "t1",
            "client_id": "c1",
            "ad_account_id": "act_1",
            "campaign_id": "camp-1",
            "objective": "OUTCOME_LEADS",
            "optimization_event": "LEAD",
            "currency": "VND",
            "level": "adset",
        }
        merged = propose_merge(
            [
                {**common, "id": "a", "ads": 1, "weekly_results": 10, "weekly_budget": 1000, "cpa": 10},
                {**common, "id": "b", "ads": 1, "weekly_results": 20, "weekly_budget": 1000, "cpa": 10},
                {**common, "id": "c", "ads": 5, "weekly_results": 40, "weekly_budget": 5000, "cpa": 10},
                {**common, "id": "d", "objective": "OUTCOME_SALES", "ads": 1, "weekly_results": 3},
                {**common, "id": "other", "ad_account_id": "act_2", "ads": 1, "weekly_results": 4},
            ],
            now=now,
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["adset_ids"], ["a", "b"])
        self.assertEqual(merged[0]["ad_account_id"], "act_1")
        self.assertIsNone(merged[0]["destination_adset_count"])
        self.assertIsNone(merged[0]["weekly_results_per_destination"])
        self.assertEqual(merged[0]["weekly_results_total"], 30)
        self.assertIn("số ad set đích", merged[0]["question"])
        self.assertEqual(merged[0]["audience_overlap"], "chưa kiểm")
        self.assertIn("ít creative", merged[0]["signals"][0]["signals"])
        self.assertEqual(merged[0]["batch"]["status"], "simulated")
        self.assertEqual(
            propose_merge(
                [
                    {**common, "id": "x", "ads": 1},
                    {**common, "id": "y", "ad_account_id": "act_9", "ads": 1},
                ],
                now=now,
                timezone_name="Asia/Ho_Chi_Minh",
            ),
            [],
        )
        thin_budget = propose_merge(
            [
                {**common, "id": "p", "ads": 5, "weekly_budget": 100, "cpa": 10, "weekly_results": 1},
                {**common, "id": "q", "ads": 5, "weekly_budget": 100, "cpa": 10, "weekly_results": 1},
            ],
            now=now,
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(thin_budget[0]["adset_ids"], ["p", "q"])
        self.assertIn("ngân sách không đủ kết quả tuần", thin_budget[0]["signals"][0]["signals"])
        self.assertFalse(policy_param("PB-13.auto_pause").value)
        self.assertIsNone(policy_param("PB-13.min_results").value)
        checks = [
            {"cpl": 140, "checked_at": "2026-12-01T00:00:00+07:00", "sequence": 1},
            {"cpl": 131, "checked_at": "2026-12-02T00:00:00+07:00", "sequence": 2},
        ]
        breach = propose_consecutive_breach({"id": "adset-1", "target_cpl": 100}, checks)
        self.assertIsNotNone(breach)
        assert breach is not None
        self.assertFalse(breach["auto_pause"])
        self.assertEqual(breach["confidence"], "thấp")
        self.assertIn("chưa cấu hình", breach["evidence"]["min_data"])
        self.assertIsNone(propose_consecutive_breach({"id": "adset-1", "target_cpl": 100}, checks[:1]))
        self.assertIsNone(
            propose_consecutive_breach(
                {"id": "adset-1", "target_cpl": 100},
                [
                    {"cpl": 140, "checked_at": "2026-12-01T00:00:00+07:00", "sequence": 1},
                    {"cpl": 140, "checked_at": "2026-12-03T00:00:00+07:00", "sequence": 3},
                ],
            )
        )
        self.assertIsNone(
            propose_consecutive_breach(
                {"id": "adset-1", "target_cpl": 100},
                [
                    {"cpl": 140, "checked_at": "2026-12-01T00:00:00+07:00", "sequence": 1},
                    {"cpl": 140, "checked_at": "2026-12-01T00:00:00+07:00", "sequence": 2},
                ],
            )
        )
        self.assertFalse(policy_param("PB-14.enabled").value)
        self.assertIsNone(policy_param("PB-14.stable_criteria").value)
        self.assertFalse(propose_scale_step({"learning_status": "SUCCESS", "days_since_scale_step": 3})["proposed"])
        stepped = propose_scale_step(
            {
                "learning_status": "SUCCESS",
                "days_since_scale_step": 3,
                "currency": "VND",
                "days_since_significant_edit": 8,
                "crm_confirmed": True,
            },
            enabled=True,
        )
        self.assertTrue(stepped["proposed"])
        self.assertEqual(stepped["pct"], 10)
        self.assertTrue(stepped["needs_approval"])
        self.assertEqual(stepped["shadow_if_l2"], "REQUIRE_APPROVAL")
        self.assertTrue(stepped["guard"]["cb09_marked"])
        self.assertFalse(stepped["guard"]["cb09_live"])
        self.assertIn("không nêu tiêu chí", stepped["evidence"]["question"])
        smaller = propose_scale_step(
            {
                "learning_status": "SUCCESS",
                "days_since_scale_step": 3,
                "days_since_significant_edit": 8,
                "crm_confirmed": True,
                "tenant_auto_increase_pct": 8,
                "prior_pct_24h": 0,
            },
            enabled=True,
        )
        self.assertEqual(smaller["pct"], 8)
        self.assertFalse(
            propose_scale_step(
                {"learning_status": "SUCCESS", "days_since_scale_step": 3, "days_since_significant_edit": 8},
                enabled=True,
            )["proposed"]
        )
        self.assertFalse(
            propose_scale_step(
                {"learning_status": "SUCCESS", "days_since_scale_step": 2, "days_since_significant_edit": 8},
                enabled=True,
            )["proposed"]
        )
        self.assertIsNone(policy_param("creative_bandit.max_new_ads_per_batch").value)
        self.assertEqual(policy_param("change_batching.max_creative_batches_per_window").value, 1)
        creative = propose_creative_batch(
            {"id": "set-1", "learning_status": "SUCCESS", "days_since_significant_edit": 8},
            ["cr-1", "cr-2"],
            batches_in_window=0,
        )
        self.assertIsNotNone(creative)
        assert creative is not None
        self.assertEqual(creative["batches"], 1)
        self.assertEqual(creative["window_days"], 7)
        self.assertIn("FR-6.22", creative["evidence"]["question"])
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

    def test_null_check_count_does_not_propose(self) -> None:
        real = policy_param

        def side(key: str):
            if key == "consecutive_breach.checks":
                return PolicyParam(key, None, "test", STATUS_UNSET)
            return real(key)

        checks = [
            {"cpl": 200, "checked_at": "2026-12-01T00:00:00+07:00", "sequence": 1},
            {"cpl": 200, "checked_at": "2026-12-02T00:00:00+07:00", "sequence": 2},
        ]
        with patch("ptt_meta.rec_learning.policy_param", side_effect=side):
            self.assertIsNone(propose_consecutive_breach({"id": "adset-1", "target_cpl": 100}, checks))

    def test_batches_stay_on_tuesday_or_friday_and_cap_at_two(self) -> None:
        now = datetime(2026, 12, 15, 15, 0, tzinfo=timezone.utc)
        tenant = "00000000-0000-4000-8000-00000000000a"
        first = place_change_batch(
            [
                {"adset_id": "set-1", "recommendation_id": "r1"},
                {"adset_id": "set-1", "recommendation_id": "r2"},
            ],
            existing=[],
            now=now,
            tenant_id=tenant,
            ad_account_id="act_000001",
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(first["status"], "simulated")
        self.assertIsNone(first["scheduled_at"])
        self.assertEqual(first["scheduled_on"].weekday(), 4)
        self.assertIn("preferred_hour", first["question"])
        self.assertEqual(first["adset_ids"], ["set-1"])
        self.assertEqual(first["recommendation_ids"], ["r1", "r2"])
        other_account = place_change_batch(
            [{"adset_id": "set-9"}],
            existing=[
                {"tenant_id": tenant, "ad_account_id": "act_000001", "week": first["week"], "status": "simulated"},
                {"tenant_id": tenant, "ad_account_id": "act_000001", "week": first["week"], "status": "simulated"},
            ],
            now=now,
            tenant_id=tenant,
            ad_account_id="act_000002",
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(other_account["status"], "simulated")
        full = place_change_batch(
            [{"adset_id": "set-3"}],
            existing=[
                {"tenant_id": tenant, "ad_account_id": "act_000001", "week": first["week"], "status": "simulated", "adset_ids": ["old"]},
                {"tenant_id": tenant, "ad_account_id": "act_000001", "week": first["week"], "status": "simulated", "adset_ids": ["older"]},
            ],
            now=now,
            tenant_id=tenant,
            ad_account_id="act_000001",
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(full["status"], "skipped_full")
        attached = place_change_batch(
            [{"adset_id": "set-1", "recommendation_id": "r3"}],
            existing=[{"id": "batch-1", "tenant_id": tenant, "ad_account_id": "act_000001", "week": first["week"], "status": "simulated", "adset_ids": ["set-1"]}],
            now=now,
            tenant_id=tenant,
            ad_account_id="act_000001",
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(attached["status"], "attached")
        self.assertEqual(attached["batch_id"], "batch-1")
        urgent = place_change_batch(
            [{"adset_id": "set-1", "playbook_code": "PB-01"}],
            existing=[],
            now=now,
            tenant_id=tenant,
            ad_account_id="act_000001",
            timezone_name="Asia/Ho_Chi_Minh",
        )
        self.assertEqual(urgent["status"], "not_batched")

    def test_policy_flag_and_publish_do_not_write_requests(self) -> None:
        proposal = propose_consecutive_breach(
            {"id": "adset-1", "target_cpl": 100},
            [
                {"cpl": 140, "checked_at": "2026-12-01T00:00:00+07:00", "sequence": 1},
                {"cpl": 150, "checked_at": "2026-12-02T00:00:00+07:00", "sequence": 2},
            ],
        )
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
