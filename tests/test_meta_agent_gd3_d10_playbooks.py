"""GĐ3 D10 part C: L2 -> L3 gate and the L3 playbooks PB-01 / PB-07 / PB-08 (in memory, no DB, no network, no
model). Postgres side: test_meta_agent_gd3_d10_db.py."""
from __future__ import annotations

import unittest
from datetime import timedelta
from typing import Any
from unittest import mock as umock

from meta_agent_gd3_d7_support import ACT, CLIENT, TENANT
from test_meta_agent_gd3_d10_autonomy import THRESHOLDS, L2Base

from ptt_meta import playbook_l3
from ptt_meta.autonomy_promotion import record_fact, resolve_grant
from ptt_meta.circuit_breakers import manual_reset, open_breaker
from ptt_meta.kill_switches import activate_kill_switch, format_k4_scope
from ptt_meta.l2_gate import FACT_TEST_ACCOUNT_TRIAL
from ptt_meta.l3_gate import L3_FLAG, evaluate_l3_gate, promote_playbook_l3
from ptt_meta.playbook_l3 import lift_freeze, run_playbook


def l3_facts(clock_now: Any) -> dict[str, Any]:
    return {
        "trust_rows": [{"action_type": "budget_decrease", "score_date": clock_now.date(), "acceptance_rate": 0.7,
                        "improve_72h_rate": 0.6, "rollback_rate": 0.05, "n_decisions": 40,
                        "shadow_agreement_rate": 0.85, "eligible": True}],
        "backtest": {"passed": True, "l2_ready": True},
        "shadow_since": clock_now - timedelta(days=15),
    }


class L3Base(L2Base):
    def setUp(self) -> None:
        super().setUp()
        self.env[L3_FLAG] = "1"

    def ready(self, playbook: str = "PB-08", *, trial: bool = True, advance: bool = True) -> None:
        self.promote()
        if advance:
            self.clock.advance(days=29)
            self.facts()["trust"]["score_date"] = self.clock().date()
        self.store.autonomy_facts[(TENANT, CLIENT, ACT, playbook)] = l3_facts(self.clock())
        if trial:
            record_fact(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, name=FACT_TEST_ACCOUNT_TRIAL,
                        passed=True, actor_id="a1", playbook_code=playbook, environ=self.env, now=self.clock())

    def l3(self, playbook: str = "PB-08", actor: str = "a1") -> dict[str, Any]:
        return promote_playbook_l3(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT,
                                   playbook_code=playbook, actor_id=actor, breaker_store=self.cb, environ=self.env,
                                   now=self.clock())

    def gate3(self, playbook: str = "PB-08") -> set[str]:
        result = evaluate_l3_gate(self.repo, TENANT, CLIENT, ACT, playbook, now=self.clock(), breaker_store=self.cb,
                                  environ=self.env)
        return {c.name for c in result.failed} - {"admin_approval"}

    def play(self, playbook: str, facts: dict[str, Any], key: str = "r1") -> dict[str, Any]:
        return run_playbook(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, playbook_code=playbook,
                            run_key=key, facts=facts, kill_switch_store=self.ks, breaker_store=self.cb,
                            write_gate=self.gate, fresh_facts=fresh_pb(), account_timezone="Asia/Ho_Chi_Minh",
                            currency="VND", environ=self.env, now=self.clock())

    def breakers(self) -> list[tuple[str, str]]:
        return sorted((r.breaker_code, r.state) for r in self.cb.list_breakers(TENANT))


def fresh_pb() -> dict[str, Any]:
    from meta_agent_gd3_d7_support import fresh

    return fresh()


class TestL3Gate(L3Base):
    def test_flag_off_and_other_playbooks(self) -> None:
        self.ready()
        self.assertEqual(self.l3("PB-02")["error"], "l3_playbook_not_allowed")
        self.assertEqual(self.play("PB-03", {})["error"], "l3_playbook_not_allowed")
        self.env.pop(L3_FLAG)
        self.assertEqual(self.l3()["error"], "gd2_level_closed")
        self.assertEqual(self.play("PB-08", {"account_status": "DISABLED"})["error"], "gd2_level_closed")
        self.assertEqual(self.breakers(), [])

    def test_all_conditions_then_admin(self) -> None:
        self.ready()
        self.assertEqual(self.gate3(), set())
        self.assertEqual(self.l3(actor="p1")["error"], "l3_gate_failed")
        self.assertTrue(self.l3()["ok"])

    def test_each_condition_alone(self) -> None:
        key = (TENANT, CLIENT, ACT, "PB-08")
        cases = {
            "l2_four_weeks": lambda: None,
            "undo_rollback_rate": lambda: (
                self.store.autonomy_facts[key]["trust_rows"][0].__setitem__("rollback_rate", 0.11),
                self.policy({**THRESHOLDS, "trust_score": {**THRESHOLDS["trust_score"], "worsen_tolerance_pct": 20}})),
            "shadow_two_weeks": lambda: self.store.autonomy_facts[key].__setitem__(
                "shadow_since", self.clock() - timedelta(days=13)),
            "test_account_trial": lambda: None,
            "backtest": lambda: self.store.autonomy_facts[key]["backtest"].__setitem__("passed", False),
            "trust_score": lambda: self.store.autonomy_facts[key]["trust_rows"][0].__setitem__("eligible", False),
            "no_cb11_in_window": lambda: (
                open_breaker(self.cb, tenant_id=TENANT, code="CB-11", reason="t", scope="ad_account", scope_id=ACT,
                             environ=self.env, now=self.clock() - timedelta(days=3)),
                manual_reset(self.cb, tenant_id=TENANT, code="CB-11", actor="a1", reason="ok", actor_role="admin",
                             scope="ad_account", scope_id=ACT, environ=self.env, now=self.clock() - timedelta(days=2))),
        }
        for name, breaker in cases.items():
            with self.subTest(condition=name):
                self.setUp()
                self.ready(trial=name != "test_account_trial", advance=name != "l2_four_weeks")
                breaker()
                self.assertEqual(self.gate3(), {name})

    def test_account_not_at_l2(self) -> None:
        self.store.autonomy_facts[(TENANT, CLIENT, ACT, "PB-08")] = l3_facts(self.clock())
        self.assertTrue({"account_at_l2", "l2_four_weeks"} <= self.gate3())

    def test_null_threshold_fails(self) -> None:
        self.ready()
        self.policy({"autonomy": {"max_level": "L2"}, "trust_score": THRESHOLDS["trust_score"]})
        self.assertIn("backtest", self.gate3())


class TestShadowMode(L3Base):
    def test_without_the_l3_gate_runs_as_shadow(self) -> None:
        self.ready()
        out = self.play("PB-08", {"account_status": "DISABLED"})
        self.assertEqual((out["mode"], out["plan"]["code"]), ("shadow", "CB-08"))
        self.assertNotIn("breaker", out)
        self.assertEqual(self.breakers(), [])


class TestPB01(L3Base):
    def setUp(self) -> None:
        super().setUp()
        self.ready("PB-01")
        self.assertTrue(self.l3("PB-01")["ok"])

    def spend(self) -> dict[str, Any]:
        return {"client_spend_today": 900, "ad_account_spend_today": 1500, "objects": [
            {"level": "adset", "object_id": "as-low", "spend_today": 100},
            {"level": "adset", "object_id": "as-high", "spend_today": 900},
            {"level": "campaign", "object_id": "c-mid", "spend_today": 500},
            {"level": "adset", "object_id": "as-off", "spend_today": 999, "status": "PAUSED"},
        ]}

    def test_null_cap_is_audit_only(self) -> None:
        out = self.play("PB-01", self.spend())
        self.assertEqual((out["mode"], out["plan"]["action"], out["plan"]["reason"], out["created"]),
                         ("live", "alert", "cap_unset", []))

    def test_over_the_cap_pauses_the_biggest_spenders_and_waits_for_a_person(self) -> None:
        self.policy({**THRESHOLDS, "caps": {"daily_spend_per_ad_account": 1000}, "risk": {"max_objects_per_request": 2}})
        self.promote("pause_adset")
        out = self.play("PB-01", self.spend())
        self.assertEqual([c["object_id"] for c in out["created"]], ["as-high", "c-mid"])
        for created in out["created"]:
            row = self.row(created["cr_id"])
            self.assertEqual((row["status"], row["source"], row["diff"]["playbook_code"]),
                             ("PENDING_APPROVAL", "playbook", "PB-01"))
        again = self.play("PB-01", self.spend())
        self.assertTrue(again["replayed"])
        self.assertEqual(len([r for r in self.store.rows.values() if r.get("source") == "playbook"]), 2)
        other = self.play("PB-01", self.spend(), key="r2")
        self.assertEqual({s["object_id"] for s in other["skipped"]} | {c["object_id"] for c in other["created"]},
                         {"as-high", "c-mid"})
        self.assertEqual(len([r for r in self.store.rows.values() if r.get("source") == "playbook"]), 2)

    def test_under_the_cap_does_nothing(self) -> None:
        self.policy({**THRESHOLDS, "caps": {"daily_spend_per_ad_account": 2000}})
        self.assertEqual(self.play("PB-01", self.spend())["plan"]["action"], "none")

    def test_run_limit_per_day(self) -> None:
        with umock.patch.object(playbook_l3, "MAX_RUNS_PER_DAY", 1):
            self.assertTrue(self.play("PB-01", self.spend())["ok"])
            self.assertEqual(self.play("PB-01", self.spend(), key="r2")["error"], "run_limit_reached")


class TestPB07(L3Base):
    def setUp(self) -> None:
        super().setUp()
        self.ready("PB-07")
        self.assertTrue(self.l3("PB-07")["ok"])

    def grant(self, code: str) -> Any:
        row = {"client_id": CLIENT, "external_account_id": ACT}
        ctx = {"tenant_id": TENANT, "client_id": CLIENT, "ad_account_id": ACT, "source": "agent",
               "data_age_minutes": 10, "kill_switch_store": self.ks, "breaker_store": self.cb}
        with self.repo.unit(TENANT) as unit:
            return resolve_grant(unit, row, {"code": code}, ctx, environ=self.env, now=self.clock())

    def test_freeze_blocks_optimisation_not_protection(self) -> None:
        self.promote("budget_increase")
        out = self.play("PB-07", {"spend_24h": 500, "pixel_events_24h": 0, "crm_leads_24h": 3})
        self.assertEqual((out["plan"]["action"], out["freeze"]["state"]), ("freeze", "frozen"))
        self.assertEqual(self.grant("budget_increase").level, "L1")
        self.assertIn("pb07_freeze", self.grant("budget_increase").reasons)
        self.assertEqual(self.grant("budget_decrease").level, "L2")
        cr = self.agent_cr(100, 95, oid="as-9")
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")

    def test_lifted_by_a_person_or_by_recovered_signals(self) -> None:
        self.play("PB-07", {"spend_24h": 500, "capi_events_24h": 0})
        self.assertEqual(lift_freeze(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, actor_id="m1",
                                     reason="x")["error"], "forbidden")
        self.assertEqual(lift_freeze(self.repo, tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACT, actor_id="p1",
                                     reason="fixed", now=self.clock())["state"], "unfrozen")
        self.play("PB-07", {"spend_24h": 500, "capi_events_24h": 0}, key="r2")
        out = self.play("PB-07", {"spend_24h": 500, "capi_events_24h": 40}, key="r3")
        self.assertEqual(out["freeze"]["state"], "unfrozen")
        self.assertNotIn("pb07_freeze", self.grant("budget_increase").reasons)


class TestPB08(L3Base):
    def setUp(self) -> None:
        super().setUp()
        self.ready("PB-08")
        self.assertTrue(self.l3("PB-08")["ok"])

    def test_opens_cb08_or_cb01_and_creates_no_cr(self) -> None:
        rows_before = len(self.store.rows)
        out = self.play("PB-08", {"account_status": "DISABLED"})
        self.assertEqual((out["breaker"]["opened"], out["breaker"]["code"]), (True, "CB-08"))
        out = self.play("PB-08", {"account_status": "ACTIVE", "token_error": "E_AUTH"}, key="r2")
        self.assertEqual(out["breaker"]["code"], "CB-01")
        self.assertEqual(self.breakers(), [("CB-01", "open"), ("CB-08", "open")])
        self.assertEqual(len(self.store.rows), rows_before)

    def test_k4_blocks_the_playbook(self) -> None:
        activate_kill_switch(self.ks, tenant_id=TENANT, level="K4", scope_id=format_k4_scope("PB-08"), actor="a1",
                             reason="stop", environ=self.env)
        out = self.play("PB-08", {"account_status": "DISABLED"})
        self.assertEqual((out["ok"], out["error"], out["level"]), (False, "kill_switch", "K4"))
        self.assertEqual(self.breakers(), [])


if __name__ == "__main__":
    unittest.main()
