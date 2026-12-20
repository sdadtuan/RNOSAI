"""GĐ3 D10 part B: L1 -> L2 gate, L2 auto-apply, delay / undo, downgrade, FR-7.12 (in memory, MetaWriteMock,
FakeClock; no DB, no network, no model). Postgres side: test_meta_agent_gd3_d10_db.py."""
from __future__ import annotations

import json
import unittest
import uuid
from datetime import timedelta
from pathlib import Path
from typing import Any

from meta_agent_gd3_d7_support import ACT, CLIENT, DAY, TENANT, fresh
from test_meta_agent_gd3_d8_rollback import RollbackBase

from ptt_meta.autonomy_grant import GRANT_CTX_KEY, AutonomyGrant
from ptt_meta.autonomy_promotion import (
    KIND_DEMOTED,
    L2_FLAG,
    confirm_promotion,
    demote,
    ledger_records,
    record_fact,
    request_promotion,
)
from ptt_meta.change_requests import ChangeItem, create_change_request, transition_change_request
from ptt_meta.circuit_breakers import FLAG as CB_FLAG
from ptt_meta.circuit_breakers import InMemoryCircuitBreakerStore, manual_reset, open_breaker
from ptt_meta.cr_rollback import AUTO_ACTOR, auto_rollback
from ptt_meta.cr_server_inputs import run_policy_check_server
from ptt_meta.executor import cancel_scheduled_change_request
from ptt_meta.kill_switches import FLAG as KS_FLAG
from ptt_meta.kill_switches import InMemoryKillSwitchStore
from ptt_meta.l2_gate import FACT_KILL_ROLLBACK_TEST, evaluate_l2_gate
from ptt_meta.meta_policy import evaluate_policy, simulate_policy
from ptt_meta.policy_params import PolicyDocument

SNAPSHOT = Path(__file__).parent / "fixtures" / "gd3_d4_policy_snapshot_d3.json"
DEC = "budget_decrease"
# Test values for the thresholds the catalogue leaves null (a tenant policy sets them; the code invents none).
THRESHOLDS = {
    "autonomy": {"max_level": "L2"},
    "trust_score": {"min_acceptance_rate": 0.6, "min_improvement_72h_rate": 0.5, "worsen_tolerance_pct": 10},
    "backtest": {"min_agreement_rate": 0.8, "max_false_positive_rate": 0.1},
}


def good_facts() -> dict[str, Any]:
    return {
        "trust": {"score_date": DAY.date(), "acceptance_rate": 0.7, "improve_72h_rate": 0.6, "rollback_rate": 0.05,
                  "n_decisions": 40, "shadow_agreement_rate": 0.85, "eligible": True, "reason": "ok"},
        "backtest": {"passed": True, "l2_ready": True, "run_at": DAY - timedelta(days=1)},
        "policy_violations": 0,
        "token_scopes": ["ads_read", "ads_management"],
    }


class L2Base(RollbackBase):
    def setUp(self) -> None:
        super().setUp()
        self.env.update({L2_FLAG: "1", KS_FLAG: "1", CB_FLAG: "1"})
        self.ks = InMemoryKillSwitchStore(clock=self.clock)
        self.ks.tenants.add(TENANT)
        self.cb = InMemoryCircuitBreakerStore(clock=self.clock)
        self.gate = self.new_gate(kill_switch_store=self.ks, breaker_store=self.cb)
        self.store.role_assignments.append((TENANT, "a2", "admin_tenant"))
        self.policy(THRESHOLDS)
        self.store.autonomy_settings = [{"tenant_id": TENANT, "client_id": CLIENT, "ad_account_id": ACT, "level": "L1",
                                         "created_at": DAY - timedelta(days=40)}]
        self.store.autonomy_facts = {(TENANT, CLIENT, ACT, DEC): good_facts()}

    def policy(self, document: dict[str, Any]) -> None:
        self.store.policies[:] = [(t, d) for t, d in self.store.policies if not (d.active and d.scope == "tenant")]
        self.store.policies.append((TENANT, PolicyDocument(id=str(uuid.uuid4()), scope="tenant", scope_id=None,
                                                           version=len(self.store.policies) + 1, document=document)))

    def facts(self, action_type: str = DEC) -> dict[str, Any]:
        return self.store.autonomy_facts.setdefault((TENANT, CLIENT, ACT, action_type), good_facts())

    def record_test(self, passed: bool = True) -> Any:
        return record_fact(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT,
                           name=FACT_KILL_ROLLBACK_TEST, passed=passed, actor_id="a1", environ=self.env,
                           now=self.clock())

    def promote(self, action_type: str = DEC) -> dict[str, Any]:
        self.facts(action_type)["trust"]["score_date"] = self.clock().date()
        self.record_test()
        asked = request_promotion(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT,
                                  action_type=action_type, actor_id="a1", environ=self.env, now=self.clock())
        self.assertTrue(asked["ok"], asked)
        done = confirm_promotion(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT,
                                 pending_id=asked["pending_id"], actor_id="p1", environ=self.env, now=self.clock())
        self.assertTrue(done["ok"], done)
        return done

    def gate_result(self, action_type: str = DEC) -> Any:
        return evaluate_l2_gate(self.repo, TENANT, CLIENT, ACT, action_type, now=self.clock(), environ=self.env)

    def stores(self) -> dict[str, Any]:
        return {"kill_switch_store": self.ks, "breaker_store": self.cb, "write_gate": self.gate}

    def agent_cr(self, old: Any = 100, new: Any = 95, *, oid: str = "as-1", action: str = "decrease_budget",
                 facts: dict[str, Any] | None = None, diff: dict[str, Any] | None = None, source: str = "agent") -> str:
        self.mock.seed(oid, ACT, daily_budget=old)
        res = create_change_request(
            self.repo, tenant_id=TENANT, client_id=CLIENT, submitted_by="agent:loop", source=source,
            idempotency_key=f"{oid}:{uuid.uuid4().hex[:8]}", items=[ChangeItem("adset", oid, old, new)], action=action,
            account_timezone="Asia/Ho_Chi_Minh", ad_account_id=ACT, currency="VND", diff=diff,
            environ={"PTT_META_AGENT_CR_CORE_ENABLED": "1"})
        cr = res.change_request.id
        run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=facts or fresh(),
                                stores=self.stores(), environ=self.env, now=self.clock())
        return cr

    def evaluation(self, cr: str) -> dict[str, Any]:
        rows = [e for e in self.store.evaluations if e["cr_id"] == cr]
        checks = json.loads(rows[-1]["checks"])
        return {"decision": rows[-1]["decision"], **[c for c in checks if c.get("rule_id") == "POLICY_AUDIT"][0]}


class TestFlagsOff(L2Base):
    def test_flag_off_is_d9(self) -> None:
        self.promote()
        env = {k: v for k, v in self.env.items() if k != L2_FLAG}
        self.assertEqual(request_promotion(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT,
                                           action_type=DEC, actor_id="a1", environ=env),
                         {"ok": False, "error": "gd2_level_closed"})
        self.assertEqual(confirm_promotion(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT,
                                           pending_id="x", actor_id="p1", environ=env)["error"], "gd2_level_closed")
        self.assertEqual(record_fact(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, name="x",
                                     passed=True, actor_id="a1", environ=env)["error"], "gd2_level_closed")
        self.env = env
        cr = self.agent_cr()
        row = self.row(cr)
        self.assertEqual(row["status"], "PENDING_APPROVAL")
        for key in ("execute_after", "undo_until", "autonomy_level"):
            self.assertIsNone(row.get(key))
        self.assertNotIn("autonomy", row.get("meta_response") or {})
        self.assertEqual(self.evaluation(cr)["applied_level"], "L1")

    def test_snapshot_byte_identical_with_d5_flag_off(self) -> None:
        cases = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
        for case in cases:
            dump = lambda v: json.dumps(v, ensure_ascii=False, sort_keys=True)  # noqa: E731
            with self.subTest(action=case["action"]):
                self.assertEqual(dump(simulate_policy(case["action"], case["context"])), dump(case["result"]))
                self.assertEqual(dump(evaluate_policy(case["action"], case["context"], environ={L2_FLAG: "1"})),
                                 dump(case["result"]))

    def test_policy_l2_without_a_passed_gate_never_auto(self) -> None:
        cr = self.agent_cr()
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.assertEqual(self.evaluation(cr)["applied_level"], "L1")


class TestGateConditions(L2Base):
    def failing(self) -> set[str]:
        return {c.name for c in self.gate_result().failed} - {"two_person_approval"}

    def test_all_pass_but_two_people(self) -> None:
        self.record_test()
        result = self.gate_result()
        self.assertFalse(result.passed)
        self.assertEqual({c.name for c in result.failed}, {"two_person_approval"})

    def test_each_condition_alone(self) -> None:
        cases = {
            "l2_flag": lambda: self.env.pop(L2_FLAG),
            "write_readiness": lambda: self.store.role_assignments.__setitem__(
                slice(None), [r for r in self.store.role_assignments if r[2] != "approver"]),
            "l1_four_weeks": lambda: self.store.autonomy_settings[0].__setitem__("created_at", DAY - timedelta(days=27)),
            "decided_proposals": lambda: self.facts()["trust"].__setitem__("n_decisions", 29),
            "acceptance_rate": lambda: (self.facts()["trust"].__setitem__("acceptance_rate", 0.59), self.policy(
                {**THRESHOLDS, "trust_score": {**THRESHOLDS["trust_score"], "min_acceptance_rate": 0.5}})),
            "shadow_agreement": lambda: self.facts()["trust"].__setitem__("shadow_agreement_rate", 0.79),
            "trust_score": lambda: self.facts()["trust"].__setitem__("improve_72h_rate", 0.4),
            "backtest": lambda: self.facts()["backtest"].__setitem__("l2_ready", False),
            "policy_violations": lambda: self.facts().__setitem__("policy_violations", 1),
            "kill_switch_rollback_test": lambda: None,
            "token_scope": lambda: self.facts().__setitem__("token_scopes", ["ads_read"]),
        }
        for name, breaker in cases.items():
            with self.subTest(condition=name):
                self.setUp()
                if name != "kill_switch_rollback_test":
                    self.record_test()
                breaker()
                self.assertEqual(self.failing(), {name})
                reason = [c for c in self.gate_result().failed if c.name == name][0].reason
                self.assertTrue(reason)

    def test_no_data_and_unknown_token_fail(self) -> None:
        self.record_test()
        self.store.autonomy_facts = {}
        self.assertEqual(self.failing(), {"decided_proposals", "acceptance_rate", "shadow_agreement", "trust_score",
                                          "backtest", "policy_violations", "token_scope"})
        self.store.autonomy_facts = {(TENANT, CLIENT, ACT, DEC): {**good_facts(), "token_scopes": []}}
        token = [c for c in self.gate_result().failed if c.name == "token_scope"][0]
        self.assertEqual(token.reason, "token_unknown")

    def test_null_threshold_fails(self) -> None:
        self.record_test()
        self.policy({"autonomy": {"max_level": "L2"}, "backtest": THRESHOLDS["backtest"]})
        trust = [c for c in self.gate_result().failed if c.name == "trust_score"][0]
        self.assertTrue(trust.reason.startswith("threshold_unset:"))
        self.policy({"autonomy": {"max_level": "L2"}, "trust_score": THRESHOLDS["trust_score"]})
        self.assertIn("backtest", self.failing())

    def test_stale_trust_score_is_no_data(self) -> None:
        self.record_test()
        self.facts()["trust"]["score_date"] = (DAY - timedelta(days=3)).date()
        self.assertIn("decided_proposals", self.failing())

    def test_recorded_failed_test_does_not_count(self) -> None:
        self.record_test(passed=False)
        self.assertEqual(self.failing(), {"kill_switch_rollback_test"})


class TestRequestConfirm(L2Base):
    def ask(self, actor: str = "a1") -> dict[str, Any]:
        self.record_test()
        return request_promotion(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, action_type=DEC,
                                 actor_id=actor, environ=self.env, now=self.clock())

    def confirm(self, pending: str, actor: str) -> dict[str, Any]:
        return confirm_promotion(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, pending_id=pending,
                                 actor_id=actor, environ=self.env, now=self.clock())

    def test_self_confirm_and_same_role_refused(self) -> None:
        asked = self.ask()
        self.assertEqual(self.confirm(asked["pending_id"], "a1")["error"], "self_confirm_forbidden")
        same = self.confirm(asked["pending_id"], "a2")
        self.assertEqual(same["error"], "l2_gate_failed")
        self.assertIn("two_person_approval:admin_and_approver_required", same["reasons"])
        self.assertTrue(self.confirm(asked["pending_id"], "p1")["ok"])
        self.assertEqual(self.confirm(asked["pending_id"], "p1")["error"], "pending_missing")

    def test_request_needs_admin_or_approver_and_the_gate(self) -> None:
        self.assertEqual(self.ask("m1")["error"], "admin_or_approver_required")
        self.facts()["policy_violations"] = 2
        refused = self.ask()
        self.assertEqual(refused["error"], "l2_gate_failed")

    def test_gate_rechecked_at_confirm(self) -> None:
        asked = self.ask()
        self.facts()["trust"]["acceptance_rate"] = 0.5
        out = self.confirm(asked["pending_id"], "p1")
        self.assertEqual(out["error"], "l2_gate_failed")
        self.assertIn("acceptance_rate:acceptance_below", out["reasons"])

    def test_pending_expires_after_r4_sla(self) -> None:
        asked = self.ask()
        self.clock.advance(hours=25)
        self.facts()["trust"]["score_date"] = self.clock().date()
        self.assertEqual(self.confirm(asked["pending_id"], "p1")["error"], "pending_expired")

    def test_ledger_is_append_only_inactive_policies(self) -> None:
        before = len(self.store.policies)
        self.promote()
        docs = self.store.policies[before:]
        self.assertTrue(docs)
        self.assertTrue(all(not d.active and d.scope == "account" and d.scope_id == ACT for _, d in docs))
        with self.repo.unit(TENANT) as unit:
            self.assertEqual(len(unit.active_policies()), 1)
            kinds = [r["kind"] for r in ledger_records(unit, CLIENT, ACT)]
        self.assertEqual(kinds, ["fact", "pending", "promoted"])


class TestAutoApply(L2Base):
    def test_ac6_ten_percent_auto_and_above_needs_a_person(self) -> None:
        self.promote()
        cr = self.agent_cr(100, 90)
        row = self.row(cr)
        self.assertEqual((row["status"], row["autonomy_level"]), ("SCHEDULED", "L2"))
        self.assertEqual(row["execute_after"], DAY + timedelta(minutes=15))
        info = row["meta_response"]["autonomy"]
        self.assertEqual((info["auto_applied"], info["delay_minutes"], info["undo_window_hours"]), (True, 15, 24))
        over = self.agent_cr(10000, 8999, oid="as-2")
        self.assertEqual(self.row(over)["status"], "PENDING_APPROVAL")

    def test_cumulative_24h_and_never_auto_actions(self) -> None:
        self.promote()
        self.promote("pause_adset")
        self.promote("activate")
        self.promote("budget_increase")
        cumulative = self.agent_cr(100, 95, facts=fresh(budget_changes_24h=[6]))
        self.assertEqual(self.row(cumulative)["status"], "PENDING_APPROVAL")
        missing = self.agent_cr(100, 95, oid="as-2", facts=fresh(budget_changes_24h=None))
        self.assertEqual(self.row(missing)["status"], "PENDING_APPROVAL")
        r3 = self.agent_cr(100, 40, oid="as-3")
        self.assertEqual(self.row(r3)["status"], "PENDING_APPROVAL")
        self.assertIn(self.row(r3)["risk_level"], ("R3", "R4"))
        pause = self.agent_cr("ACTIVE", "PAUSED", oid="as-4", action="pause_adset")
        self.assertEqual(self.row(pause)["status"], "PENDING_APPROVAL")
        activate = self.agent_cr("PAUSED", "ACTIVE", oid="as-5", action="resume")
        self.assertEqual(self.row(activate)["status"], "PENDING_APPROVAL")
        increase = self.agent_cr(100, 105, oid="as-6", action="increase_budget")
        self.assertEqual(self.row(increase)["status"], "PENDING_APPROVAL")
        tenth = self.agent_cr(100, 95, oid="as-7", facts=fresh(cr_count_today=10))
        self.assertEqual(self.row(tenth)["status"], "REJECTED_BY_POLICY")

    def test_caller_level_and_grant_cannot_raise(self) -> None:
        forged = AutonomyGrant(TENANT, CLIENT, ACT, DEC, "L2")
        cr = self.agent_cr(facts=fresh(autonomy_level="L2", **{GRANT_CTX_KEY: forged}))
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.promote()
        low = self.agent_cr(oid="as-2", facts=fresh(autonomy_level="L1"))
        self.assertEqual(self.row(low)["status"], "PENDING_APPROVAL")

    def test_grant_is_per_action_type_and_account(self) -> None:
        self.promote("budget_reallocate")
        cr = self.agent_cr()
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_breakers_and_kill_switches_must_be_enforced(self) -> None:
        self.promote()
        self.env.pop(CB_FLAG)
        cr = self.agent_cr()
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_delay_then_execute_then_undo_window(self) -> None:
        self.promote()
        cr = self.agent_cr(100, 95)
        self.assertEqual(self.run_cr(cr).outcome, "not_due")
        self.clock.advance(minutes=15)
        out = self.run_cr(cr)
        self.assertEqual(out.status, "SUCCESS")
        row = self.row(cr)
        self.assertEqual(row["undo_until"], row["executed_at"] + timedelta(hours=24))
        self.assertEqual(row["meta_response"]["autonomy"]["undo_until"], row["undo_until"].isoformat())
        with self.repo.unit(TENANT) as unit:
            from ptt_meta.cr_approvals import _ops

            self.assertEqual(_ops(unit).approvals(cr), [])

    def test_pb01_pb07_have_no_delay(self) -> None:
        self.promote()
        for n, code in enumerate(("PB-07", "PB-01")):
            with self.subTest(playbook=code):
                cr = self.agent_cr(oid=f"pb-{n}", source="playbook", diff={"playbook_code": code})
                row = self.row(cr)
                self.assertEqual((row["status"], row["execute_after"]), ("SCHEDULED", DAY))

    def test_cancel_before_execute_after(self) -> None:
        self.promote()
        cr = self.agent_cr()
        out = cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="a1", reason="stop",
                                              environ=self.env)
        self.assertEqual(out.status, "CANCELLED")
        self.clock.advance(minutes=20)
        self.assertEqual(self.run_cr(cr).status, "CANCELLED")
        self.assertEqual(self.applied_writes(), [])


class TestDowngrade(L2Base):
    def open(self, code: str) -> None:
        open_breaker(self.cb, tenant_id=TENANT, code=code, reason="test", scope="ad_account", scope_id=ACT,
                     environ=self.env, now=self.clock())

    def demotions(self) -> list[dict[str, Any]]:
        with self.repo.unit(TENANT) as unit:
            return [r for r in ledger_records(unit, CLIENT, ACT) if r["kind"] == KIND_DEMOTED]

    def test_cb05_cb11_cap_l1_and_need_the_gate_again(self) -> None:
        for code in ("CB-05", "CB-11"):
            with self.subTest(code=code):
                self.setUp()
                self.promote()
                self.open(code)
                cr = self.agent_cr()
                self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
                self.assertEqual(self.evaluation(cr)["applied_level"], "L1")
                self.assertEqual([(d["level"], d["reason"]) for d in self.demotions()], [("L1", f"breaker:{code}")])
                manual_reset(self.cb, tenant_id=TENANT, code=code, actor="a1", reason="ok", actor_role="admin",
                             scope="ad_account", scope_id=ACT, environ=self.env, now=self.clock())
                again = self.agent_cr(oid="as-2")
                self.assertEqual(self.row(again)["status"], "PENDING_APPROVAL")
                self.promote()
                self.assertEqual(self.row(self.agent_cr(oid="as-3"))["status"], "SCHEDULED")

    def test_cb04_is_l0(self) -> None:
        self.promote()
        self.open("CB-04")
        cr = self.agent_cr()
        self.assertEqual(self.evaluation(cr)["applied_level"], "L0")
        self.assertEqual(self.demotions()[-1]["level"], "L0")

    def test_pre_execute_recheck_holds_an_auto_cr(self) -> None:
        self.promote()
        cr = self.agent_cr()
        self.open("CB-11")
        self.clock.advance(minutes=15)
        out = self.run_cr(cr)
        self.assertEqual((out.status, out.reason), ("ON_HOLD", "autonomy_level_dropped"))
        self.assertEqual(self.applied_writes(), [])

    def test_flag_off_after_scheduling_holds(self) -> None:
        self.promote()
        cr = self.agent_cr()
        self.env.pop(L2_FLAG)
        self.clock.advance(minutes=15)
        self.assertEqual(self.run_cr(cr).status, "ON_HOLD")

    def test_manual_demotion_is_immediate(self) -> None:
        self.promote()
        self.assertEqual(demote(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, actor_id="x1",
                                reason="no")["error"], "forbidden")
        self.assertTrue(demote(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, actor_id="m1",
                               reason="worried", now=self.clock())["ok"])
        self.assertEqual(self.row(self.agent_cr())["status"], "PENDING_APPROVAL")

    def test_gd2_l0_setting_lowers(self) -> None:
        self.promote()
        self.store.autonomy_settings.append({"tenant_id": TENANT, "client_id": CLIENT, "ad_account_id": ACT,
                                             "level": "L0", "created_at": self.clock()})
        cr = self.agent_cr()
        self.assertEqual(self.evaluation(cr)["applied_level"], "L0")


class TestAutoRollback(L2Base):
    def auto_monitoring(self, oid: str = "as-1") -> str:
        cr = self.agent_cr(100, 95, oid=oid)
        self.clock.advance(minutes=15)
        self.assertEqual(self.run_cr(cr).status, "SUCCESS")
        self.assertEqual(self.verify(cr).status, "MONITORING")
        self.clock.advance(minutes=1)
        return cr

    def worsen(self, cr: str) -> Any:
        return auto_rollback(self.repo, tenant_id=TENANT, cr_id=cr, mock=self.mock, fresh_facts=fresh(),
                             stores=self.stores(), environ=self.env, now=self.clock())

    def test_auto_applied_change_is_rolled_back(self) -> None:
        self.promote()
        cr = self.auto_monitoring()
        out = self.worsen(cr)
        self.assertEqual(out.outcome, "created")
        rb = self.row(out.rollback_cr_id)
        self.assertEqual((rb["source"], rb["submitted_by"], rb["parent_cr_id"]), ("rollback", AUTO_ACTOR, cr))
        # The reverse of a decrease is an increase: the independent-model guard still asks a person.
        self.assertEqual(rb["status"], "PENDING_APPROVAL")

    def test_second_auto_rollback_inside_72h_is_a_suggestion(self) -> None:
        self.promote()
        cr = self.auto_monitoring()
        first = self.worsen(cr)
        transition_change_request(self.repo, tenant_id=TENANT, cr_id=first.rollback_cr_id,
                                  from_state="PENDING_APPROVAL", to_state="REJECTED", idempotency_key="t:rej",
                                  environ={"PTT_META_AGENT_CR_CORE_ENABLED": "1"})
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        second = self.worsen(cr)
        self.assertEqual((second.outcome, second.reason), ("suggested", "auto_rollback_cap"))

    def test_human_approved_change_is_only_suggested(self) -> None:
        cr = self.monitoring(source="human")
        out = self.worsen(cr)
        self.assertEqual((out.outcome, out.reason), ("suggested", "human_approved_change"))


if __name__ == "__main__":
    unittest.main()
