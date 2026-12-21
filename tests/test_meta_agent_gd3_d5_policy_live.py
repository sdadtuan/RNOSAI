"""GĐ3 D5: live Policy Engine boundaries (in memory, no DB, no network, no model).

The Postgres side (meta_policies per level, meta_policy_evaluations, CR wiring) is in
test_meta_agent_gd3_d5_db.py.
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any

from ptt_meta.change_requests import (
    FLAG as CR_FLAG,
    ChangeItem,
    ChangeRequestError,
    InMemoryChangeRequestRepository,
    PolicyLiveDisabled,
    create_change_request,
    run_policy_check,
    transition_change_request,
)
from ptt_meta.autonomy_grant import GRANT_CTX_KEY, AutonomyGrant
from ptt_meta.circuit_breakers import FLAG as CB_FLAG
from ptt_meta.kill_switches import FLAG as KS_FLAG
from ptt_meta.meta_policy import evaluate_policy, record_live_evaluation, simulate_policy
from ptt_meta.meta_policy_live import L2_FLAG, account_local_time, evaluation_row
from ptt_meta.policy_params import POLICY_LIVE_FLAG, InMemoryPolicyDocumentStore, PolicyDocument
from ptt_meta.preflight import preflight_gate
from ptt_meta.write_gateway import FLAG as WG_FLAG

SNAPSHOT = Path(__file__).parent / "fixtures" / "gd3_d4_policy_snapshot_d3.json"
TENANT = "d1000000-0000-4000-8000-00000000000a"
OTHER = "d1000000-0000-4000-8000-00000000000b"
CLIENT = "d1000000-0000-4000-8000-0000000000ca"
ON = {POLICY_LIVE_FLAG: "1"}
L2 = {POLICY_LIVE_FLAG: "1", L2_FLAG: "1"}
L2_PARAMS = {"autonomy.max_level": "L2"}
INC = {"code": "budget_increase", "pct": 10, "currency": "VND", "object_id": "as-1"}
DEC = {"code": "budget_decrease", "pct": 5, "currency": "VND", "object_id": "as-1"}
PF_PASS = {"ran": True, "verdict": "PASS", "checks": [{"rule_id": "FR-10.10", "verdict": "PASS", "reason": "x"}],
           "ruleset_version": "gd2-c9"}


def dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def ctx(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"],
        "in_client_scope": True,
        "source": "agent",
        "data_age_minutes": 10,
        "learning_status": "SUCCESS",
        "days_since_significant_edit": 30,
        "batches_this_week": 0,
        "days_since_last_scale_step": 10,
        "hours_since_edit": 48,
        "seconds_since_edit": 3600,
        "cr_count_today": 0,
        "shift_pct_today": 0,
        "budget_changes_24h": [],
        "local_time": "14:00",
    }
    base.update(kw)
    return base


def l2_grant(code: str) -> dict[str, Any]:
    """GĐ3 D10: a level above L1 needs the server grant (gate passed); policy L2 + flag alone stay L1."""
    return {"tenant_id": TENANT, GRANT_CTX_KEY: AutonomyGrant(TENANT, CLIENT, None, code, "L2")}


class GrantHook:
    """Stands in for autonomy_promotion.AutonomyHook (the ledger is tested in the D10 tests)."""

    def prepare(self, unit: Any, row: Any, action: Any, context: dict[str, Any], params: Any) -> None:
        context[GRANT_CTX_KEY] = AutonomyGrant(TENANT, CLIENT, None, str(action["code"]), "L2")

    def finish(self, *_args: Any) -> None:
        return None


def ev(action: dict[str, Any], *, stage: str = "create", params: Any = None, environ: Any = None, **kw: Any) -> dict[str, Any]:
    return evaluate_policy(dict(action), ctx(**kw), stage=stage, params=params, environ=ON if environ is None else environ)


def step(result: dict[str, Any], number: int) -> dict[str, Any]:
    return result["checks"][number - 1]


def subs(check: dict[str, Any]) -> dict[str, str]:
    return {row["rule_id"]: row["result"] for row in check.get("sub_checks") or [{"rule_id": check["rule_id"], "result": check["result"]}]}


class TestFlagOff(unittest.TestCase):
    def test_evaluate_policy_flag_off_matches_d3_snapshot_byte_for_byte(self) -> None:
        cases = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
        self.assertTrue(cases)
        for case in cases:
            with self.subTest(action=case["action"]):
                self.assertEqual(dump(simulate_policy(case["action"], case["context"])), dump(case["result"]))
                self.assertEqual(dump(evaluate_policy(case["action"], case["context"])), dump(case["result"]))

    def test_flag_off_returns_simulate_without_live_keys(self) -> None:
        context = ctx(environ={})
        result = evaluate_policy(dict(INC), context, stage="pre_execute", environ={})
        self.assertEqual(dump(result), dump(simulate_policy(dict(INC), context)))
        self.assertNotIn("mode", result)

    def test_d3_d4_flags_alone_stay_as_d4(self) -> None:
        env = {KS_FLAG: "1", CB_FLAG: "1", WG_FLAG: "1"}
        context = ctx(environ=env)
        self.assertEqual(dump(evaluate_policy(dict(INC), context, environ=env)), dump(simulate_policy(dict(INC), context)))

    def test_record_is_a_no_op_with_flag_off(self) -> None:
        class Exploding:
            def execute(self, *_a: Any, **_k: Any) -> None:
                raise AssertionError("no SQL with the flag off")

        live = ev(INC)
        self.assertIsNone(record_live_evaluation(Exploding(), tenant_id=TENANT, result=live, environ={}))


class TestLearning(unittest.TestCase):
    def test_learning_unknown_or_missing_blocks_agent_optimisation(self) -> None:
        for status in ("LEARNING", "UNKNOWN", None, True):
            with self.subTest(status=status):
                result = ev(DEC, learning_status=status)
                self.assertEqual(result["decision_code"], "DENY(LEARNING)")
        context = ctx()
        del context["learning_status"]
        self.assertEqual(evaluate_policy(dict(DEC), context, environ=ON)["decision"], "DENY")
        self.assertEqual(step(ev(DEC, learning_status="SUCCESS"), 11)["result"], "PASS")

    def test_exceptions_still_evaluated_while_learning(self) -> None:
        for action in ({**DEC, "playbook_code": "PB-01"}, {**DEC, "playbook_code": "PB-07"},
                       {**DEC, "playbook_code": "AUD-27"}, {**DEC, "hard_cap_breach": True}):
            with self.subTest(action=action):
                self.assertEqual(step(ev(action, learning_status="LEARNING"), 11)["result"], "PASS")
        self.assertEqual(step(ev(DEC, learning_status="LEARNING", trigger_code="AUD-27"), 11)["result"], "PASS")

    def test_human_cr_is_labelled_not_blocked(self) -> None:
        check = step(ev(DEC, source="human", learning_status="LEARNING"), 11)
        self.assertEqual(check["result"], "WARN")

    def test_cooldown_six_days_blocks_seven_passes(self) -> None:
        self.assertEqual(ev(DEC, days_since_significant_edit=6)["decision_code"], "DENY(LEARNING_COOLDOWN)")
        self.assertEqual(ev(DEC, days_since_significant_edit=6.99)["decision"], "DENY")
        self.assertNotIn("LEARNING_COOLDOWN", subs(step(ev(DEC, days_since_significant_edit=7), 11)))

    def test_missing_cooldown_anchor_needs_a_person(self) -> None:
        check = step(ev(DEC, days_since_significant_edit=None), 11)
        self.assertTrue(check.get("require_approval"))
        self.assertFalse(step(ev(DEC, days_since_significant_edit=None, no_significant_edit=True), 11).get("require_approval"))


class TestVelocity(unittest.TestCase):
    def test_min_hours_uses_real_hours(self) -> None:
        self.assertEqual(ev(DEC, hours_since_edit=23.9)["decision_code"], "DENY(MIN_HOURS)")
        self.assertNotEqual(step(ev(DEC, hours_since_edit=24.0), 7)["result"], "FAIL")

    def test_rollback_and_protective_skip_min_hours(self) -> None:
        self.assertNotEqual(step(ev({**DEC, "rollback": True}, hours_since_edit=1), 7)["result"], "FAIL")
        self.assertNotEqual(step(ev(DEC, source="rollback", hours_since_edit=1), 7)["result"], "FAIL")
        self.assertNotEqual(step(ev({**DEC, "playbook_code": "PB-01"}, hours_since_edit=1), 7)["result"], "FAIL")
        self.assertNotEqual(step(ev({**DEC, "playbook_code": "PB-07"}, hours_since_edit=1), 7)["result"], "FAIL")

    def test_thirty_seconds_has_no_rollback_exemption(self) -> None:
        self.assertEqual(ev(DEC, seconds_since_edit=29)["decision_code"], "DENY(EDIT_GAP_30S)")
        self.assertEqual(ev({**DEC, "rollback": True}, seconds_since_edit=29)["decision_code"], "DENY(EDIT_GAP_30S)")
        self.assertNotEqual(step(ev(DEC, seconds_since_edit=30), 7)["result"], "FAIL")

    def test_eleventh_agent_cr_of_the_day_is_blocked(self) -> None:
        self.assertNotEqual(step(ev(DEC, cr_count_today=9), 7)["result"], "FAIL")
        self.assertEqual(ev(DEC, cr_count_today=10)["decision_code"], "DENY(CR_PER_DAY)")
        self.assertNotEqual(step(ev(DEC, source="human", cr_count_today=10), 7)["result"], "FAIL")
        self.assertTrue(step(ev(DEC, cr_count_today=None), 7).get("require_approval"))

    def test_daily_shift_thirty_percent_passes_above_blocks(self) -> None:
        action = {**DEC, "shift_pct": 10}
        self.assertNotEqual(step(ev(action, shift_pct_today=20), 7)["result"], "FAIL")
        self.assertEqual(ev(action, shift_pct_today=20.01)["decision_code"], "DENY(SHIFT_PCT)")


class TestScaleAndCumulation(unittest.TestCase):
    def test_scale_step_ten_percent_ok_above_needs_a_person(self) -> None:
        self.assertNotIn("SCALE_STEP", subs(step(ev(INC), 11)))
        for pct in (10.01, 10.1):
            with self.subTest(pct=pct):
                check = step(ev({**INC, "pct": pct}), 11)
                self.assertEqual(subs(check).get("SCALE_STEP"), "WARN")
                self.assertTrue(check.get("require_approval"))

    def test_increase_above_r2_is_r3(self) -> None:
        self.assertEqual(ev({**INC, "pct": 25})["risk_level"], "R3")
        self.assertEqual(ev({**INC, "pct": 15})["risk_level"], "R2")

    def test_two_steps_two_days_apart_are_not_auto(self) -> None:
        self.assertEqual(subs(step(ev(INC, days_since_last_scale_step=2), 11)).get("SCALE_STEP_GAP"), "WARN")
        self.assertNotIn("SCALE_STEP_GAP", subs(step(ev(INC, days_since_last_scale_step=3), 11)))

    def test_no_scale_on_crm_conflict(self) -> None:
        self.assertEqual(ev(INC, crm_conflict=True)["decision_code"], "DENY(SCALE_CRM_CONFLICT)")

    def test_cumulative_24h(self) -> None:
        ok = ev({**DEC, "pct": 4}, budget_changes_24h=[6])
        self.assertTrue(ok["auto_eligible"])
        self.assertEqual(step(ok, 13)["cumulative_24h_pct"], "10")
        over = ev({**DEC, "pct": 4.1}, budget_changes_24h=[6])
        self.assertFalse(over["auto_eligible"])
        self.assertEqual(over["decision"], "REQUIRE_APPROVAL")

    def test_missing_history_is_not_zero_for_agent(self) -> None:
        result = ev(DEC, budget_changes_24h=None)
        self.assertFalse(result["auto_eligible"])
        self.assertTrue(step(result, 13).get("require_approval"))
        self.assertFalse(step(ev(DEC, source="human", budget_changes_24h=None), 13).get("require_approval"))

    def test_l1_never_auto_and_no_self_raise(self) -> None:
        self.assertEqual(ev(DEC)["decision"], "REQUIRE_APPROVAL")
        self.assertEqual(ev(DEC, params=L2_PARAMS)["decision"], "REQUIRE_APPROVAL")
        self.assertEqual(ev(DEC, environ=L2)["decision"], "REQUIRE_APPROVAL")
        self.assertEqual(ev(DEC, params=L2_PARAMS, environ=L2)["decision"], "REQUIRE_APPROVAL")
        auto = ev(DEC, params=L2_PARAMS, environ=L2, **l2_grant("budget_decrease"))
        self.assertEqual(auto["decision_code"], "ALLOW_AUTO")
        self.assertEqual(auto["next_cr_state"], "SCHEDULED")

    def test_increase_stays_with_a_person_while_the_c6_guard_is_unconfigured(self) -> None:
        self.assertFalse(ev(INC, params=L2_PARAMS, environ=L2, **l2_grant("budget_increase"))["auto_eligible"])


class TestBatches(unittest.TestCase):
    def test_two_batches_used_blocks_non_urgent_auto(self) -> None:
        full = step(ev(DEC, batches_this_week=2), 11)
        self.assertEqual(subs(full).get("CHANGE_BATCH"), "WARN")
        self.assertTrue(full.get("require_approval"))
        self.assertTrue(full.get("defer_to_next_batch"))
        self.assertTrue(ev(DEC, batches_this_week=1)["auto_eligible"])
        self.assertTrue(ev(DEC, batches_this_week=2, batch_open=True)["auto_eligible"])
        self.assertTrue(ev(DEC, batches_this_week=2, urgent=True)["auto_eligible"])
        self.assertFalse(ev(DEC, batches_this_week=None)["auto_eligible"])


class TestFreshness(unittest.TestCase):
    def test_boundary_and_missing(self) -> None:
        self.assertEqual(step(ev(DEC, data_age_minutes=30), 4)["result"], "PASS")
        self.assertEqual(ev(DEC, data_age_minutes=31)["decision_code"], "DENY(E_STALE_DATA)")
        self.assertEqual(ev(DEC, data_age_minutes=30.01)["decision"], "DENY")
        self.assertEqual(ev(DEC, data_age_minutes=None)["decision_code"], "DENY(E_STALE_DATA)")

    def test_limits_per_action_kind(self) -> None:
        pause = {"code": "pause_ad", "object_id": "ad-1"}
        self.assertEqual(step(ev(pause, data_age_minutes=30), 4)["limit_minutes"], "30")
        self.assertEqual(step(ev(pause, data_age_minutes=31), 4)["result"], "FAIL")
        targeting = {"code": "targeting_change", "object_id": "as-1"}
        self.assertEqual(step(ev(targeting, data_age_minutes=1440, hours_since_edit=100), 4)["result"], "PASS")
        self.assertEqual(step(ev(targeting, data_age_minutes=1441, hours_since_edit=100), 4)["result"], "FAIL")

    def test_null_threshold_denies(self) -> None:
        params = {"data_freshness.max_age_minutes_by_action": {"protect": 30, "budget": None, "structure_creative": 1440}}
        result = ev(DEC, params=params)
        self.assertEqual(result["decision_code"], "DENY(E_STALE_DATA)")
        self.assertIn("null", step(result, 4)["explanation"])

    def test_human_cr_not_blocked_by_freshness(self) -> None:
        self.assertEqual(step(ev(DEC, source="human", data_age_minutes=None), 4)["result"], "PASS")


class TestNewCampaignAndWarmup(unittest.TestCase):
    ACT = {"code": "activate", "object_id": "cmp-1", "currency": "VND", "daily_budget": 1_000_000}
    THRESHOLD = {"new_campaign.daily_budget_r4_threshold": {"value": 1_000_000, "currency": "VND"}}

    def test_null_threshold_keeps_r3(self) -> None:
        result = ev(self.ACT, preflight=PF_PASS)
        self.assertEqual(result["risk_level"], "R3")
        self.assertIn("NEW_CAMPAIGN_R4", subs(step(result, 12)))
        self.assertEqual(step(result, 12).get("param_missing"), "new_campaign.daily_budget_r4_threshold")

    def test_threshold_boundary(self) -> None:
        self.assertEqual(ev(self.ACT, params=self.THRESHOLD, preflight=PF_PASS)["risk_level"], "R3")
        over = ev({**self.ACT, "daily_budget": 1_000_001}, params=self.THRESHOLD, preflight=PF_PASS)
        self.assertEqual(over["risk_level"], "R4")
        self.assertEqual(over["approval_count_required"], 2)
        total = ev({**self.ACT, "daily_budget": 600_000}, params=self.THRESHOLD, preflight=PF_PASS,
                   new_campaign_budget_today=500_000)
        self.assertEqual(total["risk_level"], "R4")

    def test_other_currency_is_not_converted(self) -> None:
        params = {"new_campaign.daily_budget_r4_threshold": {"value": 50, "currency": "USD"}}
        self.assertEqual(ev(self.ACT, params=params, preflight=PF_PASS)["risk_level"], "R4")

    def test_warmup_nulls_do_not_raise(self) -> None:
        check = step(ev(INC), 12)
        self.assertIn("WARMUP", subs(check))
        self.assertIn("Chưa kiểm warm-up", check["explanation"])

    def test_no_spend_history_needs_a_person(self) -> None:
        check = step(ev(INC, has_spend_history=False), 12)
        self.assertTrue(check.get("require_approval"))
        self.assertIn("WARMUP_CAP", subs(check))
        params = {"warmup.account_age_days": 30}
        self.assertTrue(step(ev(INC, params=params, account_age_days=10), 12).get("require_approval"))
        self.assertEqual(subs(step(ev(INC, params=params, account_age_days=30), 12)).get("WARMUP"), "PASS")

    def test_warmup_schedule_cap(self) -> None:
        params = {"warmup.account_age_days": 30,
                  "warmup.daily_cap_schedule": [{"until_day": 7, "value": 500_000, "currency": "VND"}]}
        self.assertEqual(ev(INC, params=params, account_age_days=3, planned_daily_spend=600_000)["decision_code"],
                         "DENY(WARMUP_CAP)")
        self.assertNotEqual(ev(INC, params=params, account_age_days=3, planned_daily_spend=500_000)["decision"], "DENY")


class TestResubmit(unittest.TestCase):
    AD = {"code": "ad_copy_apply", "object_id": "ad-1", "resubmit": True}

    def test_limits(self) -> None:
        second = ev(self.AD, preflight=PF_PASS, resubmit_count=1, hours_since_last_resubmit=24)
        self.assertEqual(subs(step(second, 12)).get("PB05_RESUBMIT"), "PASS")
        third = ev(self.AD, preflight=PF_PASS, resubmit_count=2, hours_since_last_resubmit=48)
        self.assertEqual(third["decision_code"], "DENY(PB05_RESUBMIT)")
        self.assertIn("E_RESUBMIT_LIMIT", third["reason_codes"])
        self.assertTrue(third["handoff_suggested"])
        early = step(ev(self.AD, preflight=PF_PASS, resubmit_count=1, hours_since_last_resubmit=23.9), 12)
        self.assertEqual(subs(early).get("PB05_RESUBMIT"), "WARN")
        self.assertTrue(early.get("require_approval"))
        self.assertEqual(ev(self.AD, preflight=PF_PASS, resubmit_count=None)["decision"], "DENY")

    def test_resubmit_needs_preflight(self) -> None:
        check = step(ev(self.AD, resubmit_count=0), 12)
        self.assertEqual(subs(check).get("PREFLIGHT"), "WARN")
        self.assertTrue(check.get("require_approval"))


class TestBlackout(unittest.TestCase):
    def test_window_boundary(self) -> None:
        self.assertTrue(ev(DEC, local_time="05:59")["on_hold"])
        self.assertFalse(ev(DEC, local_time="06:00")["on_hold"])
        self.assertTrue(ev(DEC, local_time="00:00")["on_hold"])

    def test_same_utc_instant_two_timezones(self) -> None:
        now = "2026-12-19T22:30:00+00:00"
        hcm = ev(DEC, local_time=None, now=now, account_timezone="Asia/Ho_Chi_Minh")
        la = ev(DEC, local_time=None, now=now, account_timezone="America/Los_Angeles")
        self.assertTrue(hcm["on_hold"])
        self.assertFalse(la["on_hold"])
        self.assertEqual(account_local_time({"account_timezone": "Asia/Ho_Chi_Minh"}, now), ("05:30", "Asia/Ho_Chi_Minh"))

    def test_exemptions_and_unknown_time(self) -> None:
        self.assertFalse(ev({**DEC, "rollback": True}, local_time="03:00")["on_hold"])
        self.assertFalse(ev({**DEC, "playbook_code": "PB-01"}, local_time="03:00")["on_hold"])
        self.assertFalse(ev({**DEC, "playbook_code": "PB-07"}, local_time="03:00")["on_hold"])
        unknown = ev(DEC, local_time=None)
        self.assertTrue(unknown["on_hold"])
        self.assertIn("E_BLACKOUT_TIME_UNKNOWN", unknown["reason_codes"])
        self.assertTrue(ev(DEC, local_time=None, account_timezone="Not/AZone", now="2026-12-19T10:00:00Z")["on_hold"])

    def test_blackout_is_hold_not_deny(self) -> None:
        result = ev(DEC, local_time="03:00", params=L2_PARAMS, environ=L2, **l2_grant("budget_decrease"))
        self.assertEqual(result["decision_code"], "ALLOW_AUTO;ON_HOLD")
        self.assertEqual(result["cr_path"], ["SCHEDULED", "ON_HOLD"])


class TestPauseAndPreflight(unittest.TestCase):
    def test_pause_needs_a_person_at_l2(self) -> None:
        for code in ("pause_ad", "pause_adset", "pause_campaign_protective"):
            with self.subTest(code=code):
                result = ev({"code": code, "object_id": "x"}, params=L2_PARAMS, environ=L2, **l2_grant(code))
                self.assertEqual(result["decision"], "REQUIRE_APPROVAL")

    def test_gate(self) -> None:
        block = preflight_gate({"ran": True, "verdict": "BLOCK", "checks": [{"rule_id": "FR-10.13", "verdict": "BLOCK", "reason": "r"}],
                                "ruleset_version": "gd2-c9"})
        self.assertEqual(block["result"], "FAIL")
        self.assertNotIn("reason", block["preflight"]["checks"][0])
        warn = preflight_gate({"ran": True, "verdict": "WARN", "checks": [], "ruleset_version": "gd2-c9"})
        self.assertEqual((warn["result"], warn["require_approval"], warn["preflight"]["ruleset_version"]), ("WARN", True, "gd2-c9"))
        self.assertEqual(preflight_gate(PF_PASS)["result"], "PASS")
        self.assertTrue(preflight_gate({"ran": False}, required=True)["require_approval"])
        self.assertEqual(preflight_gate(None, required=False)["result"], "PASS")
        self.assertEqual(preflight_gate({"ran": True, "verdict": "??"})["result"], "FAIL")

    def test_gate_in_pipeline(self) -> None:
        ad = {"code": "ad_copy_apply", "object_id": "ad-1"}
        self.assertEqual(ev(ad, preflight={"ran": True, "verdict": "BLOCK", "checks": []})["decision_code"], "DENY(PREFLIGHT)")
        warn = ev(ad, preflight={"ran": True, "verdict": "WARN", "checks": [], "ruleset_version": "gd2-c9"})
        self.assertEqual(warn["decision"], "REQUIRE_APPROVAL")
        self.assertIn("E_PREFLIGHT_WARN", warn["reason_codes"])
        self.assertEqual(step(warn, 12)["preflight"]["ruleset_version"], "gd2-c9")
        self.assertNotEqual(ev(ad, preflight=PF_PASS)["decision"], "DENY")


class TestStages(unittest.TestCase):
    K0 = {POLICY_LIVE_FLAG: "1", "PTT_META_AGENT_KILL_K0": "1"}

    def test_kill_switch_per_stage(self) -> None:
        agent = ev(DEC, environ=self.K0)
        self.assertEqual(agent["decision_code"], "DENY(KILL_SWITCH)")
        self.assertEqual(agent["next_cr_state"], "REJECTED_BY_POLICY")
        human = ev(DEC, environ=self.K0, source="human")
        self.assertTrue(human["on_hold"])
        self.assertNotEqual(human["decision"], "DENY")
        for stage in ("approve", "pre_execute"):
            with self.subTest(stage=stage):
                result = ev(DEC, environ=self.K0, stage=stage)
                self.assertNotEqual(result["decision"], "DENY")
                self.assertEqual(step(result, 1)["converted_from"], "FAIL")
                self.assertEqual(result["next_cr_state"], "ON_HOLD")

    def test_other_failures_per_stage(self) -> None:
        approve = ev(DEC, stage="approve", data_age_minutes=99)
        self.assertTrue(approve["approval_blocked"])
        self.assertIsNone(approve["next_cr_state"])
        pre = ev(DEC, stage="pre_execute", data_age_minutes=99)
        self.assertEqual((pre["decision"], pre["next_cr_state"]), ("DENY", "ON_HOLD"))
        self.assertEqual(ev(DEC, stage="pre_execute")["next_cr_state"], "EXECUTING")
        self.assertEqual(ev(DEC, stage="approve")["next_cr_state"], "SCHEDULED")

    def test_edit_gap_waits_at_pre_execute(self) -> None:
        self.assertEqual(ev(DEC, seconds_since_edit=5)["decision"], "DENY")
        pre = ev(DEC, stage="pre_execute", seconds_since_edit=5)
        self.assertEqual((pre["decision"], pre["on_hold"]), ("REQUIRE_APPROVAL", True))

    def test_unknown_stage_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            ev(DEC, stage="later")


class TestParamsInPipeline(unittest.TestCase):
    def test_store_levels_and_sources(self) -> None:
        store = InMemoryPolicyDocumentStore()
        store.add(TENANT, PolicyDocument("p1", "tenant", None, 1, {"velocity.min_hours_between_edits": {"budget": 48, "status": 0, "targeting": 72}}))
        store.add(TENANT, PolicyDocument("p2", "account", "act_1", 3, {"risk": {"budget": {"auto_max_decrease_pct": 15}}}))
        store.add(OTHER, PolicyDocument("p3", "tenant", None, 9, {"velocity.min_hours_between_edits": {"budget": 1}}))
        result = ev(DEC, hours_since_edit=30, tenant_id=TENANT, ad_account_id="act_1", policy_store=store)
        self.assertEqual(result["decision_code"], "DENY(MIN_HOURS)")
        self.assertEqual(result["param_sources"]["velocity.min_hours_between_edits"]["scope"], "tenant")
        self.assertEqual(result["param_sources"]["risk.budget.auto_max_decrease_pct"]["policy_id"], "p2")
        self.assertEqual(result["cap_violations"][0]["clamped_to"], 10)
        self.assertEqual(result["policy_version"], 3)
        self.assertFalse(ev({**DEC, "pct": 11}, hours_since_edit=50, tenant_id=TENANT, ad_account_id="act_1",
                            policy_store=store)["auto_eligible"])

    def test_null_thresholds_never_raise(self) -> None:
        params = {key: None for key in (
            "velocity.min_hours_between_edits", "velocity.meta_min_seconds_between_edits",
            "velocity.max_agent_crs_per_day_per_ad_account", "velocity.max_budget_shift_pct_per_day",
            "blackout.windows_ad_account_tz", "learning.cooldown_days_after_significant_edit",
            "learning.budget_change_significant_pct", "change_batching.max_batches_per_week",
            "scaling.max_step_pct", "scaling.min_days_between_steps", "ad_rejection.max_resubmits_per_ad",
            "ad_rejection.min_hours_between_resubmits", "risk.budget.auto_max_increase_pct",
            "risk.budget.auto_max_decrease_pct", "risk.budget.r2_max_increase_pct", "risk.budget.r2_max_decrease_pct",
            "risk.max_objects_per_request", "autonomy.max_level")}
        for action in (INC, DEC, {"code": "ad_copy_apply", "object_id": "ad", "resubmit": True},
                       {"code": "activate", "object_id": "c", "currency": "VND"}, {**DEC, "shift_pct": 5}):
            with self.subTest(action=action["code"]):
                result = ev(action, params=params)
                self.assertIn(result["decision"], {"DENY", "REQUIRE_APPROVAL"})
                self.assertFalse(result["auto_eligible"] and result["decision"] == "ALLOW_AUTO")


class TestRecord(unittest.TestCase):
    class Cursor:
        def __init__(self) -> None:
            self.calls: list[tuple[str, dict[str, Any]]] = []

        def execute(self, sql: str, params: dict[str, Any] | None = None) -> None:
            self.calls.append((sql, dict(params or {})))

        def fetchone(self) -> tuple[str]:
            return (self.calls[-1][1].get("id", ""),)

    def test_writes_with_strict_rls_and_decision_code(self) -> None:
        cur = self.Cursor()
        result = ev(DEC, local_time="03:00")
        new_id = record_live_evaluation(cur, tenant_id=TENANT, cr_id=None, result=result, environ=ON)
        self.assertIsNotNone(new_id)
        self.assertIn("app.meta_tenant_rls", cur.calls[0][0])
        row = cur.calls[1][1]
        self.assertEqual(row["decision"], "REQUIRE_APPROVAL(R2);ON_HOLD")
        self.assertEqual(row["stage"], "create")
        checks = json.loads(row["checks"])
        self.assertEqual(checks[-1]["rule_id"], "POLICY_AUDIT")
        self.assertIn("velocity.min_hours_between_edits", checks[-1]["param_sources"])

    def test_simulate_and_non_live_results_are_not_written(self) -> None:
        cur = self.Cursor()
        self.assertIsNone(record_live_evaluation(cur, tenant_id=TENANT, result=ev(DEC, stage="simulate"), environ=ON))
        self.assertIsNone(record_live_evaluation(cur, tenant_id=TENANT, result=simulate_policy(dict(DEC), ctx()), environ=ON))
        self.assertEqual(cur.calls, [])
        with self.assertRaises(ValueError):
            evaluation_row(tenant_id=TENANT, cr_id=None, recommendation_id=None, result=ev(DEC, stage="simulate"))


class TestRunPolicyCheck(unittest.TestCase):
    BOTH = {CR_FLAG: "1", POLICY_LIVE_FLAG: "1"}
    AUTO = {CR_FLAG: "1", POLICY_LIVE_FLAG: "1", L2_FLAG: "1"}

    def setUp(self) -> None:
        self.repo = InMemoryChangeRequestRepository()

    def create(self, key: str = "k1", object_id: str = "as-1") -> str:
        res = create_change_request(
            self.repo, tenant_id=TENANT, client_id=CLIENT, submitted_by="agent", source="agent", idempotency_key=key,
            items=[ChangeItem("adset", object_id, 100, 95)], action="decrease_budget", environ={CR_FLAG: "1"},
        )
        return res.change_request.id

    def run_check(self, cr_id: str, environ: dict[str, str] | None = None, params: Any = None, autonomy: Any = None,
                  **kw: Any):
        return run_policy_check(self.repo, tenant_id=TENANT, cr_id=cr_id, action=dict(DEC), context=ctx(**kw),
                                environ=self.BOTH if environ is None else environ, params=params, autonomy=autonomy)

    def row(self, cr_id: str) -> dict[str, Any]:
        return self.repo.store.rows[(TENANT, cr_id)]

    def test_deny_rejects_and_releases_locks(self) -> None:
        cr = self.create()
        out = self.run_check(cr, data_age_minutes=99)
        self.assertEqual(out.states, ("POLICY_CHECK", "REJECTED_BY_POLICY"))
        self.assertEqual(self.row(cr)["status"], "REJECTED_BY_POLICY")
        self.assertEqual(self.row(cr)["policy_evaluation_id"], out.evaluation_id)
        self.assertEqual(self.repo.store.locks, {})
        self.assertEqual(self.repo.store.evaluations[0]["decision"], "DENY(E_STALE_DATA)")

    def test_require_approval_keeps_lock(self) -> None:
        cr = self.create()
        out = self.run_check(cr)
        self.assertEqual(out.states, ("POLICY_CHECK", "PENDING_APPROVAL"))
        self.assertEqual(self.row(cr)["risk_level"], "R2")
        self.assertEqual(len(self.repo.store.locks), 1)

    def test_auto_schedules_and_blackout_holds(self) -> None:
        cr = self.create()
        self.assertEqual(self.run_check(cr, environ=self.AUTO, params=L2_PARAMS, autonomy=GrantHook()).states,
                         ("POLICY_CHECK", "SCHEDULED"))
        cr2 = self.create("k2", "as-2")
        held = self.run_check(cr2, environ=self.AUTO, params=L2_PARAMS, local_time="03:00", autonomy=GrantHook())
        self.assertEqual(held.states, ("POLICY_CHECK", "SCHEDULED", "ON_HOLD"))
        self.assertEqual(self.row(cr2)["status"], "ON_HOLD")
        cr3 = self.create("k3", "as-3")
        forged = self.run_check(cr3, environ=self.AUTO, params=L2_PARAMS, **l2_grant("budget_decrease"))
        self.assertEqual(forged.states, ("POLICY_CHECK", "PENDING_APPROVAL"))

    def test_replay_is_idempotent(self) -> None:
        cr = self.create()
        first = self.run_check(cr)
        again = self.run_check(cr, data_age_minutes=99)
        self.assertTrue(again.replayed)
        self.assertEqual(again.evaluation_id, first.evaluation_id)
        self.assertEqual(len(self.repo.store.evaluations), 1)
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_either_flag_off_leaves_draft(self) -> None:
        cr = self.create()
        for env in ({CR_FLAG: "1"}, {POLICY_LIVE_FLAG: "1"}, {}):
            with self.subTest(env=env), self.assertRaises(PolicyLiveDisabled):
                self.run_check(cr, environ=env)
        self.assertEqual(self.row(cr)["status"], "DRAFT")
        self.assertEqual(self.repo.store.evaluations, [])

    def test_only_create_stage_and_only_from_draft(self) -> None:
        cr = self.create()
        with self.assertRaises(ChangeRequestError) as caught:
            run_policy_check(self.repo, tenant_id=TENANT, cr_id=cr, action=dict(DEC), context=ctx(), stage="approve",
                             environ=self.BOTH)
        self.assertEqual(caught.exception.code, "policy_stage_unsupported")
        transition_change_request(self.repo, tenant_id=TENANT, cr_id=cr, from_state="DRAFT", to_state="POLICY_CHECK",
                                  idempotency_key="manual", environ={CR_FLAG: "1"})
        with self.assertRaises(ChangeRequestError):
            self.run_check(cr)
        self.assertEqual(self.repo.store.evaluations, [])

    def test_policies_come_from_the_unit(self) -> None:
        self.repo.store.policies.append((TENANT, PolicyDocument("p1", "tenant", None, 4, {"data_freshness.max_age_minutes_by_action": {"protect": 30, "budget": 5, "structure_creative": 1440}})))
        cr = self.create()
        out = self.run_check(cr, data_age_minutes=10)
        self.assertEqual(out.states[-1], "REJECTED_BY_POLICY")
        self.assertEqual(self.row(cr)["policy_version"], 4)


if __name__ == "__main__":
    unittest.main()
