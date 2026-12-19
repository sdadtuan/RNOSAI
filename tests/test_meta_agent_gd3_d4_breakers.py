"""GĐ3 D4 unit tests: circuit breakers CB-01..CB-11 (state machine, effects, store, audit, CR hold)."""
from __future__ import annotations

import unittest
from datetime import timedelta
from typing import Any

from ptt_meta.audit_stub import ListAuditSink
from ptt_meta.circuit_breakers import (
    BREAKER_CATALOG,
    DEFAULT_PARAMS,
    E_BREAKER_OPEN,
    E_BREAKER_STATE_UNKNOWN,
    EFFECT_BLOCK_ALL_WRITES,
    EFFECT_BLOCK_SPEND_INCREASE,
    FLAG,
    BreakerDisabled,
    BreakerError,
    InMemoryCircuitBreakerStore,
    breaker_params,
    close_breaker,
    evaluate_breaker,
    evaluate_breakers,
    finish_half_open,
    hold_crs_for_breaker,
    manual_reset,
    open_breaker,
    record_write_outcome,
    try_half_open,
)
from ptt_meta.change_requests import InMemoryChangeRequestRepository, InMemoryChangeRequestStore
from ptt_meta.kill_switches import InMemoryKillSwitchStore
from tests.test_meta_agent_gd3_d3_kill_switches import ENV_ON as KS_ENV, PLATFORM_TENANT, FakeClock, make_cr_in_state

TENANT = PLATFORM_TENANT
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
ENV = {FLAG: "1"}


class ExplodingBreakerStore(InMemoryCircuitBreakerStore):
    def list_breakers(self, tenant_id: str, *, include_closed: bool = False) -> Any:
        raise ConnectionError("db down")

    def get_breaker(self, *args: Any, **kwargs: Any) -> Any:
        raise ConnectionError("db down")


OPEN_SIGNALS: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {
    # code: (signals that open, signals just under the threshold)
    "CB-01": ({"consecutive_write_errors": 5}, {"consecutive_write_errors": 4, "writes_15m": 10, "write_errors_15m": 2}),
    "CB-02": ({"ad_accounts_open_15m": 3}, {"ad_accounts_open_15m": 2}),
    "CB-03": ({"spend_zscore": 4.5}, {"spend_zscore": 4}),
    "CB-04": ({"minutes_since_hot_sync": 61}, {"minutes_since_hot_sync": 60}),
    "CB-05": ({"rollback_rate_pct": 11}, {"rollback_rate_pct": 10}),
    "CB-06": ({"llm_cap_reached": True}, {"llm_cap_reached": False}),
    "CB-07": ({"rejected_ads_24h": 3}, {"rejected_ads_24h": 2, "rejection_rate_pct": 20}),
    "CB-08": ({"account_status": "DISABLED"}, {"account_status": "ACTIVE", "disable_reason": "NONE"}),
    "CB-09": ({"consecutive_increases": 4}, {"consecutive_increases": 3, "cumulative_increase_pct": 30}),
    "CB-10": ({"emq": 5.0, "event_coverage_pct": 60}, {"emq": 7.0, "event_coverage_pct": 80}),
    "CB-11": ({"consecutive_worsening": 2}, {"consecutive_worsening": 1}),
}
# Spec gives no number for these; tests pass them explicitly as configuration.
CONFIGURED = {
    "circuit_breaker.stale_data.hot_sync_max_minutes": 60,
    "circuit_breaker.agent_behaviour.rollback_rate_pct": 10,
    "signal_quality.emq_min_for_scale": 6.0,
    "signal_quality.coverage_min_for_scale_pct": 75,
}


class TestCatalogAndParams(unittest.TestCase):
    def test_catalog_matches_db_check_and_spec_table(self) -> None:
        self.assertEqual(sorted(BREAKER_CATALOG), [f"CB-{i:02d}" for i in range(1, 12)])
        self.assertNotIn("CB-12", BREAKER_CATALOG)
        self.assertIn("≥ 5 lỗi ghi liên tiếp", BREAKER_CATALOG["CB-01"].open_condition)
        self.assertEqual(BREAKER_CATALOG["CB-01"].effect, EFFECT_BLOCK_ALL_WRITES)
        self.assertEqual(BREAKER_CATALOG["CB-10"].effect, EFFECT_BLOCK_SPEND_INCREASE)

    def test_params_come_from_appendix_a_and_policy_params(self) -> None:
        p = breaker_params()
        self.assertEqual(p["circuit_breaker.meta_errors_ad_account.consecutive_write_errors"], 5)
        self.assertEqual(p["circuit_breaker.quota_warn_pct"], 70)
        self.assertEqual(p["spend_increase_guard.max_consecutive_increases"], 3)
        self.assertEqual(p["write_lock.consecutive_worsening_changes"], 2)
        self.assertIsNone(p["signal_quality.emq_min_for_scale"])
        self.assertIsNone(DEFAULT_PARAMS["circuit_breaker.meta_errors_global.server_errors_15m"])


class TestOpeningConditions(unittest.TestCase):
    def test_each_breaker_opens_on_its_scenario_and_not_below_threshold(self) -> None:
        for code, (opening, under) in OPEN_SIGNALS.items():
            with self.subTest(code=code):
                self.assertTrue(evaluate_breaker(code, opening, params=CONFIGURED).open)
                self.assertFalse(evaluate_breaker(code, under, params=CONFIGURED).open)

    def test_cb01_auth_error_and_error_rate(self) -> None:
        self.assertEqual(evaluate_breaker("CB-01", {"auth_error": True}).reasons, ("auth_error",))
        sample = {"circuit_breaker.meta_errors_ad_account.error_rate_min_writes": 10}
        self.assertTrue(evaluate_breaker("CB-01", {"writes_15m": 10, "write_errors_15m": 3}, params=sample).open)
        self.assertFalse(evaluate_breaker("CB-01", {"writes_15m": 10, "write_errors_15m": 2}, params=sample).open)
        self.assertFalse(evaluate_breaker("CB-01", {"writes_15m": 9, "write_errors_15m": 9}, params=sample).open)
        unset = evaluate_breaker("CB-01", {"writes_15m": 1, "write_errors_15m": 1})
        self.assertFalse(unset.open)
        self.assertIn("error_rate_15m", unset.unevaluated)

    def test_unset_thresholds_never_open(self) -> None:
        cb10 = evaluate_breaker("CB-10", {"emq": 1.0, "event_coverage_pct": 1})
        self.assertFalse(cb10.open)
        self.assertEqual(set(cb10.unevaluated), {"emq", "event_coverage"})
        self.assertFalse(evaluate_breaker("CB-10", {"event_kind": "crm_lead", "internal_match_key_pct": 1}).open)
        self.assertFalse(evaluate_breaker("CB-04", {"minutes_since_hot_sync": 10_000}).open)
        self.assertFalse(evaluate_breaker("CB-05", {"rollback_rate_pct": 99, "agent_crs_per_hour": 999}).open)
        self.assertFalse(evaluate_breaker("CB-02", {"server_errors_15m": 999}).open)
        self.assertFalse(evaluate_breaker("CB-03", {"data_conflict_rounds": 99}).open)

    def test_cb03_explained_spend_and_cb09_independent_model(self) -> None:
        self.assertFalse(evaluate_breaker("CB-03", {"spend_zscore": 9, "spend_explained": True}).open)
        self.assertTrue(evaluate_breaker("CB-09", {"independent_model_confirmed": False}).open)
        self.assertTrue(evaluate_breaker("CB-09", {"cumulative_increase_pct": 31}).open)


class TestStateMachine(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.store = InMemoryCircuitBreakerStore(clock=self.clock)
        self.audit = ListAuditSink()

    def test_cb01_half_open_after_15_minutes_then_closed_or_reopened(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", reason="auth_error",
                     environ=ENV, audit_sink=self.audit)
        with self.assertRaises(BreakerError) as early:
            try_half_open(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", environ=ENV)
        self.assertEqual(early.exception.code, "half_open_too_early")
        self.clock.advance(minutes=15)
        row = try_half_open(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", environ=ENV,
                            audit_sink=self.audit)
        self.assertEqual(row.state, "half_open")
        self.assertIn("half_open_at", row.meta)

        failed = finish_half_open(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", read_ok=True,
                                  write_ok=False, environ=ENV, audit_sink=self.audit)
        self.assertEqual(failed.state, "open")
        self.clock.advance(minutes=15)
        try_half_open(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", environ=ENV)
        closed = finish_half_open(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", read_ok=True,
                                  write_ok=True, environ=ENV, audit_sink=self.audit)
        self.assertEqual(closed.state, "closed")
        self.assertEqual(closed.meta["close_reason"], "half_open_trial_ok")
        actions = [e.action for e in self.audit.events]
        self.assertEqual(
            actions,
            ["circuit_breaker.opened", "circuit_breaker.half_open", "circuit_breaker.opened", "circuit_breaker.closed"],
        )
        with self.assertRaises(BreakerError) as no_manual:
            manual_reset(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", actor="a", reason="r",
                         actor_role="admin", environ=ENV)
        self.assertEqual(no_manual.exception.code, "manual_reset_not_allowed")

    def test_open_is_idempotent_and_half_open_only_for_cb01_cb02(self) -> None:
        _, changed = open_breaker(self.store, tenant_id=TENANT, code="CB-07", scope_id="act_1", reason="spike",
                                  environ=ENV, audit_sink=self.audit)
        self.assertTrue(changed)
        _, again = open_breaker(self.store, tenant_id=TENANT, code="CB-07", scope_id="act_1", reason="spike",
                                environ=ENV, audit_sink=self.audit)
        self.assertFalse(again)
        self.assertEqual(len(self.audit.events), 1)
        with self.assertRaises(BreakerError) as err:
            try_half_open(self.store, tenant_id=TENANT, code="CB-07", scope_id="act_1", environ=ENV)
        self.assertEqual(err.exception.code, "half_open_not_allowed")

    def test_cb08_closes_only_when_active_and_human_confirms(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-08", scope_id="act_1", reason="DISABLED", environ=ENV)
        with self.assertRaises(BreakerError) as not_active:
            manual_reset(self.store, tenant_id=TENANT, code="CB-08", scope_id="act_1", actor="ops", reason="ok",
                         actor_role="operator", signals={"account_status": "UNSETTLED"}, environ=ENV)
        self.assertEqual(not_active.exception.code, "account_not_active")
        with self.assertRaises(BreakerError) as auto:
            close_breaker(self.store, tenant_id=TENANT, code="CB-08", scope_id="act_1",
                          signals={"account_status": "ACTIVE"}, environ=ENV)
        self.assertEqual(auto.exception.code, "close_requires_human")
        with self.assertRaises(BreakerError) as agent:
            manual_reset(self.store, tenant_id=TENANT, code="CB-08", scope_id="act_1", actor="agent-runner",
                         reason="ok", actor_role="agent", signals={"account_status": "ACTIVE"}, environ=ENV)
        self.assertEqual(agent.exception.code, "human_required")
        row = manual_reset(self.store, tenant_id=TENANT, code="CB-08", scope_id="act_1", actor="ops",
                           reason="billing fixed", actor_role="operator", signals={"account_status": "ACTIVE"},
                           environ=ENV)
        self.assertEqual(row.state, "closed")

    def test_cb09_and_cb11_only_reset_by_people(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-09", scope_id="adset_1", reason="4 increases",
                     environ=ENV)
        open_breaker(self.store, tenant_id=TENANT, code="CB-11", scope_id="act_1", reason="2 worsening",
                     environ=ENV)
        for code, sid in (("CB-09", "adset_1"), ("CB-11", "act_1")):
            with self.assertRaises(BreakerError):
                close_breaker(self.store, tenant_id=TENANT, code=code, scope_id=sid, signals={}, environ=ENV)
        with self.assertRaises(BreakerError) as admin:
            manual_reset(self.store, tenant_id=TENANT, code="CB-11", scope_id="act_1", actor="appr", reason="r",
                         actor_role="approver", environ=ENV)
        self.assertEqual(admin.exception.code, "admin_required")
        with self.assertRaises(BreakerError) as no_reason:
            manual_reset(self.store, tenant_id=TENANT, code="CB-09", scope_id="adset_1", actor="appr", reason=" ",
                         actor_role="approver", environ=ENV)
        self.assertEqual(no_reason.exception.code, "reason_required")
        self.assertEqual(
            manual_reset(self.store, tenant_id=TENANT, code="CB-09", scope_id="adset_1", actor="appr",
                         reason="reset counter", actor_role="approver", environ=ENV).state,
            "closed",
        )
        self.assertEqual(
            manual_reset(self.store, tenant_id=TENANT, code="CB-11", scope_id="act_1", actor="admin",
                         reason="reviewed", actor_role="admin", environ=ENV).state,
            "closed",
        )

    def test_cb10_recovers_after_recover_days_only(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-10", scope_id="act_1", reason="emq", environ=ENV)
        with self.assertRaises(BreakerError) as early:
            close_breaker(self.store, tenant_id=TENANT, code="CB-10", scope_id="act_1",
                          signals={"days_above_threshold": 2}, environ=ENV)
        self.assertEqual(early.exception.code, "close_condition_not_met")
        row = close_breaker(self.store, tenant_id=TENANT, code="CB-10", scope_id="act_1",
                            signals={"days_above_threshold": 3}, environ=ENV)
        self.assertEqual(row.state, "closed")

    def test_cb03_signal_close_needs_configured_rounds(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-03", scope_id="act_1", reason="z", environ=ENV)
        with self.assertRaises(BreakerError) as unset:
            close_breaker(self.store, tenant_id=TENANT, code="CB-03", scope_id="act_1",
                          signals={"normal_rounds": 99}, environ=ENV)
        self.assertEqual(unset.exception.code, "threshold_unset")
        row = manual_reset(self.store, tenant_id=TENANT, code="CB-03", scope_id="act_1", actor="buyer",
                           reason="explained by promo", actor_role="operator", environ=ENV)
        self.assertEqual(row.state, "closed")

    def test_flag_off_mutations_raise(self) -> None:
        with self.assertRaises(BreakerDisabled):
            open_breaker(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", reason="x", environ={})
        self.assertEqual(
            record_write_outcome(ExplodingBreakerStore(), tenant_id=TENANT, ad_account_id="act_1", ok=False,
                                 environ={}).recorded,
            False,
        )


class TestWriteOutcomes(unittest.TestCase):
    def test_cb01_from_consecutive_errors_and_auth_then_cb02_from_three_accounts(self) -> None:
        clock = FakeClock()
        store = InMemoryCircuitBreakerStore(clock=clock)
        audit = ListAuditSink()
        for i in range(4):
            res = record_write_outcome(store, tenant_id=TENANT, ad_account_id="act_1", ok=False,
                                       error_code="E_META_VALIDATION", environ=ENV, audit_sink=audit)
            self.assertEqual(res.opened, ())
            clock.advance(seconds=1)
        res = record_write_outcome(store, tenant_id=TENANT, ad_account_id="act_1", ok=False,
                                   error_code="E_META_VALIDATION", environ=ENV, audit_sink=audit)
        self.assertEqual(res.opened, ("CB-01",))

        ok_then = record_write_outcome(store, tenant_id=TENANT, ad_account_id="act_2", ok=True, environ=ENV)
        self.assertEqual(ok_then.row.meta["consecutive_errors"], 0)
        res2 = record_write_outcome(store, tenant_id=TENANT, ad_account_id="act_2", ok=False, error_code="E_AUTH",
                                    environ=ENV, audit_sink=audit)
        self.assertEqual(res2.opened, ("CB-01",))
        res3 = record_write_outcome(store, tenant_id=TENANT, ad_account_id="act_3", ok=False, error_code="E_AUTH",
                                    environ=ENV, audit_sink=audit)
        self.assertEqual(res3.opened, ("CB-01", "CB-02"))
        cb02 = store.get_breaker(TENANT, scope="tenant", scope_id=None, breaker_code="CB-02")
        self.assertEqual(cb02.state, "open")
        self.assertIsNone(store.get_breaker(TENANT_B, scope="tenant", scope_id=None, breaker_code="CB-02"))

    def test_cb02_counts_only_accounts_opened_within_15_minutes(self) -> None:
        clock = FakeClock()
        store = InMemoryCircuitBreakerStore(clock=clock)
        for account in ("act_1", "act_2"):
            record_write_outcome(store, tenant_id=TENANT, ad_account_id=account, ok=False, error_code="E_AUTH",
                                 environ=ENV)
        clock.advance(minutes=16)
        res = record_write_outcome(store, tenant_id=TENANT, ad_account_id="act_3", ok=False, error_code="E_AUTH",
                                   environ=ENV)
        self.assertEqual(res.opened, ("CB-01",))


class TestEvaluateBreakers(unittest.TestCase):
    def setUp(self) -> None:
        self.store = InMemoryCircuitBreakerStore(clock=FakeClock())

    def _eval(self, **ctx: Any) -> Any:
        base = {"tenant_id": TENANT, "ad_account_id": "act_1", "object_id": "adset_1", "source": "agent"}
        base.update(ctx)
        return evaluate_breakers(base, store=self.store, environ=ENV)

    def test_flag_off_never_reads_store(self) -> None:
        res = evaluate_breakers({"tenant_id": TENANT}, store=ExplodingBreakerStore(), environ={})
        self.assertFalse(res.blocked)
        self.assertEqual(res.detail, {"enabled": False})

    def test_flag_on_store_failure_fails_closed(self) -> None:
        res = evaluate_breakers({"tenant_id": TENANT}, store=ExplodingBreakerStore(), environ=ENV)
        self.assertTrue(res.blocked)
        self.assertEqual(res.reason_code, E_BREAKER_STATE_UNKNOWN)
        self.assertEqual(evaluate_breakers({"tenant_id": TENANT}, store=None, environ=ENV).reason_code,
                         E_BREAKER_STATE_UNKNOWN)

    def test_block_all_writes_scope_and_half_open_trial(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", reason="auth", environ=ENV)
        res = self._eval(action="pause_adset", source="rollback")
        self.assertTrue(res.blocked)
        self.assertEqual((res.breaker_codes, res.effect, res.reason_code), (("CB-01",), EFFECT_BLOCK_ALL_WRITES,
                                                                           E_BREAKER_OPEN))
        self.assertFalse(self._eval(ad_account_id="act_2", action="budget_increase").blocked)
        self.assertFalse(
            evaluate_breakers({"tenant_id": TENANT_B, "ad_account_id": "act_1"}, store=self.store, environ=ENV).blocked
        )
        self.store.clock.advance(minutes=15)
        try_half_open(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", environ=ENV)
        self.assertTrue(self._eval(action="rename").blocked)
        self.assertFalse(self._eval(action="rename", half_open_trial=True).blocked)

    def test_spend_only_breakers_let_protective_actions_through(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-10", scope_id="act_1", reason="emq", environ=ENV)
        open_breaker(self.store, tenant_id=TENANT, code="CB-03", scope_id="act_1", reason="z", environ=ENV)
        inc = self._eval(action="increase_budget")
        self.assertTrue(inc.blocked)
        self.assertEqual(inc.breaker_codes, ("CB-03", "CB-10"))
        self.assertTrue(self._eval(action="budget_increase", source="human").blocked)
        for protective in ("pause_adset", "budget_decrease", "pause_campaign_protective"):
            self.assertFalse(self._eval(action=protective).blocked, protective)
        self.assertFalse(self._eval(action="budget_increase", is_protective=True).blocked)
        self.assertFalse(self._eval(action="rename").blocked)

    def test_cb09_blocks_agent_and_requires_approval_for_human(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-09", scope="object", scope_id="adset_1", reason="x",
                     environ=ENV)
        agent = self._eval(action="budget_increase")
        self.assertTrue(agent.blocked)
        human = self._eval(action="budget_increase", source="human")
        self.assertFalse(human.blocked)
        self.assertTrue(human.require_approval)
        self.assertEqual(human.approval_codes, ("CB-09",))
        self.assertFalse(self._eval(action="budget_increase", object_id="adset_2").blocked)

    def test_cb07_ad_content_cb04_l0_cb11_l1_cb06_llm(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-07", scope_id="act_1", reason="x", environ=ENV)
        self.assertTrue(self._eval(action="ad_copy_apply", source="human").blocked)
        self.assertFalse(self._eval(action="budget_decrease").blocked)

        open_breaker(self.store, tenant_id=TENANT, code="CB-11", scope_id="act_1", reason="x", environ=ENV)
        l1 = self._eval(action="rename")
        self.assertFalse(l1.blocked)
        self.assertTrue(l1.require_approval)
        self.assertEqual(l1.downgrade, "L1")

        open_breaker(self.store, tenant_id=TENANT, code="CB-04", scope_id="act_1", reason="x", environ=ENV)
        l0 = self._eval(action="rename")
        self.assertTrue(l0.blocked)
        self.assertEqual(l0.downgrade, "L0")
        self.assertFalse(self._eval(action="rename", source="human").blocked)

        open_breaker(self.store, tenant_id=TENANT, code="CB-06", reason="cap", environ=ENV)
        self.assertTrue(self._eval(action="rename", source="human").llm_off)


class TestHoldCrs(unittest.TestCase):
    def test_hold_moves_matching_crs_to_on_hold_with_breaker_reason(self) -> None:
        clock = FakeClock()
        cr_store = InMemoryChangeRequestStore(clock=clock)
        repo = InMemoryChangeRequestRepository(cr_store)
        lister = InMemoryKillSwitchStore(clock=clock)
        store = InMemoryCircuitBreakerStore(clock=clock)
        approved = make_cr_in_state(repo, target_state="APPROVED", object_id="adset_a", key_prefix="a")
        queued = make_cr_in_state(repo, target_state="QUEUED", object_id="adset_q", key_prefix="q",
                                  action="pause_adset")
        other = make_cr_in_state(repo, target_state="SCHEDULED", object_id="adset_o", ad_account_id="act_9",
                                 key_prefix="o")
        protective = make_cr_in_state(repo, target_state="SCHEDULED", object_id="adset_p", key_prefix="p",
                                      action="pause_adset")

        row, _ = open_breaker(store, tenant_id=TENANT, code="CB-01", scope_id="act_100", reason="auth",
                              environ=ENV)
        env = {**KS_ENV, **ENV}
        held = hold_crs_for_breaker(lister, repo, row=row, environ=env)
        self.assertCountEqual(held, [approved, queued, protective])
        self.assertEqual(cr_store.rows[(TENANT, other)]["status"], "SCHEDULED")
        steps = [s for s in cr_store.workflow.steps if s.to_state == "ON_HOLD"]
        self.assertTrue(all(s.reason == "breaker:CB-01" for s in steps))

        cr_store2 = InMemoryChangeRequestStore(clock=clock)
        repo2 = InMemoryChangeRequestRepository(cr_store2)
        inc = make_cr_in_state(repo2, target_state="SCHEDULED", object_id="adset_i", key_prefix="i")
        pause = make_cr_in_state(repo2, target_state="SCHEDULED", object_id="adset_z", key_prefix="z",
                                 action="pause_adset")
        row10, _ = open_breaker(store, tenant_id=TENANT, code="CB-10", scope_id="act_100", reason="emq",
                                environ=ENV)
        self.assertEqual(hold_crs_for_breaker(lister, repo2, row=row10, environ=env), (inc,))
        self.assertEqual(cr_store2.rows[(TENANT, pause)]["status"], "SCHEDULED")

        with self.assertRaises(BreakerDisabled):
            hold_crs_for_breaker(lister, repo2, row=row10, environ={})

    def test_store_rejects_unknown_code_or_state(self) -> None:
        from ptt_meta.circuit_breakers import BreakerRow

        store = InMemoryCircuitBreakerStore()
        with self.assertRaises(BreakerError):
            store.upsert_breaker(BreakerRow(id="x", tenant_id=TENANT, scope="tenant", scope_id=None,
                                            breaker_code="CB-12"))
        with self.assertRaises(BreakerError):
            store.upsert_breaker(BreakerRow(id="x", tenant_id=TENANT, scope="tenant", scope_id=None,
                                            breaker_code="CB-02", state="broken"))


if __name__ == "__main__":
    unittest.main()
