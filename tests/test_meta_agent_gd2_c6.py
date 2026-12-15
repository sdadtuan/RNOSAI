"""Spend increases need a person while the independent model has no method."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from ptt_meta.meta_policy import simulate_policy
from ptt_meta.policy_params import STATUS_MD, PolicyParam, policy_param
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
        now = datetime(2026, 12, 15, tzinfo=timezone.utc)
        guard = assess_spend_increase(
            proposed_pct=8,
            meta_suggested_pct=80,
            now=now,
            object_id="ad-1",
            ad_account_id="act_1",
        )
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
            {
                "object_id": "ad-1",
                "ad_account_id": "act_1",
                "direction": "increase",
                "pct": 10,
                "at": now - timedelta(days=index),
            }
            for index in range(1, 4)
        ]
        blocked = assess_spend_increase(
            proposed_pct=8, increases=prior, now=now, object_id="ad-1", ad_account_id="act_1"
        )
        self.assertTrue(blocked["over_count"])
        two = prior[:2]
        held = assess_spend_increase(
            proposed_pct=10, increases=two, now=now, object_id="ad-1", ad_account_id="act_1"
        )
        self.assertFalse(held["over_count"])
        self.assertFalse(held["over_total"])
        over = assess_spend_increase(
            proposed_pct=0.01,
            increases=[{"object_id": "ad-1", "ad_account_id": "act_1", "direction": "increase", "pct": 30, "at": now - timedelta(days=1)}],
            now=now,
            object_id="ad-1",
            ad_account_id="act_1",
        )
        self.assertTrue(over["over_total"])
        exact = assess_spend_increase(
            proposed_pct=10,
            increases=[{"object_id": "ad-1", "ad_account_id": "act_1", "direction": "increase", "pct": 20, "at": now - timedelta(days=1)}],
            now=now,
            object_id="ad-1",
            ad_account_id="act_1",
        )
        self.assertFalse(exact["over_total"])
        stale = assess_spend_increase(
            proposed_pct=8,
            increases=[{"object_id": "ad-1", "ad_account_id": "act_1", "direction": "increase", "pct": 10, "at": now - timedelta(days=20)}],
            now=now,
            object_id="ad-1",
            ad_account_id="act_1",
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
                "ad_account_id": "act_1",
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

    def test_streak_reset_confirmation_and_input_guards(self) -> None:
        now = datetime(2026, 12, 15, tzinfo=timezone.utc)
        account = "act_1"
        series = [
            {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 1, "at": now - timedelta(days=4)},
            {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 1, "at": now - timedelta(days=3)},
            {"object_id": "ad-1", "ad_account_id": account, "direction": "decrease", "pct": 1, "at": now - timedelta(days=2)},
            {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 1, "at": now - timedelta(days=1)},
        ]
        broken = assess_spend_increase(
            proposed_pct=1, changes=series, now=now, object_id="ad-1", ad_account_id=account
        )
        self.assertFalse(broken["over_count"])
        self.assertFalse(broken["over_total"])
        reset_at = now - timedelta(days=2)
        counted = [
            {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 10, "at": now - timedelta(days=index)}
            for index in range(1, 5)
        ]
        after_reset = assess_spend_increase(
            proposed_pct=1,
            changes=counted,
            now=now,
            object_id="ad-1",
            ad_account_id=account,
            resets=[{"at": reset_at, "actor_id": "actor-1"}],
        )
        self.assertFalse(after_reset["over_count"])
        self.assertEqual(after_reset["evidence"]["reset_actor_id"], "actor-1")
        self.assertNotIn("@", " ".join(after_reset["reasons"]))
        missing_id = assess_spend_increase(
            proposed_pct=1,
            changes=[{"object_id": "other", "ad_account_id": account, "direction": "increase", "pct": 10, "at": now}] * 5,
            now=now,
            object_id="",
            ad_account_id=account,
        )
        self.assertTrue(missing_id["needs_approval"])
        self.assertFalse(missing_id["over_count"])
        self.assertIn("object_id", " ".join(missing_id["reasons"]))
        missing_now = assess_spend_increase(proposed_pct=1, now=None, object_id="ad-1", ad_account_id=account)
        self.assertTrue(missing_now["needs_approval"])
        self.assertIn("UTC", " ".join(missing_now["reasons"]))
        undated = assess_spend_increase(
            proposed_pct=1,
            changes=[
                {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 10},
                {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 10},
                {"object_id": "ad-1", "ad_account_id": account, "direction": "increase", "pct": 10},
            ],
            now=now,
            object_id="ad-1",
            ad_account_id=account,
        )
        self.assertTrue(undated["over_count"])
        self.assertGreaterEqual(undated["evidence"]["missing_at"], 1)
        others = [
            {"object_id": f"ad-{index}", "ad_account_id": account, "direction": "increase", "pct": 1, "at": now - timedelta(days=index)}
            for index in range(1, 4)
        ]
        account_hit = assess_spend_increase(
            proposed_pct=1, changes=others, now=now, object_id="ad-9", ad_account_id=account
        )
        self.assertFalse(account_hit["over_count"])
        self.assertTrue(account_hit["over_count_account"])
        real = policy_param

        def side(key: str):
            if key == "independent_model.method":
                return PolicyParam(key, "fixture-method", "test", STATUS_MD)
            if key == "independent_model.divergence":
                return PolicyParam(key, "fixture-divergence", "test", STATUS_MD)
            return real(key)

        with patch("ptt_meta.spend_guard.policy_param", side_effect=side):
            unseen = assess_spend_increase(proposed_pct=1, now=now, object_id="ad-1", ad_account_id=account)
            self.assertIs(unseen["confirmed"], False)
            self.assertTrue(unseen["needs_approval"])
            self.assertTrue(unseen["cb09_marked"])
            self.assertIn("chưa đối chiếu", " ".join(unseen["reasons"]))
            matched = assess_spend_increase(
                proposed_pct=1,
                now=now,
                object_id="ad-1",
                ad_account_id=account,
                comparison={"performed": True, "matched": True},
            )
            self.assertIs(matched["confirmed"], True)
            self.assertFalse(matched["needs_approval"])
            self.assertFalse(matched["cb09_marked"])

        def require_off(key: str):
            if key == "spend_increase_guard.require_independent_model_confirmation":
                return PolicyParam(key, False, "test", STATUS_MD)
            return real(key)

        with patch("ptt_meta.spend_guard.policy_param", side_effect=require_off):
            quiet = assess_spend_increase(proposed_pct=1, now=now, object_id="ad-1", ad_account_id=account)
            self.assertFalse(quiet["needs_approval"])
            self.assertFalse(quiet["cb09_marked"])


if __name__ == "__main__":
    unittest.main()
