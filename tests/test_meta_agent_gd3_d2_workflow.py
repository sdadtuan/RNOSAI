"""GĐ3 D2: WorkflowPort state keyed by tenant, and the per-tenant worker pass (decision #2 after D1)."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any

from ptt_meta.meta_write_mock import FakeClock
from ptt_meta.workflow_port import (
    CLAIM_JOB_SQL,
    COMPLETE_JOB_SQL,
    DUE_TIMERS_SQL,
    ENQUEUE_JOB_SQL,
    FAIL_JOB_SQL,
    FIND_JOB_SQL,
    JOB_DEAD,
    REAP_DEAD_JOBS_SQL,
    SET_TENANT_SQL,
    InMemoryWorkflowAdapter,
    InMemoryWorkflowStore,
    PostgresWorkflowAdapter,
    WorkflowConflict,
    WorkflowError,
    WorkflowIdempotencyConflict,
    WorkflowNotFound,
)
from ptt_meta.workflow_worker import ACTIVE_TENANTS_SQL, run_worker_pass_per_tenant

TA = "00000000-0000-4000-8000-0000000000a1"
TB = "00000000-0000-4000-8000-0000000000b1"
START = datetime(2026, 12, 19, 8, 0, tzinfo=timezone.utc)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(START)
        self.store = InMemoryWorkflowStore()
        self.port = InMemoryWorkflowAdapter(self.store, clock=self.clock)

    def start(self, tenant: str, workflow_id: str = "cr:1") -> None:
        self.port.start(workflow_type="change_request", workflow_id=workflow_id, tenant_id=tenant,
                        initial_state="DRAFT", idempotency_key="start")


class TestTenantScopedState(Base):
    def test_two_tenants_share_a_workflow_id(self) -> None:
        self.start(TA)
        self.start(TB)
        self.port.transition(tenant_id=TA, workflow_id="cr:1", from_state="DRAFT", to_state="POLICY_CHECK",
                             idempotency_key="go", actor_id="u1", reason="submit")
        self.assertEqual(self.port.current_state("cr:1", tenant_id=TA), "POLICY_CHECK")
        self.assertEqual(self.port.current_state("cr:1", tenant_id=TB), "DRAFT")
        self.assertEqual([s.to_state for s in self.port.history("cr:1", tenant_id=TA)], ["DRAFT", "POLICY_CHECK"])
        self.assertEqual([s.to_state for s in self.port.history("cr:1", tenant_id=TB)], ["DRAFT"])
        step = self.port.history("cr:1", tenant_id=TA)[-1]
        self.assertEqual((step.tenant_id, step.actor_id, step.reason), (TA, "u1", "submit"))
        with self.assertRaises(WorkflowConflict):
            self.port.start(workflow_type="change_request", workflow_id="cr:1", tenant_id=TA,
                            initial_state="DRAFT", idempotency_key="start-again")

    def test_without_tenant_only_an_unambiguous_workflow_resolves(self) -> None:
        self.start(TA, "cr:only-a")
        self.assertEqual(self.port.current_state("cr:only-a"), "DRAFT")
        self.port.transition(workflow_id="cr:only-a", from_state="DRAFT", to_state="POLICY_CHECK", idempotency_key="go")
        self.assertEqual(self.port.current_state("cr:only-a", tenant_id=TA), "POLICY_CHECK")
        self.start(TA)
        self.start(TB)
        for call in (
            lambda: self.port.current_state("cr:1"),
            lambda: self.port.history("cr:1"),
            lambda: self.port.transition(workflow_id="cr:1", from_state="DRAFT", to_state="POLICY_CHECK",
                                         idempotency_key="x"),
        ):
            with self.assertRaisesRegex(WorkflowError, "pass tenant_id"):
                call()
        with self.assertRaises(WorkflowNotFound):
            self.port.current_state("cr:none")
        with self.assertRaises(WorkflowNotFound):
            self.port.current_state("cr:only-a", tenant_id=TB)

    def test_replayed_key_with_other_states_is_a_conflict(self) -> None:
        self.start(TA)
        first = self.port.transition(tenant_id=TA, workflow_id="cr:1", from_state="DRAFT", to_state="POLICY_CHECK",
                                     idempotency_key="k")
        self.assertIs(
            self.port.transition(tenant_id=TA, workflow_id="cr:1", from_state="DRAFT", to_state="POLICY_CHECK",
                                 idempotency_key="k"),
            first,
        )
        with self.assertRaises(WorkflowIdempotencyConflict):
            self.port.transition(tenant_id=TA, workflow_id="cr:1", from_state="POLICY_CHECK",
                                 to_state="PENDING_APPROVAL", idempotency_key="k")
        with self.assertRaises(WorkflowIdempotencyConflict):
            self.port.start(workflow_type="change_request", workflow_id="cr:1", tenant_id=TA,
                            initial_state="POLICY_CHECK", idempotency_key="start")
        self.assertEqual(self.port.current_state("cr:1", tenant_id=TA), "POLICY_CHECK")
        self.assertEqual(len(self.port.history("cr:1", tenant_id=TA)), 2)

    def test_claim_complete_and_fail_respect_the_tenant(self) -> None:
        a = self.port.enqueue(job_type="x", tenant_id=TA, workflow_id="cr:1", payload={}, idempotency_key="k")
        self.port.enqueue(job_type="x", tenant_id=TB, workflow_id="cr:1", payload={}, idempotency_key="k")
        claimed = self.port.claim(worker_id="w", tenant_id=TA)
        self.assertEqual((claimed.job_id, claimed.tenant_id), (a.job_id, TA))
        self.assertIsNone(self.port.claim(worker_id="w", tenant_id=TA))
        with self.assertRaises(WorkflowConflict):
            self.port.complete(a.job_id, worker_id="w", tenant_id=TB)
        with self.assertRaises(WorkflowConflict):
            self.port.fail(a.job_id, worker_id="w", error="e", tenant_id=TB)
        self.assertEqual(self.port.complete(a.job_id, worker_id="w", tenant_id=TA).status, "done")
        self.assertEqual(self.port.claim(worker_id="w", tenant_id=TB).tenant_id, TB)

    def test_enqueue_requires_non_blank_workflow_id(self) -> None:
        pg = PostgresWorkflowAdapter(lambda: self.fail("must not connect"))
        for adapter in (self.port, pg):
            for bad in (None, "", "   "):
                with self.subTest(adapter=type(adapter).__name__, bad=bad):
                    with self.assertRaisesRegex(WorkflowError, "workflow_id is required"):
                        adapter.enqueue(job_type="x", tenant_id=TA, workflow_id=bad, payload={}, idempotency_key="k")

    def test_enqueue_replays_identical_content_and_conflicts_on_any_difference(self) -> None:
        first = self.port.enqueue(
            job_type="cr_exec",
            tenant_id=TA,
            workflow_id="cr:1",
            payload={"b": 1.0, "a": [2, -0.0, True]},
            idempotency_key="job-k1",
            writes_meta=True,
            meta_call_key="call-1",
        )
        self.clock.advance(minutes=1)
        replayed = self.port.enqueue(
            job_type="cr_exec",
            tenant_id=TA,
            workflow_id="cr:1",
            payload={"a": [2.0, 0, True], "b": 1},
            idempotency_key="job-k1",
            writes_meta=True,
            meta_call_key="call-1",
        )
        self.assertEqual(replayed.job_id, first.job_id)
        for diff in (
            {"job_type": "other"},
            {"workflow_id": "cr:2"},
            {"payload": {"b": 1, "a": [3, 0, True]}},
            {"writes_meta": False, "meta_call_key": None},
            {"meta_call_key": "call-2"},
        ):
            base = dict(
                job_type="cr_exec",
                tenant_id=TA,
                workflow_id="cr:1",
                payload={"b": 1, "a": [2, 0, True]},
                idempotency_key="job-k1",
                writes_meta=True,
                meta_call_key="call-1",
            )
            base.update(diff)
            with self.subTest(diff=diff), self.assertRaises(WorkflowIdempotencyConflict):
                self.port.enqueue(**base)

    def test_expired_lease_cannot_complete_or_fail_and_is_reclaimed_or_reaped(self) -> None:
        self.assertIn("locked_until > NOW()", COMPLETE_JOB_SQL)
        self.assertIn("locked_until > NOW()", FAIL_JOB_SQL)
        j1 = self.port.enqueue(
            job_type="x", tenant_id=TA, workflow_id="cr:1", payload={}, idempotency_key="k1", max_attempts=2
        )
        self.port.claim(worker_id="w1", lease=timedelta(minutes=5), tenant_id=TA)
        self.clock.advance(minutes=5)
        with self.assertRaises(WorkflowConflict):
            self.port.complete(j1.job_id, worker_id="w1", tenant_id=TA)
        with self.assertRaises(WorkflowConflict):
            self.port.fail(j1.job_id, worker_id="w1", error="late", tenant_id=TA)
        # Still running until claimed again by w2, then reaped on last attempt expiry.
        self.assertEqual(self.store.jobs[j1.job_id].status, "running")
        second = self.port.claim(worker_id="w2", lease=timedelta(minutes=5), tenant_id=TA)
        self.assertEqual((second.job_id, second.attempts, second.locked_by), (j1.job_id, 2, "w2"))
        self.clock.advance(minutes=5)
        with self.assertRaises(WorkflowConflict):
            self.port.complete(j1.job_id, worker_id="w2", tenant_id=TA)
        self.assertIsNone(self.port.claim(worker_id="w3", tenant_id=TA))
        self.assertEqual(self.store.jobs[j1.job_id].status, JOB_DEAD)


class FakeCursor:
    def __init__(self, conn: "FakeConn") -> None:
        self.conn = conn
        self.description: list[tuple[str]] | None = None
        self._rows: list[tuple[Any, ...]] = []

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *_: Any) -> None:
        return None

    def execute(self, sql: str, params: Any = None) -> None:
        self.conn.log.append((sql, params))
        self.description, self._rows = None, []
        if sql == ACTIVE_TENANTS_SQL:
            self.description, self._rows = [("id",)], [(t,) for t in self.conn.tenants]
        elif sql == SET_TENANT_SQL:
            self.conn.tenant = params["tenant_id"]
        elif sql == CLAIM_JOB_SQL:
            if self.conn.tenant in self.conn.broken:
                raise RuntimeError("boom")
            job = self.conn.jobs.get(self.conn.tenant)
            if job:
                cols = ("id", "job_type", "tenant_id", "workflow_id", "payload", "idempotency_key", "run_at",
                        "meta_call_key", "writes_meta", "status", "attempts", "max_attempts", "locked_by",
                        "locked_until", "last_error")
                self.description = [(c,) for c in cols]
                self._rows = [(job, "x", self.conn.tenant, None, {}, "k", START, None, False, "running", 1, 5,
                               params["worker_id"], START, None)]
        elif sql == DUE_TIMERS_SQL:
            self.description, self._rows = [("id",)], [(f"timer-{self.conn.tenant}",)]

    def fetchall(self) -> list[tuple[Any, ...]]:
        return self._rows


class FakeConn:
    def __init__(self, shared: "Shared") -> None:
        self.shared = shared
        self.tenants, self.jobs, self.broken = shared.tenants, shared.jobs, shared.broken
        self.log = shared.log
        self.tenant: str | None = None

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        self.log.append(("COMMIT", self.tenant))

    def rollback(self) -> None:
        self.log.append(("ROLLBACK", self.tenant))

    def close(self) -> None:
        self.shared.closed += 1


class Shared:
    def __init__(self, tenants: list[str], jobs: dict[str, str], broken: set[str]) -> None:
        self.tenants, self.jobs, self.broken = tenants, jobs, broken
        self.log: list[tuple[str, Any]] = []
        self.opened = self.closed = 0

    def connect(self) -> FakeConn:
        self.opened += 1
        return FakeConn(self)


class TestWorkerPassPerTenant(unittest.TestCase):
    def test_each_tenant_runs_reap_claim_timers_in_its_own_transaction(self) -> None:
        tenants = ["t1", "t2", "t3"]
        shared = Shared(tenants, {"t1": "job-1", "t3": "job-3"}, broken={"t2"})
        result = run_worker_pass_per_tenant(shared.connect, worker_id="w1")
        self.assertEqual([(t, j.job_id) for t, j in result.jobs], [("t1", "job-1"), ("t3", "job-3")])
        self.assertEqual(result.due_timers, [("t1", {"id": "timer-t1"}), ("t3", {"id": "timer-t3"})])
        self.assertEqual([t for t, _ in result.errors], ["t2"])
        self.assertIn("boom", result.errors[0][1])
        sql = [s for s, _ in shared.log]
        self.assertEqual(sql[0], ACTIVE_TENANTS_SQL)
        for tenant in tenants:
            i = shared.log.index((SET_TENANT_SQL, {"tenant_id": tenant}))
            self.assertEqual(sql[i + 1], REAP_DEAD_JOBS_SQL)
            self.assertEqual(sql[i + 2], CLAIM_JOB_SQL)
        self.assertIn(("ROLLBACK", "t2"), shared.log)
        self.assertNotIn(("COMMIT", "t2"), shared.log)
        self.assertIn(("COMMIT", "t1"), shared.log)
        self.assertIn(("COMMIT", "t3"), shared.log)
        self.assertEqual(shared.opened, shared.closed)

    def test_explicit_tenant_list_skips_the_tenants_query(self) -> None:
        shared = Shared(["ignored"], {"t9": "job-9"}, broken=set())
        result = run_worker_pass_per_tenant(shared.connect, worker_id="w", tenants=["t9"], job_types=["x"])
        self.assertEqual([t for t, _ in result.jobs], ["t9"])
        self.assertNotIn(ACTIVE_TENANTS_SQL, [s for s, _ in shared.log])
        claim = next(p for s, p in shared.log if s == CLAIM_JOB_SQL)
        self.assertEqual(claim["job_types"], ["x"])

    def test_postgres_adapter_never_runs_without_a_tenant(self) -> None:
        adapter = PostgresWorkflowAdapter(lambda: self.fail("must not connect"))
        for call in (
            lambda: adapter.transition(workflow_id="cr:1", from_state="DRAFT", to_state="POLICY_CHECK",
                                       idempotency_key="k"),
            lambda: adapter.history("cr:1"),
            lambda: adapter.complete("j", worker_id="w"),
            lambda: adapter.fail("j", worker_id="w", error="e"),
        ):
            with self.assertRaises(WorkflowError):
                call()

    def test_postgres_adapter_enqueue_conflict_and_expired_lease(self) -> None:
        cols = (
            "id", "job_type", "tenant_id", "workflow_id", "payload", "idempotency_key", "run_at",
            "meta_call_key", "writes_meta", "status", "attempts", "max_attempts", "locked_by",
            "locked_until", "last_error",
        )
        stored = (
            "job-pg-1", "cr_exec", TA, "cr:1", {"a": [2, 0, True], "b": 1}, "k1", START,
            "call-1", True, "pending", 0, 5, None, None, None,
        )

        class PgJobCursor:
            def __init__(self) -> None:
                self.description: Any = None
                self._rows: list[Any] = []

            def __enter__(self) -> "PgJobCursor":
                return self

            def __exit__(self, *_: Any) -> None:
                return None

            def execute(self, sql: str, params: Any = None) -> None:
                self.description, self._rows = None, []
                if sql == ENQUEUE_JOB_SQL:
                    self.description = [(c,) for c in cols]
                    self._rows = []  # ON CONFLICT DO NOTHING -> existing row
                elif sql == FIND_JOB_SQL:
                    self.description = [(c,) for c in cols]
                    self._rows = [stored]
                elif sql in (COMPLETE_JOB_SQL, FAIL_JOB_SQL):
                    assert "locked_until > NOW()" in sql
                    self.description = [(c,) for c in cols]
                    self._rows = []  # lease expired -> 0 rows updated

            def fetchall(self) -> list[Any]:
                return self._rows

        class PgJobConn:
            def cursor(self) -> PgJobCursor:
                return PgJobCursor()

            def commit(self) -> None:
                pass

            def rollback(self) -> None:
                pass

            def close(self) -> None:
                pass

        adapter = PostgresWorkflowAdapter(PgJobConn)
        same = adapter.enqueue(
            job_type="cr_exec", tenant_id=TA, workflow_id="cr:1",
            payload={"b": 1.0, "a": [2.0, -0.0, True]}, idempotency_key="k1",
            writes_meta=True, meta_call_key="call-1",
        )
        self.assertEqual(same.job_id, "job-pg-1")
        for diff in (
            {"job_type": "other"},
            {"workflow_id": "cr:2"},
            {"payload": {"a": [99], "b": 1}},
            {"writes_meta": False, "meta_call_key": None},
            {"meta_call_key": "call-2"},
        ):
            base = dict(
                job_type="cr_exec", tenant_id=TA, workflow_id="cr:1",
                payload={"a": [2, 0, True], "b": 1}, idempotency_key="k1",
                writes_meta=True, meta_call_key="call-1",
            )
            base.update(diff)
            with self.subTest(diff=diff), self.assertRaises(WorkflowIdempotencyConflict):
                adapter.enqueue(**base)
        with self.assertRaises(WorkflowConflict):
            adapter.complete("job-pg-1", worker_id="w1", tenant_id=TA)
        with self.assertRaises(WorkflowConflict):
            adapter.fail("job-pg-1", worker_id="w1", error="late", tenant_id=TA)


if __name__ == "__main__":
    unittest.main()
