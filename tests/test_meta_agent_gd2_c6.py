"""Spend increases need a person while the independent model has no method."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.meta_policy import simulate_policy
from ptt_meta.policy_params import policy_param
from ptt_meta.rec_learning import propose_scale_step
from ptt_meta.spend_guard import assess_spend_increase


def _ready(**extra):
    base = {
        "caps": ["meta_agent_rec:decide"],
        "in_client_scope": True,
        "data_age_minutes": 5,
        "hours_since_edit": 48,
        "prior_pct_24h": 0,
        "cr_count_today": 0,
        "shift_pct_today": 0,
        "pinned": False,
        "hours_since_manual_edit": 48,
        "open_cr": False,
        "learning": "SUCCESS",
        "local_time": "12:00",
    }
    base.update(extra)
    return base


class TestSpendGuard(unittest.TestCase):
    def test_unset_method_needs_a_person_and_ignores_meta(self) -> None:
        self.assertIsNone(policy_param("independent_model.method").value)
        self.assertIsNone(policy_param("independent_model.divergence").value)
        guard = assess_spend_increase(proposed_pct=8, meta_suggested_pct=80)
        self.assertFalse(guard["confirmed"])
        self.assertTrue(guard["needs_approval"])
        self.assertEqual(guard["confidence"], "thấp")
        self.assertEqual(guard["proposed_pct"], 8)
        self.assertFalse(guard["meta_suggestion_used"])
        self.assertTrue(guard["cb09_marked"])
        self.assertFalse(guard["cb09_live"])
        self.assertIn("Q-N6", guard["question"])
        scored = simulate_policy({"code": "budget_increase", "pct": 8, "currency": "VND"}, _ready())
        self.assertEqual(scored["shadow_if_l2"], "REQUIRE_APPROVAL")
        self.assertEqual(scored["risk_level"], "R2")
        self.assertNotEqual(scored["decision"], "ALLOW_AUTO")

    def test_count_and_total_stop_the_next_increase(self) -> None:
        now = datetime(2026, 12, 15, tzinfo=timezone.utc)
        prior = [
            {"object_id": "ad-1", "pct": 10, "at": now - timedelta(days=index)}
            for index in range(1, 4)
        ]
        blocked = assess_spend_increase(proposed_pct=8, increases=prior, now=now, object_id="ad-1")
        self.assertTrue(blocked["over_count"])
        two = prior[:2]
        held = assess_spend_increase(proposed_pct=10, increases=two, now=now, object_id="ad-1")
        self.assertFalse(held["over_count"])
        self.assertFalse(held["over_total"])
        over = assess_spend_increase(
            proposed_pct=0.01,
            increases=[{"object_id": "ad-1", "pct": 30, "at": now - timedelta(days=1)}],
            now=now,
            object_id="ad-1",
        )
        self.assertTrue(over["over_total"])
        exact = assess_spend_increase(
            proposed_pct=10,
            increases=[{"object_id": "ad-1", "pct": 20, "at": now - timedelta(days=1)}],
            now=now,
            object_id="ad-1",
        )
        self.assertFalse(exact["over_total"])
        stale = assess_spend_increase(
            proposed_pct=8,
            increases=[{"object_id": "ad-1", "pct": 10, "at": now - timedelta(days=20)}],
            now=now,
            object_id="ad-1",
        )
        self.assertFalse(stale["over_count"])
        scale = propose_scale_step(
            {
                "id": "ad-1",
                "learning_status": "SUCCESS",
                "days_since_scale_step": 3,
                "days_since_significant_edit": 8,
                "crm_confirmed": True,
                "currency": "VND",
                "increase_history": prior,
                "now": now,
            },
            enabled=True,
        )
        self.assertFalse(scale["proposed"])
        self.assertEqual(scale["reason"], "chạm spend_increase_guard")
        worsened = propose_scale_step(
            {
                "learning_status": "SUCCESS",
                "days_since_scale_step": 3,
                "days_since_significant_edit": 8,
                "crm_confirmed": True,
                "protective_worsened": True,
            },
            enabled=True,
        )
        self.assertFalse(worsened["proposed"])


if __name__ == "__main__":
    unittest.main()
