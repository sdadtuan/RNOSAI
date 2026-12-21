"""S2-2 (no DB): S2-1b currency / timezone from the ad account at policy check, the executor reading the stored stub
value (AC-9), the quota shared through the stored stub writes, and the GĐ3 worker pass (flags, K0, lock, tenant
isolation, life cycle to VERIFIED / ROLLED_BACK / EXPIRED). In memory, FakeClock, MetaWriteMock.
No DB, no network, no model, no Meta. meta_api_calls persistence is patched out (it would open its own connection)."""
from __future__ import annotations

import json
import logging
import os
import unittest
import uuid
from contextlib import contextmanager
from datetime import timedelta
from typing import Any, Iterator
from unittest import mock as umock

import tests.test_meta_agent_gd3_d13_api as d13api
from ptt_meta import gd3_worker
from ptt_meta.agent_flags import CATALOG, GD3_STUB_RUNTIME, GD3_WORKER, gd3_flag_names, gd3_worker_enabled
from ptt_meta.audit_stub import ListAuditSink, get_audit_sink, set_audit_sink
from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_api_runtime import UNREADABLE_POINTS, SharedQuotaLedger, StubQuotaSource, stub_write_gate
from ptt_meta.cr_server_inputs import fill_account_locale, run_policy_check_server
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request
from ptt_meta.executor import E_STUB_READ_FAILED, _mock_of, execute_change_request
from ptt_meta.write_gateway import E_QUOTA_EXHAUSTED, WRITE_POINTS, QuotaLedger
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, HCM, OTHER, TENANT, fresh
from tests.meta_agent_net_guard import block_outbound_network

STUB = "PTT_META_CAMPAIGN_WRITE_STUB"
K0 = "PTT_META_AGENT_KILL_K0"
WORKER_ENV = {GD3_STUB_RUNTIME: "1", GD3_WORKER: "1"}
NIGHT_HOURS = 14  # DAY (13:00 in Ho Chi Minh) + 14 h = 03:00, inside the blackout


@contextmanager
def free_lock() -> Iterator[bool]:
    yield True


class Base(d13api.ApiBase):
    def setUp(self) -> None:
        super().setUp()
        guard = block_outbound_network()
        guard.__enter__()
        self.addCleanup(guard.__exit__, None, None, None)
        persist = umock.patch("ptt_meta.write_gateway._persist", side_effect=AssertionError("no meta_api_calls"))
        persist.start()
        self.addCleanup(persist.stop)
        env = umock.patch.dict(os.environ, {STUB: "1"})
        env.start()
        self.addCleanup(env.stop)
        for name in ("DATABASE_URL", "PTT_DATABASE_URL"):
            os.environ.pop(name, None)
        self.env.update(WORKER_ENV)

    def account(self, tenant: str = TENANT, client: str = CLIENT, account: str = ACT, **kw: Any) -> None:
        row = {"channel": "meta", "status": "active", "currency": "VND", "timezone_name": HCM}
        row.update(kw)
        self.store.accounts[(tenant, client, account)] = row

    def draft(self, oid: str = "as-1", **kw: Any) -> str:
        """A budget CR as Nest makes it from a recommendation: human source, no currency, no timezone."""
        kw.setdefault("currency", None)
        return self.create([ChangeItem("adset", oid, 100, 95)], source="human", submitted_by="m1", tz=kw.pop("tz", None),
                           recommendation_id=str(uuid.uuid4()), key=kw.pop("key", uuid.uuid4().hex[:8]), **kw)

    def stub_gate(self, **kw: Any) -> Any:
        return stub_write_gate(self.env, kill_switch_store=self.ks, breaker_store=self.cb, repo=self.repo,
                               clock=self.clock, persist_calls=False, **kw)

    def run_worker(self, **kw: Any) -> gd3_worker.WorkerRun:
        kw.setdefault("tenants", lambda: [TENANT])
        kw.setdefault("lock", free_lock)
        return gd3_worker.run_once(self.repo, environ=kw.pop("environ", self.env), kill_store=self.ks,
                                   breaker_store=self.cb, clock=self.clock, **kw)

    def snapshot(self) -> Any:
        return json.dumps({"rows": {str(k): v for k, v in self.store.rows.items()}, "items": self.store.items,
                           "locks": {str(k): v for k, v in self.store.locks.items()},
                           "steps": len(self.store.workflow.steps)}, sort_keys=True, default=str)

    def stores(self) -> dict[str, Any]:
        return {"kill_switch_store": self.ks, "breaker_store": self.cb, "write_gate": self.gate}

    def approve(self, cr: str) -> str:
        stores = self.stores()
        for signer in ("p1", "a1", "a2"):
            if self.row(cr)["status"] != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=signer, action={},
                                       context=fresh(), environ=self.env, now=self.clock(), stores=stores)
            except CrApprovalError:
                continue
        return self.row(cr)["status"]


class TestWorkerFlag(unittest.TestCase):
    def test_new_flag_is_off_by_default_and_outside_the_gd3_catalog(self) -> None:
        self.assertFalse(gd3_worker_enabled({}))
        for raw in ("0", "", "off", "2"):
            self.assertFalse(gd3_worker_enabled({GD3_WORKER: raw}), raw)
        self.assertTrue(gd3_worker_enabled({GD3_WORKER: " On "}))
        self.assertNotIn(GD3_WORKER, [f.name for f in CATALOG])
        self.assertEqual(len(gd3_flag_names()), 16)

    def test_worker_needs_its_flag_and_the_stub_runtime(self) -> None:
        cases = [({}, "1", False), ({GD3_WORKER: "1"}, "1", False), ({GD3_STUB_RUNTIME: "1"}, "1", False),
                 (WORKER_ENV, "0", False), (WORKER_ENV, "1", True)]
        for env, stub, expected in cases:
            with self.subTest(env=env, stub=stub), umock.patch.dict(os.environ, {STUB: stub}):
                self.assertEqual(gd3_worker.worker_enabled(env), expected)

    def test_main_disabled_exits_zero_without_a_connection(self) -> None:
        with umock.patch.dict(os.environ, {STUB: "1"}), umock.patch("psycopg2.connect", side_effect=AssertionError), \
                self.assertLogs("ptt_meta.gd3_worker", logging.INFO) as logs:
            os.environ.pop(GD3_WORKER, None)
            self.assertEqual(gd3_worker.main(["--once"]), 0)
        self.assertEqual(json.loads(logs.records[0].getMessage())["event"], "disabled")

    def test_persist_target_needs_an_explicit_database_url(self) -> None:
        with umock.patch.dict(os.environ, {}, clear=False):
            for name in ("DATABASE_URL", "PTT_DATABASE_URL"):
                os.environ.pop(name, None)
            self.assertFalse(gd3_worker.persist_target())
            os.environ["DATABASE_URL"] = "postgresql://x@127.0.0.1:1/x_test"
            self.assertTrue(gd3_worker.persist_target())


class TestAccountLocale(Base):
    def check(self, cr: str) -> Any:
        return run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=fresh(), actor_id="m1",
                                       stores=self.stores(), environ=self.env, now=self.clock())

    def test_filled_from_the_account_then_pending_approval(self) -> None:
        self.account()
        cr = self.draft()
        self.assertEqual(self.check(cr).states[-1], "PENDING_APPROVAL")
        self.assertEqual((self.row(cr)["currency"], self.row(cr)["account_timezone"]), ("VND", HCM))

    def test_no_account_stays_fail_closed(self) -> None:
        cr = self.draft()
        self.assertEqual(self.check(cr).states[-1], "REJECTED_BY_POLICY")
        self.assertEqual((self.row(cr)["currency"], self.row(cr)["account_timezone"]), (None, None))

    def test_account_without_currency_or_with_a_bad_one_is_not_guessed(self) -> None:
        for currency in (None, "", "VN", "dong"):
            with self.subTest(currency=currency):
                self.account(currency=currency)
                cr = self.draft()
                self.assertEqual(self.check(cr).states[-1], "REJECTED_BY_POLICY")
                self.assertIsNone(self.row(cr)["currency"])
                self.assertEqual(self.row(cr)["account_timezone"], HCM)

    def test_other_tenant_other_client_inactive_or_not_meta_is_not_used(self) -> None:
        for key, extra in (((OTHER, CLIENT, ACT), {}), ((TENANT, d13api.OTHER_CLIENT, ACT), {}),
                           ((TENANT, CLIENT, ACT), {"status": "disconnected"}),
                           ((TENANT, CLIENT, ACT), {"channel": "google"})):
            with self.subTest(key=key, extra=extra):
                self.store.accounts.clear()
                self.account(*key, **extra)
                cr = self.draft()
                self.assertEqual(self.check(cr).states[-1], "REJECTED_BY_POLICY")
                self.assertIsNone(self.row(cr)["currency"])

    def test_values_already_set_are_not_overwritten(self) -> None:
        self.account(currency="USD", timezone_name="America/Los_Angeles")
        cr = self.draft(currency="VND")
        self.check(cr)
        self.assertEqual((self.row(cr)["currency"], self.row(cr)["account_timezone"]), ("VND", "America/Los_Angeles"))
        both = self.draft("as-2", currency="VND", tz=HCM)
        self.check(both)
        self.assertEqual((self.row(both)["currency"], self.row(both)["account_timezone"]), ("VND", HCM))

    def test_only_a_draft_is_filled(self) -> None:
        self.account()
        cr = self.draft()
        row = dict(self.row(cr), status="PENDING_APPROVAL")
        with self.repo.unit(TENANT) as unit:
            self.assertEqual(fill_account_locale(unit, row), row)
        self.assertIsNone(self.row(cr)["currency"])


class TestExecutorStubState(Base):
    def scheduled_cr(self, old: int = 100, new: int = 95, oid: str = "as-1") -> str:
        cr = self.create([ChangeItem("adset", oid, old, new)], key=uuid.uuid4().hex[:8])
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        return cr

    def execute(self, cr: str, gate: Any, env: Any = None) -> Any:
        return execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=gate, fresh_facts=fresh(),
                                      environ=env or self.env, now=self.clock())

    def release(self, cr: str) -> None:
        for key in [k for k, v in self.store.locks.items() if v == cr]:
            del self.store.locks[key]

    def test_no_stored_value_keeps_the_current_behaviour(self) -> None:
        gate = self.stub_gate()
        cr = self.scheduled_cr()
        self.assertEqual(self.execute(cr, gate).status, "SUCCESS")
        self.assertEqual(_mock_of(gate).objects["as-1"]["daily_budget"], 95)

    def test_a_fresh_gate_sees_the_value_written_by_another(self) -> None:
        first = self.scheduled_cr()
        self.assertEqual(self.execute(first, self.stub_gate()).status, "SUCCESS")
        self.release(first)
        self.clock.advance(minutes=1)
        stale = self.scheduled_cr(old=100, new=90)  # expects 100; the stored stub value is 95
        gate = self.stub_gate()
        self.assertEqual(self.execute(stale, gate).status, "DRAFT")
        self.assertEqual([c for c in _mock_of(gate).calls if c[2].ok], [])
        self.release(stale)
        current = self.scheduled_cr(old=95, new=90)
        self.assertEqual(self.execute(current, self.stub_gate()).status, "SUCCESS")

    def test_read_error_fails_closed_without_a_write(self) -> None:
        cr = self.scheduled_cr()
        gate = self.stub_gate()
        with umock.patch("ptt_meta.cr_api_runtime.TenantStubReader.read", side_effect=RuntimeError("db down")):
            result = self.execute(cr, gate)
        self.assertNotIn(result.status, ("SUCCESS", "PARTIAL"))
        self.assertEqual(_mock_of(gate).calls, [])
        self.assertIn(E_STUB_READ_FAILED, json.dumps(self.row(cr)["meta_response"], default=str))

    def test_flag_off_does_not_read_the_database(self) -> None:
        env = {k: v for k, v in self.env.items() if k != GD3_STUB_RUNTIME}
        self.mock.seed("as-1", ACT, daily_budget=100)
        cr = self.scheduled_cr()
        with umock.patch("ptt_meta.cr_api_runtime.TenantStubReader.read", side_effect=AssertionError("read")):
            self.assertEqual(self.execute(cr, self.gate, env).status, "SUCCESS")


class TestSharedQuota(Base):
    def test_two_gates_see_the_same_level_and_tenants_are_apart(self) -> None:
        first, second = self.stub_gate(), self.stub_gate()
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)], key="q1")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=first, fresh_facts=fresh(),
                               environ=self.env, now=self.clock())
        used = [g.precheck_slot(TENANT, ACT, None)[2] for g in (first, second)]
        self.assertEqual(used, [WRITE_POINTS, WRITE_POINTS])
        self.assertEqual(second.precheck_slot(OTHER, ACT, None)[2], 0)
        self.assertEqual(second.precheck_slot(TENANT, "act_other", None)[2], 0)
        self.clock.advance(seconds=301)
        self.assertEqual(second.precheck_slot(TENANT, ACT, None)[2], 0)

    def test_larger_of_own_and_stored_not_the_sum(self) -> None:
        ledger = SharedQuotaLedger(lambda key, now, window: [(now, 6)])
        key, now = (TENANT, ACT), self.clock()
        ledger.spend(key, 3, now)
        self.assertEqual(ledger.used(key, now), 6)
        ledger.spend(key, 6, now)
        self.assertEqual(ledger.used(key, now), 9)

    def test_unreadable_store_is_an_exhausted_window(self) -> None:
        gate = self.stub_gate()
        with umock.patch.object(StubQuotaSource, "__call__", side_effect=RuntimeError("db down")):
            error, _, used, _ = gate.precheck_slot(TENANT, ACT, None)
        self.assertEqual((error, used), (E_QUOTA_EXHAUSTED, UNREADABLE_POINTS))

    def test_without_a_repository_the_ledger_is_the_plain_one(self) -> None:
        gate = stub_write_gate(self.env, kill_switch_store=self.ks, breaker_store=self.cb)
        self.assertIs(type(gate.ledger), QuotaLedger)
        self.assertEqual(gate._tier, "limited")


class TestWorkerPass(Base):
    def setUp(self) -> None:
        super().setUp()
        self.account()

    def test_life_cycle_to_verified(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.assertEqual(self.approve(cr), "SCHEDULED")
        run = self.run_worker()
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        self.assertEqual(run.outcome, "done")
        self.assertEqual([s["step"] for s in run.steps], list(gd3_worker.STEPS))
        for _ in range(12):
            if self.row(cr)["status"] != "MONITORING":
                break
            self.clock.advance(hours=24)
            self.run_worker()
        self.assertEqual(self.row(cr)["status"], "VERIFIED")

    def test_rollback_to_rolled_back(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        self.clock.advance(minutes=1)
        rb = self.request(cr, actor="m1", reader=gd3_worker_reader(self.repo), stores=self.stores()).rollback_cr_id
        self.assertEqual(self.approve(rb), "SCHEDULED")
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "ROLLED_BACK")
        self.assertEqual(self.row(rb)["status"], "VERIFIED")

    def test_overdue_approval_expires(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.clock.advance(days=8)
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "EXPIRED")

    def test_on_hold_for_a_day_expires(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        self.clock.advance(hours=NIGHT_HOURS)
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "ON_HOLD")
        self.clock.advance(hours=24)
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "EXPIRED")

    def test_flags_off_change_nothing(self) -> None:
        cr = self.draft()
        before = self.snapshot()
        for env in ({}, {GD3_STUB_RUNTIME: "1"}, {GD3_WORKER: "1"}):
            with self.subTest(env=env):
                run = self.run_worker(environ={**{k: v for k, v in self.env.items() if k not in WORKER_ENV}, **env})
                self.assertEqual(run.outcome, "disabled")
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.row(cr)["status"], "DRAFT")

    def test_k0_writes_nothing(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        before = self.snapshot()
        run = self.run_worker(environ={**self.env, K0: "1"})
        self.assertEqual((run.outcome, run.tenants, run.steps), ("k0", [], []))
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")

    def test_k0_before_a_step_stops_the_pass(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        calls = iter([False, False, False, True])
        with umock.patch("ptt_meta.gd3_worker.kill_k0_engaged", side_effect=lambda env: next(calls, True)):
            run = self.run_worker()
        self.assertEqual(run.outcome, "k0")
        self.assertEqual([s["step"] for s in run.steps], ["policy_check"])
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")

    def test_locked_by_another_worker(self) -> None:
        cr = self.draft()
        held: list[gd3_worker.WorkerRun] = []

        @contextmanager
        def shared() -> Iterator[bool]:
            got = not getattr(shared, "taken", False)
            shared.taken = True  # type: ignore[attr-defined]
            try:
                yield got
            finally:
                if got:
                    shared.taken = False  # type: ignore[attr-defined]

        def tenants() -> list[str]:
            held.append(self.run_worker(lock=shared))
            return [TENANT]

        run = self.run_worker(lock=shared, tenants=tenants)
        self.assertEqual((run.outcome, held[0].outcome, held[0].steps), ("done", "locked", []))
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_one_tenant_error_does_not_stop_the_next(self) -> None:
        cr = self.draft()
        run = self.run_worker(tenants=lambda: ["not-a-uuid", TENANT])
        self.assertEqual(run.errors, [{"tenant_id": "not-a-uuid", "code": "tenant_id_invalid"}])
        self.assertEqual(run.tenants, ["not-a-uuid", TENANT])
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_a_step_with_its_flag_off_is_skipped(self) -> None:
        env = {k: v for k, v in self.env.items() if k != d13api.ROLLBACK}
        run = self.run_worker(environ=env)
        skipped = {s["step"]: s["skipped"] for s in run.steps if "skipped" in s}
        self.assertEqual(skipped, {"verify": "verify_disabled", "rollback": "verify_disabled"})
        self.assertEqual(run.outcome, "done")

    def test_audit_carries_the_run_id_and_logs_have_no_secrets(self) -> None:
        sink = ListAuditSink()
        previous = get_audit_sink()
        set_audit_sink(sink)
        self.addCleanup(set_audit_sink, previous)
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        sink.events.clear()
        with self.assertLogs("ptt_meta.gd3_worker", logging.INFO) as logs:
            run = self.run_worker(run_id="run-s22-test")
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        self.assertTrue(sink.events)
        self.assertEqual({e.request_id for e in sink.events}, {"run-s22-test"})
        events = [json.loads(r.getMessage()) for r in logs.records]
        self.assertEqual((events[0]["event"], events[-1]["event"]), ("start", "end"))
        self.assertTrue(all(e["run_id"] == run.run_id for e in events))
        text = " ".join(r.getMessage() for r in logs.records).lower()
        for word in ("token", "secret", "password", "m1", "@"):
            self.assertNotIn(word, text)


def gd3_worker_reader(repo: Any) -> Any:
    from ptt_meta.cr_api_runtime import TenantStubReader

    return TenantStubReader(repo, TENANT)


if __name__ == "__main__":
    unittest.main()
