"""D1 part A: review fixes to the D0 mock and WorkflowPort."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.meta_write_mock import (
    E_IDEMPOTENCY_CONFLICT,
    E_KILL_K0,
    FakeClock,
    MetaWriteMock,
    MetaWriteRequest,
    request_fingerprint,
)
from ptt_meta.workflow_port import (
    CLAIM_JOB_SQL,
    ENQUEUE_JOB_SQL,
    JOB_DEAD,
    REAP_DEAD_JOBS_SQL,
    TRANSITION_SQL,
    InMemoryWorkflowAdapter,
    InMemoryWorkflowStore,
    MissingIdempotencyKey,
    WorkflowConflict,
)

ACT = "act_000001"
START = datetime(2026, 12, 19, 10, 0, tzinfo=timezone.utc)
TA = "00000000-0000-4000-8000-0000000000a1"
TB = "00000000-0000-4000-8000-0000000000b2"


class TestMockFingerprint(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(START)
        self.kill = False
        self.mock = MetaWriteMock(clock=self.clock, kill_k0=lambda: self.kill)
        self.mock.seed("adset-1", ACT, daily_budget=100_000, name="A")
        self.mock.seed("adset-2", ACT, daily_budget=100_000, name="B")
        first = self.mock.write(MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 150_000))
        self.assertTrue(first.ok)

    def assert_untouched(self) -> None:
        self.assertEqual(self.mock.objects["adset-1"], {"daily_budget": 150_000, "name": "A"})
        self.assertEqual(self.mock.objects["adset-2"], {"daily_budget": 100_000, "name": "B"})

    def test_identical_replay_is_still_replayed(self) -> None:
        again = self.mock.write(MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 150_000))
        self.assertTrue(again.ok and again.replayed)
        self.assertEqual((again.before, again.after), (100_000, 150_000))
        self.assert_untouched()

    def test_same_key_different_request_is_a_conflict(self) -> None:
        for other in (
            MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 160_000),
            MetaWriteRequest("cr-1:1", ACT, "adset-2", "daily_budget", 150_000),
            MetaWriteRequest("cr-1:1", ACT, "adset-1", "name", "X"),
            MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 150_000, expected=100_000, check_expected=True),
        ):
            result = self.mock.write(other)
            self.assertEqual(result.error, E_IDEMPOTENCY_CONFLICT, other)
            self.assertFalse(result.ok)
            self.assertFalse(result.applied)
            self.assertTrue(result.replayed)
            self.assert_untouched()
        replay = self.mock.write(MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 150_000))
        self.assertTrue(replay.ok and replay.replayed)

    def test_kill_k0_is_checked_before_replay(self) -> None:
        self.kill = True
        self.assertEqual(
            self.mock.write(MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 150_000)).error, E_KILL_K0
        )
        self.assertEqual(
            self.mock.write(MetaWriteRequest("cr-1:1", ACT, "adset-1", "daily_budget", 999)).error, E_KILL_K0
        )

    def test_fingerprint_is_canonical_and_ignores_the_key(self) -> None:
        a = MetaWriteRequest("k1", ACT, "adset-1", "url_tags", {"b": 1, "a": 2})
        b = MetaWriteRequest("k2", ACT, "adset-1", "url_tags", {"a": 2, "b": 1})
        self.assertEqual(request_fingerprint(a), request_fingerprint(b))
        self.assertNotEqual(
            request_fingerprint(a), request_fingerprint(MetaWriteRequest("k1", ACT, "adset-1", "url_tags", "x"))
        )


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(START)
        self.store = InMemoryWorkflowStore()
        self.port = InMemoryWorkflowAdapter(self.store, clock=self.clock)


class TestTenantScopedKeys(Base):
    def test_job_key_is_per_tenant(self) -> None:
        a = self.port.enqueue(job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k")
        b = self.port.enqueue(job_type="x", tenant_id=TB, workflow_id="w1", payload={}, idempotency_key="k")
        self.assertNotEqual(a.job_id, b.job_id)
        self.assertEqual(
            self.port.enqueue(job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k").job_id,
            a.job_id,
        )

    def test_timer_key_is_per_tenant(self) -> None:
        run = START + timedelta(hours=4)
        a = self.port.schedule_timer(workflow_id="w1", tenant_id=TA, kind="sla", run_at=run, deadline_at=run,
                                     idempotency_key="sla")
        b = self.port.schedule_timer(workflow_id="w2", tenant_id=TB, kind="sla", run_at=run, deadline_at=run,
                                     idempotency_key="sla")
        self.assertNotEqual(a.timer_id, b.timer_id)
        self.assertEqual((b.tenant_id, b.workflow_id), (TB, "w2"))

    def test_step_key_replays_only_in_its_own_workflow(self) -> None:
        self.port.start(workflow_type="cr", workflow_id="w1", tenant_id=TA, initial_state="draft", idempotency_key="s")
        self.port.start(workflow_type="cr", workflow_id="w2", tenant_id=TA, initial_state="draft", idempotency_key="s")
        self.port.start(workflow_type="cr", workflow_id="w3", tenant_id=TB, initial_state="draft", idempotency_key="s")
        self.assertEqual(len(self.store.steps), 3)
        s1 = self.port.transition(workflow_id="w1", from_state="draft", to_state="approved", idempotency_key="go")
        s2 = self.port.transition(workflow_id="w2", from_state="draft", to_state="rejected", idempotency_key="go")
        s3 = self.port.transition(workflow_id="w3", from_state="draft", to_state="approved", idempotency_key="go")
        self.assertEqual([s.workflow_id for s in (s1, s2, s3)], ["w1", "w2", "w3"])
        self.assertEqual(self.port.current_state("w2"), "rejected")
        self.assertIs(
            self.port.transition(workflow_id="w1", from_state="draft", to_state="approved", idempotency_key="go"), s1
        )
        with self.assertRaises(WorkflowConflict):
            self.port.transition(workflow_id="w1", from_state="draft", to_state="approved", idempotency_key="again")


class TestWritesMeta(Base):
    def test_writes_meta_needs_meta_call_key_whatever_the_job_type(self) -> None:
        with self.assertRaises(MissingIdempotencyKey):
            self.port.enqueue(
                job_type="cr_execute", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k1", writes_meta=True
            )
        job = self.port.enqueue(job_type="cr_execute", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k1",
                                writes_meta=True, meta_call_key="cr-1:1")
        self.assertTrue(job.writes_meta)
        plain = self.port.enqueue(
            job_type="meta_write_budget", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k2"
        )
        self.assertFalse(plain.writes_meta)
        self.assertIsNone(plain.meta_call_key)
        self.assertIn("writes_meta", ENQUEUE_JOB_SQL)


class TestDeadOnLastAttempt(Base):
    def test_worker_dying_on_the_last_attempt_does_not_leave_the_job_running(self) -> None:
        job = self.port.enqueue(
            job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k", max_attempts=2
        )
        self.port.claim(worker_id="w1", lease=timedelta(minutes=1))
        self.clock.advance(minutes=1)
        second = self.port.claim(worker_id="w2", lease=timedelta(minutes=1))
        self.assertEqual(second.attempts, 2)
        self.clock.advance(minutes=1)
        self.assertIsNone(self.port.claim(worker_id="w3"))
        dead = self.store.jobs[job.job_id]
        self.assertEqual(dead.status, JOB_DEAD)
        self.assertEqual(dead.last_error, "lease_expired_on_last_attempt")
        self.assertIsNone(dead.locked_by)

    def test_live_lease_on_the_last_attempt_is_left_alone(self) -> None:
        job = self.port.enqueue(
            job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k", max_attempts=1
        )
        self.port.claim(worker_id="w1", lease=timedelta(minutes=5))
        self.clock.advance(minutes=4)
        self.assertIsNone(self.port.claim(worker_id="w2"))
        self.assertEqual(self.store.jobs[job.job_id].status, "running")
        self.port.complete(job.job_id, worker_id="w1")

    def test_sql_contract_reaps_before_claim(self) -> None:
        self.assertIn("status = 'dead'", REAP_DEAD_JOBS_SQL)
        self.assertIn("attempts >= max_attempts", REAP_DEAD_JOBS_SQL)
        self.assertIn("attempts < max_attempts", CLAIM_JOB_SQL)


class TestUtc(Base):
    def test_naive_datetimes_are_refused(self) -> None:
        naive = datetime(2026, 12, 19, 12, 0)
        with self.assertRaises(ValueError):
            self.port.enqueue(
                job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k", run_at=naive
            )
        with self.assertRaises(ValueError):
            self.port.schedule_timer(workflow_id="w", tenant_id=TA, kind="sla", run_at=naive,
                                     deadline_at=START, idempotency_key="t")
        with self.assertRaises(ValueError):
            self.port.schedule_timer(workflow_id="w", tenant_id=TA, kind="sla", run_at=START,
                                     deadline_at=naive, idempotency_key="t")
        self.port.enqueue(job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k2")
        job = self.port.claim(worker_id="w")
        with self.assertRaises(ValueError):
            self.port.fail(job.job_id, worker_id="w", error="e", retry_at=naive)
        self.assertEqual(self.store.jobs[job.job_id].status, "running")

    def test_aware_datetimes_are_stored_in_utc(self) -> None:
        ict = timezone(timedelta(hours=7))
        local = datetime(2026, 12, 19, 17, 0, tzinfo=ict)
        job = self.port.enqueue(
            job_type="x", tenant_id=TA, workflow_id="w1", payload={}, idempotency_key="k", run_at=local
        )
        self.assertEqual(job.run_at.utcoffset(), timedelta(0))
        self.assertEqual(job.run_at, START)
        timer = self.port.schedule_timer(workflow_id="w", tenant_id=TA, kind="sla", run_at=local,
                                         deadline_at=local + timedelta(hours=4), idempotency_key="t")
        self.assertEqual((timer.run_at, timer.deadline_at), (START, START + timedelta(hours=4)))
        self.assertEqual(timer.run_at.tzinfo, timezone.utc)

    def test_deadline_before_run_at_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            self.port.schedule_timer(workflow_id="w", tenant_id=TA, kind="sla", run_at=START,
                                     deadline_at=START - timedelta(seconds=1), idempotency_key="t")


class TestTransitionSql(unittest.TestCase):
    def test_transition_filters_on_tenant(self) -> None:
        self.assertIn("tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s", TRANSITION_SQL)


if __name__ == "__main__":
    unittest.main()
