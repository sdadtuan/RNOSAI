"""GĐ3 D8 part B: read back after a write, unknown reconciliation, checkpoints, drift and CB-11 (in memory,
MetaWriteMock, FakeClock). No DB, no network, no model, no real Meta call."""
from __future__ import annotations

import unittest
from datetime import timedelta
from typing import Any
from unittest import mock as umock

from ptt_meta.change_requests import ChangeItem
from ptt_meta.circuit_breakers import InMemoryCircuitBreakerStore
from ptt_meta.cr_verify import (
    REQUIRED_FLAGS,
    TIMER_VERIFY_CHECKPOINT,
    MockReader,
    VerifyDisabled,
    checkpoint_plan,
    cb11_chain,
    run_checkpoint,
    run_verify_pass,
    verify_after_write,
    window_hours,
)
from ptt_meta.executor import execute_change_request, run_executor_pass
from ptt_meta.policy_params import PolicyDocument, resolve_policy_params
from tests.meta_agent_gd3_d7_support import ACT, TENANT, D7Base, fresh

ROLLBACK = "PTT_META_AGENT_ROLLBACK_ENABLED"
BREAKERS = "PTT_META_AGENT_BREAKERS_ENABLED"
K0 = "PTT_META_AGENT_KILL_K0"
CB11_PARAMS = {"write_lock.worsen_threshold_pct": 20, "write_lock.min_results": 10}


def stable(before: float = 100, after: float = 95, results: float = 50) -> dict[str, Any]:
    return {"before": {"results_per_day": before, "results": results}, "after": {"results_per_day": after, "results": results}}


def worse(before: float = 100, after: float = 40, results: float = 50) -> dict[str, Any]:
    return stable(before, after, results)


class Base(D7Base):
    def setUp(self) -> None:
        super().setUp()
        self.env[ROLLBACK] = "1"

    def run_cr(self, cr: str, **kw: Any) -> Any:
        return execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                      environ=self.env, now=self.clock(), **kw)

    def success(self, old: int = 100, new: int = 95, oid: str = "as-1", **kw: Any) -> str:
        self.mock.seed(oid, ACT, daily_budget=old)
        cr = self.scheduled([ChangeItem("adset", oid, old, new)], key=kw.pop("key", oid), **kw)
        self.assertEqual(self.run_cr(cr).status, "SUCCESS")
        return cr

    def verify(self, cr: str, **kw: Any) -> Any:
        return verify_after_write(self.repo, tenant_id=TENANT, cr_id=cr, mock=self.mock, environ=self.env,
                                  now=self.clock(), **kw)

    def checkpoint(self, cr: str, hours: int, metrics: Any = None, **kw: Any) -> Any:
        provider = (lambda row, h: metrics) if metrics is not None else None
        return run_checkpoint(self.repo, tenant_id=TENANT, cr_id=cr, checkpoint_hours=hours, mock=self.mock,
                              metrics=provider, environ=self.env, now=self.clock(), **kw)

    def monitoring(self, **kw: Any) -> str:
        cr = self.success(**kw)
        self.assertEqual(self.verify(cr).status, "MONITORING")
        return cr

    def verify_timers(self, cr: str) -> dict[str, Any]:
        return {t.idempotency_key: t for t in self.store.workflow.timers.values()
                if t.kind == TIMER_VERIFY_CHECKPOINT and t.workflow_id == f"cr:{cr}"}


class TestFlags(Base):
    def test_every_required_flag(self) -> None:
        cr = self.success()
        for name in REQUIRED_FLAGS:
            env = {k: v for k, v in self.env.items() if k != name}
            with self.subTest(missing=name):
                with self.assertRaises(VerifyDisabled) as caught:
                    verify_after_write(self.repo, tenant_id=TENANT, cr_id=cr, mock=self.mock, environ=env)
                self.assertEqual(caught.exception.missing, (name,))
                with self.assertRaises(VerifyDisabled):
                    run_checkpoint(self.repo, tenant_id=TENANT, cr_id=cr, checkpoint_hours=6, mock=self.mock, environ=env)
                with self.assertRaises(VerifyDisabled):
                    run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, environ=env)
        self.assertEqual((self.row(cr)["status"], self.store.verifications), ("SUCCESS", []))
        self.assertNotIn("verification", self.row(cr)["meta_response"])


class TestReadback(Base):
    def test_success_matching_goes_to_monitoring(self) -> None:
        cr = self.success()
        out = self.verify(cr)
        self.assertEqual((out.status, out.outcome, out.verification_status), ("MONITORING", "monitoring", "pending"))
        self.assertEqual(out.items, {"as-1": "match"})
        row = self.row(cr)
        self.assertEqual((row["status"], row["verification_status"]), ("MONITORING", "pending"))
        verification = row["meta_response"]["verification"]
        self.assertEqual(verification["readback"]["as-1"]["value"], 95)
        self.assertEqual(verification["checkpoints_hours"], [6, 24, 72])  # budget window 24 h + CB-11 at 72 h (agent)
        self.assertEqual(sorted(self.verify_timers(cr)), sorted(f"timer:verify_checkpoint:{cr}:{h}" for h in (6, 24, 72)))
        self.assertTrue(self.locks(cr))  # MONITORING keeps the lock
        self.assertEqual(self.verify(cr).outcome, "replayed")

    def test_success_with_a_different_value_is_degraded(self) -> None:
        cr = self.success()
        self.mock.objects["as-1"]["daily_budget"] = 120  # edited outside right after the write
        out = self.verify(cr)
        self.assertEqual((out.status, out.outcome, out.verification_status, out.items),
                         ("MONITORING", "drift", "degraded", {"as-1": "drift"}))
        self.assertEqual(self.row(cr)["verification_status"], "degraded")

    def test_partial_unknown_items_are_reconciled_and_never_resent(self) -> None:
        cases = [("applied", True, None, "applied"), ("not_applied", False, None, "failed"), ("other", True, 77, "unknown")]
        for n, (name, applied, override, item_status) in enumerate(cases):
            with self.subTest(case=name):
                oid = f"as-u{n}"
                self.mock.seed(oid, ACT, daily_budget=100)
                cr = self.scheduled([ChangeItem("adset", oid, 100, 95)], key=f"u{n}")
                self.mock.inject_fault("timeout", object_id=oid, applied=applied)
                self.assertEqual(self.run_cr(cr).status, "PARTIAL")
                if override is not None:
                    self.mock.objects[oid]["daily_budget"] = override
                calls = len(self.mock.calls)
                out = self.verify(cr)
                self.assertEqual(out.status, "MONITORING")
                self.assertEqual([i["status"] for i in self.items(cr)], [item_status])
                self.assertEqual(out.items[oid], {"applied": "applied", "failed": "failed", "unknown": "drift"}[item_status])
                self.assertEqual(out.verification_status, "degraded" if override else "pending")
                self.assertEqual(len(self.mock.calls), calls)
                self.assertEqual(self.row(cr)["meta_response"]["execution"]["items"][oid]["state"], "unknown")

    def test_partial_after_a_kill_switch_records_the_applied_items(self) -> None:
        for oid in ("as-1", "as-2"):
            self.mock.seed(oid, ACT, daily_budget=100)
        cr = self.scheduled([ChangeItem("adset", oid, 100, 90) for oid in ("as-1", "as-2")])
        real = self.mock.write

        def engage_after(req: Any) -> Any:
            result = real(req)
            self.env[K0] = "1"
            return result

        with umock.patch.object(self.mock, "write", engage_after):
            self.assertEqual(self.run_cr(cr).status, "PARTIAL")
        self.env.pop(K0)
        out = self.verify(cr)
        self.assertEqual((out.status, out.items), ("MONITORING", {"as-1": "match"}))
        self.assertEqual(self.row(cr)["meta_response"]["verification"]["from_status"], "PARTIAL")

    def test_failed_is_not_verified(self) -> None:
        cr = self.scheduled([ChangeItem("adset", "missing", 1, 2)], key="nf")
        self.assertEqual(self.run_cr(cr).status, "FAILED")
        self.assertEqual(self.verify(cr).outcome, "not_verifiable")

    def test_reader_error_changes_nothing(self) -> None:
        cr = self.success()

        class Broken:
            def read(self, object_id: str, field: str) -> Any:
                raise TimeoutError("reader down")

        out = self.verify(cr, reader=Broken())
        self.assertEqual((out.status, out.outcome), ("SUCCESS", "read_failed"))
        self.assertEqual(self.row(cr)["status"], "SUCCESS")


class TestCheckpoints(Base):
    def test_checkpoints_follow_the_action_window(self) -> None:
        params = resolve_policy_params(tenant_id=TENANT, documents=[])
        self.assertEqual([window_hours(c) for c in ("budget_increase", "pause_adset", "creative_rotation",
                                                    "budget_reallocate", "rename")], [24, 24, 72, 48, 24])
        self.assertEqual(checkpoint_plan({"source": "human"}, "budget_decrease", params), (6, 24))
        self.assertEqual(checkpoint_plan({"source": "agent"}, "budget_decrease", params), (6, 24, 72))
        self.assertEqual(checkpoint_plan({"source": "human"}, "budget_reallocate", params), (6, 24, 48))
        self.assertEqual(checkpoint_plan({"source": "human"}, "creative_rotation", params), (6, 24, 48, 72))
        self.assertEqual(checkpoint_plan({"source": "rollback"}, "budget_decrease", params), ())

    def test_same_checkpoint_twice_writes_one_row(self) -> None:
        cr = self.monitoring()
        first = self.checkpoint(cr, 6, stable())
        second = self.checkpoint(cr, 6, worse())
        self.assertEqual((first.verdict, first.replayed, second.verdict, second.replayed),
                         ("stable", False, "stable", True))
        self.assertEqual(len(self.store.verifications), 1)
        row = self.store.verifications[0]
        self.assertEqual((row["checkpoint_hours"], row["metrics_before"]["results_per_day"], row["verdict"]),
                         (6, 100, "stable"))

    def test_missing_data_is_insufficient(self) -> None:
        cr = self.monitoring()
        out = self.checkpoint(cr, 6)
        self.assertEqual((out.verdict, out.reason, out.rollback_candidate), ("insufficient_data", "metrics_missing", False))

    def test_stable_window_end_verifies_and_releases_the_lock(self) -> None:
        cr = self.monitoring(source="human")
        self.assertEqual(self.checkpoint(cr, 6, stable()).status, "MONITORING")
        out = self.checkpoint(cr, 24, stable())
        self.assertEqual((out.status, out.verification_status, out.states), ("VERIFIED", "verified", ("VERIFIED",)))
        self.assertEqual((self.row(cr)["status"], self.locks(cr)), ("VERIFIED", []))

    def test_window_end_without_data_verifies_but_keeps_pending(self) -> None:
        cr = self.monitoring(source="human")
        self.checkpoint(cr, 6)
        out = self.checkpoint(cr, 24)
        self.assertEqual((out.status, out.verification_status), ("VERIFIED", "pending"))
        self.assertEqual(self.row(cr)["meta_response"]["verification"]["verified_note"]["verification_status_kept"],
                         "pending")


class TestDriftAndWorsened(Base):
    def test_manual_edit_is_noisy_and_degraded_without_rollback(self) -> None:
        cr = self.monitoring()
        self.mock.objects["as-1"]["daily_budget"] = 300
        out = self.checkpoint(cr, 6, worse())
        self.assertEqual((out.verdict, out.verification_status, out.rollback_candidate, out.rollback_suggested),
                         ("noisy", "degraded", False, False))

    def test_object_gone_is_a_readback_mismatch(self) -> None:
        cr = self.monitoring()
        del self.mock.objects["as-1"]
        self.assertEqual(self.checkpoint(cr, 6, stable()).verdict, "readback_mismatch")

    def test_worsened_agent_change_is_a_candidate_and_human_change_only_suggested(self) -> None:
        agent = self.monitoring(oid="as-a")
        out = self.checkpoint(agent, 6, worse())
        self.assertEqual((out.verdict, out.rollback_candidate, out.rollback_suggested), ("worsened", True, False))
        human = self.monitoring(oid="as-h", source="human")
        out = self.checkpoint(human, 6, worse())
        self.assertEqual((out.rollback_candidate, out.rollback_suggested, out.status), (False, True, "MONITORING"))
        self.assertEqual(self.row(human)["meta_response"]["verification"]["rollback_suggested"]["why"],
                         "human_approved_change")
        signed = self.monitoring(oid="as-s")
        self.store.approvals.append({"id": "sig-1", "tenant_id": TENANT, "cr_id": signed, "approver_id": "p1",
                                     "role": "approver", "decision": "approve", "comment": None,
                                     "decided_at": self.clock()})
        self.assertTrue(self.checkpoint(signed, 6, worse()).rollback_suggested)

    def test_a_suggested_rollback_keeps_the_cr_monitoring_at_window_end(self) -> None:
        cr = self.monitoring(source="human")
        self.checkpoint(cr, 6, worse())
        self.assertEqual(self.checkpoint(cr, 24, stable()).status, "MONITORING")
        self.assertTrue(self.locks(cr))


class TestCb11(Base):
    def setUp(self) -> None:
        super().setUp()
        self.breakers = InMemoryCircuitBreakerStore(clock=self.clock)
        self.breakers_on = True

    def policy(self) -> None:
        self.store.policies.append((TENANT, PolicyDocument(id="pol-wl", scope="tenant", scope_id=TENANT, version=1,
                                                           document=CB11_PARAMS)))

    def judged(self, oid: str, metrics: Any, *, drift: bool = False) -> Any:
        self.clock.advance(minutes=5)
        cr = self.monitoring(oid=oid)  # executed with breakers off: the executor holds a CR when the flag is on
        if drift:
            self.mock.objects[oid]["daily_budget"] = 999
        if self.breakers_on:
            self.env[BREAKERS] = "1"
        try:
            return self.checkpoint(cr, 72, metrics, breaker_store=self.breakers)
        finally:
            self.env.pop(BREAKERS, None)

    def cb11_row(self) -> Any:
        return self.breakers.get_breaker(TENANT, scope="ad_account", scope_id=ACT, breaker_code="CB-11")

    def test_two_worsened_agent_changes_open_cb11(self) -> None:
        self.policy()
        first = self.judged("as-1", worse())
        self.assertEqual((first.cb11["worsened"], first.cb11["breaker"]["consecutive_worsening"]), (True, 1))
        self.assertIsNone(self.cb11_row())
        second = self.judged("as-2", worse())
        self.assertEqual(second.cb11["breaker"], {"consecutive_worsening": 2, "needed": 2, "should_open": True,
                                                  "opened": True, "changed": True})
        self.assertEqual(self.cb11_row().state, "open")

    def test_worsened_then_stable_does_not_open(self) -> None:
        self.policy()
        self.judged("as-1", worse())
        out = self.judged("as-2", stable())
        self.assertIs(out.cb11["worsened"], False)
        self.assertIsNone(self.cb11_row())

    def test_noisy_change_is_skipped_without_breaking_the_chain(self) -> None:
        self.policy()
        self.judged("as-1", worse())
        noisy = self.judged("as-2", worse(), drift=True)
        self.assertEqual((noisy.verdict, noisy.cb11["worsened"], noisy.cb11["reason"]), ("noisy", None, "noisy"))
        self.assertIsNone(self.cb11_row())
        third = self.judged("as-3", worse())
        self.assertEqual(third.cb11["breaker"]["consecutive_worsening"], 2)
        self.assertEqual(self.cb11_row().state, "open")

    def test_null_threshold_or_min_results_draws_no_conclusion(self) -> None:
        for n, document in enumerate(({}, {"write_lock.worsen_threshold_pct": 20}, {"write_lock.min_results": 10})):
            with self.subTest(document=document):
                self.store.policies[:] = [(TENANT, PolicyDocument(id=f"p{n}", scope="tenant", scope_id=TENANT,
                                                                  version=1, document=document))] if document else []
                out = self.judged(f"as-n{n}", worse())
                self.assertEqual((out.cb11["worsened"], out.cb11["reason"]), (None, "param_missing"))
                self.assertNotIn("breaker", out.cb11)
        self.assertIsNone(self.cb11_row())

    def test_breakers_off_records_would_open(self) -> None:
        self.policy()
        self.breakers_on = False
        self.judged("as-1", worse())
        out = self.judged("as-2", worse())
        self.assertEqual((out.cb11["breaker"]["opened"], out.cb11["breaker"]["why"]),
                         (False, "breakers_disabled_would_open"))
        self.assertIsNone(self.cb11_row())

    def test_chain_counting(self) -> None:
        k = "budget_decrease"
        self.assertEqual(cb11_chain([{"kind": k, "worsened": True}, {"kind": k, "worsened": None},
                                     {"kind": "pause_adset", "worsened": False}, {"kind": k, "worsened": True}], k), 2)
        self.assertEqual(cb11_chain([{"kind": k, "worsened": True}, {"kind": k, "worsened": False},
                                     {"kind": k, "worsened": True}], k), 1)


class TestMergeAndPass(Base):
    def test_meta_response_keys_are_kept(self) -> None:
        cr = self.success()
        meta = self.row(cr)["meta_response"]
        meta["cr_edits"] = [{"by": "p1"}]
        meta["kill_switch_halt"] = {"level": "K1"}
        self.verify(cr)
        self.checkpoint(cr, 6, stable())
        meta = self.row(cr)["meta_response"]
        self.assertEqual((meta["cr_edits"], meta["kill_switch_halt"]), ([{"by": "p1"}], {"level": "K1"}))
        self.assertEqual(meta["execution"]["outcome"], "success")
        self.assertEqual(meta["verification"]["checkpoints"]["6"]["verdict"], "stable")
        self.assertEqual(meta["verification"]["readback"]["as-1"]["result"], "match")

    def test_pass_reads_back_then_runs_due_checkpoints(self) -> None:
        cr = self.success(source="human")
        first = run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, environ=self.env, now=self.clock())
        self.assertEqual([v.status for v in first.verified], ["MONITORING"])
        self.assertEqual(first.checkpoints, [])
        self.clock.advance(hours=6)
        run_executor_pass(self.repo, tenant_id=TENANT, gate=self.gate, environ=self.env, now=self.clock())
        self.assertEqual(sum(t.status == "pending" for t in self.verify_timers(cr).values()), 2)  # executor leaves them
        metrics = lambda row, h: stable()  # noqa: E731
        second = run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, metrics=metrics, environ=self.env,
                                 now=self.clock())
        self.assertEqual([(c.checkpoint_hours, c.verdict) for c in second.checkpoints], [(6, "stable")])
        self.assertEqual([t.kind for t in second.timers], [TIMER_VERIFY_CHECKPOINT])
        self.clock.advance(hours=18)
        third = run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, metrics=metrics, environ=self.env,
                                now=self.clock())
        self.assertEqual([(c.checkpoint_hours, c.status) for c in third.checkpoints], [(24, "VERIFIED")])
        self.assertEqual(run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, metrics=metrics,
                                         environ=self.env, now=self.clock()).checkpoints, [])

    def test_due_checkpoint_without_its_timer_still_runs(self) -> None:
        cr = self.monitoring(source="human")
        for timer in list(self.store.workflow.timers.values()):
            if timer.kind == TIMER_VERIFY_CHECKPOINT:
                self.repo.store.workflow.timers.pop(timer.timer_id)
        self.clock.advance(hours=7)
        out = run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, environ=self.env, now=self.clock())
        self.assertEqual([(c.cr_id, c.checkpoint_hours) for c in out.checkpoints], [(cr, 6)])

    def test_mock_reader_reads_the_mock_only(self) -> None:
        self.mock.seed("as-9", ACT, daily_budget=5)
        self.assertEqual(MockReader(self.mock).read("as-9", "daily_budget"), (True, 5))
        self.assertEqual(MockReader(self.mock).read("nope", "daily_budget"), (False, None))


if __name__ == "__main__":
    unittest.main()
