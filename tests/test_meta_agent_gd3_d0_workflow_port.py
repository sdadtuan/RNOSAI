"""D0: WorkflowPort contract on the in-memory adapter, and the Postgres skeleton's SQL."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.meta_write_mock import FakeClock
from ptt_meta.workflow_port import (
    APPROVAL_SLA,
    CLAIM_JOB_SQL,
    DUE_TIMERS_SQL,
    ENQUEUE_JOB_SQL,
    JOB_DEAD,
    JOB_DONE,
    JOB_FAILED,
    TIMER_CANCELLED,
    TIMER_FIRED,
    TRANSITION_SQL,
    InMemoryWorkflowAdapter,
    InMemoryWorkflowStore,
    MissingIdempotencyKey,
    PostgresWorkflowAdapter,
    WorkflowConflict,
    WorkflowError,
    WorkflowIdempotencyConflict,
    WorkflowNotFound,
    WorkflowPort,
    approval_deadline,
)

T = "00000000-0000-4000-8000-0000000000a1"
START = datetime(2026, 12, 19, 8, 0, tzinfo=timezone.utc)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(START)
        self.store = InMemoryWorkflowStore()
        self.port = InMemoryWorkflowAdapter(self.store, clock=self.clock)


class TestStateMachine(Base):
    def test_adapters_satisfy_the_protocol(self) -> None:
        self.assertIsInstance(self.port, WorkflowPort)
        self.assertIsInstance(PostgresWorkflowAdapter(lambda: None), WorkflowPort)

    def test_compare_and_set_transitions(self) -> None:
        self.port.start(workflow_type="change_request", workflow_id="cr-1", tenant_id=T, initial_state="draft",
                        idempotency_key="cr-1:start")
        self.port.transition(workflow_id="cr-1", from_state="draft", to_state="pending_approval",
                             idempotency_key="cr-1:submit")
        with self.assertRaises(WorkflowConflict):
            self.port.transition(workflow_id="cr-1", from_state="draft", to_state="cancelled",
                                 idempotency_key="cr-1:cancel")
        self.assertEqual(self.port.current_state("cr-1"), "pending_approval")
        self.assertEqual([s.to_state for s in self.port.history("cr-1")], ["draft", "pending_approval"])
        with self.assertRaises(WorkflowNotFound):
            self.port.current_state("cr-x")

    def test_replayed_transition_is_a_no_op(self) -> None:
        self.port.start(workflow_type="change_request", workflow_id="cr-1", tenant_id=T, initial_state="draft",
                        idempotency_key="s")
        first = self.port.transition(workflow_id="cr-1", from_state="draft", to_state="approved", idempotency_key="a")
        again = self.port.transition(workflow_id="cr-1", from_state="draft", to_state="approved", idempotency_key="a")
        self.assertIs(first, again)
        self.assertEqual(len(self.port.history("cr-1")), 2)
        self.assertIs(
            self.port.start(workflow_type="change_request", workflow_id="cr-1", tenant_id=T, initial_state="draft",
                            idempotency_key="s"),
            self.port.history("cr-1")[0],
        )

    def test_idempotency_key_is_required(self) -> None:
        with self.assertRaises(MissingIdempotencyKey):
            self.port.start(workflow_type="cr", workflow_id="cr-1", tenant_id=T, initial_state="draft",
                            idempotency_key=" ")


class TestJobs(Base):
    def test_enqueue_dedupes_and_meta_writes_need_meta_call_key(self) -> None:
        a = self.port.enqueue(
            job_type="cr_evaluate", tenant_id=T, workflow_id="cr-1", payload={"cr": 1}, idempotency_key="k1"
        )
        b = self.port.enqueue(
            job_type="cr_evaluate", tenant_id=T, workflow_id="cr-1", payload={"cr": 1}, idempotency_key="k1"
        )
        self.assertEqual(a.job_id, b.job_id)
        with self.assertRaises(WorkflowIdempotencyConflict):
            self.port.enqueue(
                job_type="cr_evaluate", tenant_id=T, workflow_id="cr-1", payload={"cr": 2}, idempotency_key="k1"
            )
        self.assertEqual(len(self.store.jobs), 1)
        with self.assertRaises(MissingIdempotencyKey):
            self.port.enqueue(job_type="meta_write_budget", tenant_id=T, workflow_id="cr-1", payload={},
                              idempotency_key="k2", writes_meta=True)
        job = self.port.enqueue(job_type="meta_write_budget", tenant_id=T, workflow_id="cr-1", payload={},
                                idempotency_key="k2", meta_call_key="cr-1:1", writes_meta=True)
        self.assertEqual(job.meta_call_key, "cr-1:1")

    def test_one_job_is_never_held_by_two_workers(self) -> None:
        self.port.enqueue(job_type="cr_evaluate", tenant_id=T, workflow_id="cr-1", payload={}, idempotency_key="k1")
        first = self.port.claim(worker_id="w1")
        self.assertIsNotNone(first)
        self.assertIsNone(self.port.claim(worker_id="w2"))
        with self.assertRaises(WorkflowConflict):
            self.port.complete(first.job_id, worker_id="w2")
        self.assertEqual(self.port.complete(first.job_id, worker_id="w1").status, JOB_DONE)
        self.assertIsNone(self.port.claim(worker_id="w2"))

    def test_abandoned_lease_can_be_reclaimed(self) -> None:
        self.port.enqueue(job_type="cr_evaluate", tenant_id=T, workflow_id="cr-1", payload={}, idempotency_key="k1")
        held = self.port.claim(worker_id="w1", lease=timedelta(minutes=5))
        self.clock.advance(minutes=5)
        taken = self.port.claim(worker_id="w2")
        self.assertEqual((taken.job_id, taken.attempts, taken.locked_by), (held.job_id, 2, "w2"))
        with self.assertRaises(WorkflowConflict):
            self.port.complete(held.job_id, worker_id="w1")

    def test_run_at_type_filter_retry_and_dead(self) -> None:
        self.port.enqueue(job_type="later", tenant_id=T, workflow_id="cr-1", payload={}, idempotency_key="k1",
                          run_at=START + timedelta(hours=1))
        self.port.enqueue(job_type="now", tenant_id=T, workflow_id="cr-1", payload={}, idempotency_key="k2",
                          max_attempts=2)
        self.assertIsNone(self.port.claim(worker_id="w", job_types=["later"]))
        job = self.port.claim(worker_id="w", job_types=["now"])
        failed = self.port.fail(job.job_id, worker_id="w", error="E_RATE_LIMIT", retry_at=START + timedelta(minutes=1))
        self.assertEqual(failed.status, JOB_FAILED)
        self.assertIsNone(self.port.claim(worker_id="w", job_types=["now"]))
        self.clock.advance(minutes=1)
        job = self.port.claim(worker_id="w", job_types=["now"])
        self.assertEqual(self.port.fail(job.job_id, worker_id="w", error="again").status, JOB_DEAD)
        self.assertIsNone(self.port.claim(worker_id="w", job_types=["now"]))


class TestTimers(Base):
    def test_sla_by_risk(self) -> None:
        self.assertEqual(APPROVAL_SLA["R2"], timedelta(hours=4))
        self.assertEqual(APPROVAL_SLA["R3"], timedelta(hours=24))
        self.assertEqual(APPROVAL_SLA["R4"], timedelta(hours=24))
        self.assertEqual(approval_deadline("R2", START), START + timedelta(hours=4))
        with self.assertRaises(ValueError):
            approval_deadline("R1", START)

    def test_timer_survives_a_worker_restart(self) -> None:
        deadline = approval_deadline("R3", START)
        timer = self.port.schedule_timer(workflow_id="cr-1", tenant_id=T, kind="approval_sla", run_at=deadline,
                                         deadline_at=deadline, idempotency_key="cr-1:sla")
        self.assertIs(self.port.schedule_timer(workflow_id="cr-1", tenant_id=T, kind="approval_sla",
                                               run_at=deadline, deadline_at=deadline, idempotency_key="cr-1:sla"),
                      timer)
        del self.port
        restarted = InMemoryWorkflowAdapter(self.store, clock=self.clock)
        self.clock.advance(hours=23, minutes=59)
        self.assertEqual(restarted.due_timers(), [])
        self.clock.advance(minutes=1)
        due = restarted.due_timers()
        self.assertEqual([t.timer_id for t in due], [timer.timer_id])
        self.assertEqual(restarted.fire_timer(timer.timer_id).status, TIMER_FIRED)
        self.assertEqual(restarted.fire_timer(timer.timer_id).status, TIMER_FIRED)
        self.assertEqual(restarted.due_timers(), [])

    def test_cancelled_timer_never_fires(self) -> None:
        timer = self.port.schedule_timer(workflow_id="cr-2", tenant_id=T, kind="approval_sla",
                                         run_at=START + timedelta(hours=4),
                                         deadline_at=START + timedelta(hours=4), idempotency_key="cr-2:sla")
        self.assertEqual(self.port.cancel_timer(timer.timer_id).status, TIMER_CANCELLED)
        self.clock.advance(hours=5)
        self.assertEqual(self.port.due_timers(), [])
        self.assertEqual(self.port.fire_timer(timer.timer_id).status, TIMER_CANCELLED)


class TestPostgresContract(unittest.TestCase):
    def test_sql_contract(self) -> None:
        self.assertIn("FOR UPDATE SKIP LOCKED", CLAIM_JOB_SQL)
        self.assertIn("FOR UPDATE SKIP LOCKED", DUE_TIMERS_SQL)
        self.assertIn("ON CONFLICT (tenant_id, idempotency_key) DO NOTHING", ENQUEUE_JOB_SQL)
        self.assertIn("meta_call_key", ENQUEUE_JOB_SQL)
        self.assertIn("AND state = %(from_state)s", TRANSITION_SQL)
        self.assertIn("tenant_id = %(tenant_id)s", TRANSITION_SQL)
        self.assertIn("writes_meta", ENQUEUE_JOB_SQL)
        self.assertIn("run_at", DUE_TIMERS_SQL)

    def test_timers_and_calls_need_a_tenant(self) -> None:
        adapter = PostgresWorkflowAdapter(lambda: self.fail("must not connect"))
        with self.assertRaises(WorkflowError):
            adapter.due_timers()
        with self.assertRaises(WorkflowError):
            adapter.fire_timer("00000000-0000-4000-8000-000000000001")
        with self.assertRaises(WorkflowError):
            adapter.cancel_timer("00000000-0000-4000-8000-000000000001")
        with self.assertRaises(WorkflowError):
            adapter.claim(worker_id="w")
        with self.assertRaises(WorkflowError):
            adapter.current_state("cr-1")


if __name__ == "__main__":
    unittest.main()
