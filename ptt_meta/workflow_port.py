"""WorkflowPort: the only way GĐ3 ChangeRequest code drives state, jobs and timers (Q-D1).

ChangeRequest logic (D2–D8) talks to this Protocol, never to job_queue/ptt_jobs or a
workflow engine directly, so a Temporal adapter can replace PostgresWorkflowAdapter
later without rewriting the business code.

Contract every adapter must keep:
- A worker claims a job with SELECT ... FOR UPDATE SKIP LOCKED (or an equivalent that
  never hands one job to two workers at the same time).
- Every job carries an idempotency_key, unique per tenant; jobs enqueued with
  writes_meta=True must also carry a meta_call_key. Enqueueing the same key twice in
  one tenant returns the first job. Handlers must be
  idempotent: running a job twice has the effect of running it once.
- SLA timers are durable rows (run_at, deadline_at), not in-process sleeps, so they
  survive a worker restart. R2 approval waits 4 hours, R3 and R4 wait 24 hours.
- State changes are compare-and-set on the current state: a transition from a state
  the workflow is no longer in raises WorkflowConflict. A replayed step key only
  replays inside the same tenant and workflow.
- Every datetime is timezone-aware and stored in UTC; a naive datetime is refused.

D0 ships the Protocol, InMemoryWorkflowAdapter for tests and the PostgresWorkflowAdapter
skeleton. The SQL implementation lands in D2 (state, jobs) and D7 (timers, executor).
No module here imports an LLM client or opens a network connection.
"""
from __future__ import annotations

import itertools
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Mapping, Protocol, runtime_checkable

Clock = Callable[[], datetime]

JOB_PENDING = "pending"
JOB_RUNNING = "running"
JOB_DONE = "done"
JOB_FAILED = "failed"
JOB_DEAD = "dead"

TIMER_PENDING = "pending"
TIMER_FIRED = "fired"
TIMER_CANCELLED = "cancelled"

# Approval SLA per risk class. R0/R1 do not wait for a human.
APPROVAL_SLA: Mapping[str, timedelta] = {
    "R2": timedelta(hours=4),
    "R3": timedelta(hours=24),
    "R4": timedelta(hours=24),
}

# Default lease before a claimed job counts as abandoned and may be claimed again.
DEFAULT_LEASE = timedelta(minutes=5)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def approval_deadline(risk: str, start: datetime) -> datetime:
    """Deadline for a human decision on a CR of this risk class."""
    try:
        return start + APPROVAL_SLA[risk]
    except KeyError:
        raise ValueError(f"no approval SLA for risk {risk!r}") from None


class WorkflowError(Exception):
    """Base class for WorkflowPort errors."""


class WorkflowConflict(WorkflowError):
    """The workflow is not in the expected state (compare-and-set failed)."""


class WorkflowNotFound(WorkflowError):
    pass


class MissingIdempotencyKey(WorkflowError):
    pass


@dataclass(frozen=True)
class WorkflowStep:
    """One recorded state change of a workflow (for example a ChangeRequest)."""

    workflow_id: str
    workflow_type: str
    tenant_id: str
    from_state: str | None
    to_state: str
    idempotency_key: str
    at: datetime
    detail: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class WorkflowJob:
    job_id: str
    job_type: str
    tenant_id: str
    workflow_id: str | None
    payload: Mapping[str, Any]
    idempotency_key: str
    run_at: datetime
    meta_call_key: str | None = None
    writes_meta: bool = False
    status: str = JOB_PENDING
    attempts: int = 0
    max_attempts: int = 5
    locked_by: str | None = None
    locked_until: datetime | None = None
    last_error: str | None = None


@dataclass(frozen=True)
class WorkflowTimer:
    """A durable timer. `run_at` is when the worker should act, `deadline_at` the SLA itself."""

    timer_id: str
    workflow_id: str
    tenant_id: str
    kind: str
    run_at: datetime
    deadline_at: datetime
    idempotency_key: str
    status: str = TIMER_PENDING


def _require_key(name: str, value: str | None) -> str:
    if value is None or not str(value).strip():
        raise MissingIdempotencyKey(f"{name} is required")
    return str(value).strip()


def as_utc(name: str, value: datetime) -> datetime:
    """Timezone-aware datetime converted to UTC. A naive datetime is refused: the
    caller must say which zone it meant (account timezone vs UTC is a real bug source)."""
    if value.tzinfo is None or value.tzinfo.utcoffset(value) is None:
        raise ValueError(f"{name} must be timezone-aware")
    return value.astimezone(timezone.utc)


@runtime_checkable
class WorkflowPort(Protocol):
    # State machine
    def start(
        self, *, workflow_type: str, workflow_id: str, tenant_id: str, initial_state: str, idempotency_key: str
    ) -> WorkflowStep: ...

    def transition(
        self,
        *,
        workflow_id: str,
        from_state: str,
        to_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
    ) -> WorkflowStep: ...

    def current_state(self, workflow_id: str) -> str: ...

    def history(self, workflow_id: str) -> list[WorkflowStep]: ...

    # Jobs
    def enqueue(
        self,
        *,
        job_type: str,
        tenant_id: str,
        payload: Mapping[str, Any],
        idempotency_key: str,
        workflow_id: str | None = None,
        meta_call_key: str | None = None,
        writes_meta: bool = False,
        run_at: datetime | None = None,
        max_attempts: int = 5,
    ) -> WorkflowJob: ...

    def claim(
        self, *, worker_id: str, job_types: Iterable[str] | None = None, lease: timedelta = DEFAULT_LEASE
    ) -> WorkflowJob | None: ...

    def complete(self, job_id: str, *, worker_id: str) -> WorkflowJob: ...

    def fail(self, job_id: str, *, worker_id: str, error: str, retry_at: datetime | None = None) -> WorkflowJob: ...

    # Timers
    def schedule_timer(
        self,
        *,
        workflow_id: str,
        tenant_id: str,
        kind: str,
        run_at: datetime,
        deadline_at: datetime,
        idempotency_key: str,
    ) -> WorkflowTimer: ...

    def due_timers(self, *, limit: int = 100) -> list[WorkflowTimer]: ...

    def fire_timer(self, timer_id: str) -> WorkflowTimer: ...

    def cancel_timer(self, timer_id: str) -> WorkflowTimer: ...


@dataclass
class InMemoryWorkflowStore:
    """What PostgresWorkflowAdapter keeps in tables. Handing the same store to a new
    adapter models a worker restart: state, jobs and timers are still there."""

    # workflow_id -> (type, tenant, state). workflow_id is still unique across tenants because
    # transition/current_state/history take no tenant_id yet (proposed for D2).
    states: dict[str, tuple[str, str, str]] = field(default_factory=dict)
    steps: list[WorkflowStep] = field(default_factory=list)
    step_keys: dict[tuple[str, str, str], WorkflowStep] = field(default_factory=dict)  # (tenant, workflow, key)
    jobs: dict[str, WorkflowJob] = field(default_factory=dict)
    job_keys: dict[tuple[str, str], str] = field(default_factory=dict)  # (tenant, key) -> job_id
    timers: dict[str, WorkflowTimer] = field(default_factory=dict)
    timer_keys: dict[tuple[str, str], str] = field(default_factory=dict)  # (tenant, key) -> timer_id
    ids: Any = field(default_factory=lambda: itertools.count(1))


class InMemoryWorkflowAdapter:
    """Test adapter with an injectable clock. Same contract as the Postgres adapter."""

    def __init__(self, store: InMemoryWorkflowStore | None = None, clock: Clock = utc_now) -> None:
        self.store = store if store is not None else InMemoryWorkflowStore()
        self._clock = clock

    def _next_id(self, prefix: str) -> str:
        return f"{prefix}-{next(self.store.ids)}"

    # State machine
    def start(
        self, *, workflow_type: str, workflow_id: str, tenant_id: str, initial_state: str, idempotency_key: str
    ) -> WorkflowStep:
        key = _require_key("idempotency_key", idempotency_key)
        scoped = (tenant_id, workflow_id, key)
        if scoped in self.store.step_keys:
            return self.store.step_keys[scoped]
        if workflow_id in self.store.states:
            raise WorkflowConflict(f"workflow {workflow_id} already started")
        self.store.states[workflow_id] = (workflow_type, tenant_id, initial_state)
        return self._record(workflow_id, None, initial_state, key, {})

    def transition(
        self,
        *,
        workflow_id: str,
        from_state: str,
        to_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
    ) -> WorkflowStep:
        key = _require_key("idempotency_key", idempotency_key)
        current = self.current_state(workflow_id)
        workflow_type, tenant_id, _ = self.store.states[workflow_id]
        scoped = (tenant_id, workflow_id, key)
        if scoped in self.store.step_keys:
            return self.store.step_keys[scoped]
        if current != from_state:
            raise WorkflowConflict(f"workflow {workflow_id} is {current}, not {from_state}")
        self.store.states[workflow_id] = (workflow_type, tenant_id, to_state)
        return self._record(workflow_id, from_state, to_state, key, dict(detail or {}))

    def _record(
        self, workflow_id: str, from_state: str | None, to_state: str, key: str, detail: Mapping[str, Any]
    ) -> WorkflowStep:
        workflow_type, tenant_id, _ = self.store.states[workflow_id]
        step = WorkflowStep(workflow_id, workflow_type, tenant_id, from_state, to_state, key, self._clock(), detail)
        self.store.steps.append(step)
        self.store.step_keys[(tenant_id, workflow_id, key)] = step
        return step

    def current_state(self, workflow_id: str) -> str:
        try:
            return self.store.states[workflow_id][2]
        except KeyError:
            raise WorkflowNotFound(workflow_id) from None

    def history(self, workflow_id: str) -> list[WorkflowStep]:
        return [step for step in self.store.steps if step.workflow_id == workflow_id]

    # Jobs
    def enqueue(
        self,
        *,
        job_type: str,
        tenant_id: str,
        payload: Mapping[str, Any],
        idempotency_key: str,
        workflow_id: str | None = None,
        meta_call_key: str | None = None,
        writes_meta: bool = False,
        run_at: datetime | None = None,
        max_attempts: int = 5,
    ) -> WorkflowJob:
        key = _require_key("idempotency_key", idempotency_key)
        if writes_meta:
            meta_call_key = _require_key("meta_call_key", meta_call_key)
        if max_attempts < 1:
            raise ValueError("max_attempts must be at least 1")
        when = as_utc("run_at", run_at) if run_at is not None else as_utc("clock", self._clock())
        scoped = (tenant_id, key)
        if scoped in self.store.job_keys:
            return self.store.jobs[self.store.job_keys[scoped]]
        job = WorkflowJob(
            job_id=self._next_id("job"),
            job_type=job_type,
            tenant_id=tenant_id,
            workflow_id=workflow_id,
            payload=dict(payload),
            idempotency_key=key,
            run_at=when,
            meta_call_key=meta_call_key,
            writes_meta=writes_meta,
            max_attempts=max_attempts,
        )
        self.store.jobs[job.job_id] = job
        self.store.job_keys[scoped] = job.job_id
        return job

    def _reap_abandoned_last_attempts(self, now: datetime) -> None:
        """A worker that died on the last attempt leaves a running job whose lease has
        expired and that may not be retried. Mark it dead so it never stays running."""
        for job in list(self.store.jobs.values()):
            if (
                job.status == JOB_RUNNING
                and job.locked_until is not None
                and job.locked_until <= now
                and job.attempts >= job.max_attempts
            ):
                self.store.jobs[job.job_id] = replace(
                    job, status=JOB_DEAD, locked_by=None, locked_until=None, last_error="lease_expired_on_last_attempt"
                )

    def claim(
        self, *, worker_id: str, job_types: Iterable[str] | None = None, lease: timedelta = DEFAULT_LEASE
    ) -> WorkflowJob | None:
        now = self._clock()
        self._reap_abandoned_last_attempts(now)
        wanted = set(job_types) if job_types is not None else None
        candidates = []
        for job in self.store.jobs.values():
            if wanted is not None and job.job_type not in wanted:
                continue
            if job.attempts >= job.max_attempts or job.run_at > now:
                continue
            claimable = job.status in (JOB_PENDING, JOB_FAILED) or (
                job.status == JOB_RUNNING and job.locked_until is not None and job.locked_until <= now
            )
            if claimable:
                candidates.append(job)
        if not candidates:
            return None
        job = min(candidates, key=lambda j: (j.run_at, j.job_id))
        claimed = replace(
            job, status=JOB_RUNNING, attempts=job.attempts + 1, locked_by=worker_id, locked_until=now + lease
        )
        self.store.jobs[job.job_id] = claimed
        return claimed

    def _owned(self, job_id: str, worker_id: str) -> WorkflowJob:
        job = self.store.jobs[job_id]
        if job.status != JOB_RUNNING or job.locked_by != worker_id:
            raise WorkflowConflict(f"job {job_id} is not held by {worker_id}")
        return job

    def complete(self, job_id: str, *, worker_id: str) -> WorkflowJob:
        job = replace(self._owned(job_id, worker_id), status=JOB_DONE, locked_by=None, locked_until=None)
        self.store.jobs[job_id] = job
        return job

    def fail(self, job_id: str, *, worker_id: str, error: str, retry_at: datetime | None = None) -> WorkflowJob:
        when = as_utc("retry_at", retry_at) if retry_at is not None else as_utc("clock", self._clock())
        job = self._owned(job_id, worker_id)
        status = JOB_DEAD if job.attempts >= job.max_attempts else JOB_FAILED
        job = replace(
            job,
            status=status,
            locked_by=None,
            locked_until=None,
            last_error=error[:500],
            run_at=when,
        )
        self.store.jobs[job_id] = job
        return job

    # Timers
    def schedule_timer(
        self,
        *,
        workflow_id: str,
        tenant_id: str,
        kind: str,
        run_at: datetime,
        deadline_at: datetime,
        idempotency_key: str,
    ) -> WorkflowTimer:
        key = _require_key("idempotency_key", idempotency_key)
        run_at = as_utc("run_at", run_at)
        deadline_at = as_utc("deadline_at", deadline_at)
        if deadline_at < run_at:
            raise ValueError("deadline_at must not be before run_at")
        scoped = (tenant_id, key)
        if scoped in self.store.timer_keys:
            return self.store.timers[self.store.timer_keys[scoped]]
        timer = WorkflowTimer(self._next_id("timer"), workflow_id, tenant_id, kind, run_at, deadline_at, key)
        self.store.timers[timer.timer_id] = timer
        self.store.timer_keys[scoped] = timer.timer_id
        return timer

    def due_timers(self, *, limit: int = 100) -> list[WorkflowTimer]:
        now = self._clock()
        due = [t for t in self.store.timers.values() if t.status == TIMER_PENDING and t.run_at <= now]
        return sorted(due, key=lambda t: (t.run_at, t.timer_id))[:limit]

    def _set_timer(self, timer_id: str, status: str) -> WorkflowTimer:
        timer = self.store.timers[timer_id]
        if timer.status != TIMER_PENDING:
            return timer
        timer = replace(timer, status=status)
        self.store.timers[timer_id] = timer
        return timer

    def fire_timer(self, timer_id: str) -> WorkflowTimer:
        return self._set_timer(timer_id, TIMER_FIRED)

    def cancel_timer(self, timer_id: str) -> WorkflowTimer:
        return self._set_timer(timer_id, TIMER_CANCELLED)


# SQL the Postgres adapter must use. Tables: docs/specs/2026-12-19-meta-agent-gd3-workflow.sql (D1).
# Run REAP_DEAD_JOBS_SQL in the same transaction right before CLAIM_JOB_SQL, so a job whose
# worker died on its last attempt becomes dead instead of staying running forever.
REAP_DEAD_JOBS_SQL = """
UPDATE meta_workflow_jobs
SET status = 'dead', locked_by = NULL, locked_until = NULL,
    last_error = 'lease_expired_on_last_attempt', updated_at = NOW()
WHERE status = 'running' AND locked_until <= NOW() AND attempts >= max_attempts
"""

CLAIM_JOB_SQL = """
UPDATE meta_workflow_jobs
SET status = 'running', attempts = attempts + 1, locked_by = %(worker_id)s,
    locked_until = NOW() + %(lease)s, updated_at = NOW()
WHERE id = (
    SELECT id FROM meta_workflow_jobs
    WHERE (status IN ('pending', 'failed') OR (status = 'running' AND locked_until <= NOW()))
      AND run_at <= NOW()
      AND attempts < max_attempts
      AND (%(job_types)s::text[] IS NULL OR job_type = ANY(%(job_types)s::text[]))
    ORDER BY run_at, id
    FOR UPDATE SKIP LOCKED
    LIMIT 1
)
RETURNING *
"""

ENQUEUE_JOB_SQL = """
INSERT INTO meta_workflow_jobs
    (tenant_id, workflow_id, job_type, payload, idempotency_key, meta_call_key, writes_meta, run_at, max_attempts)
VALUES (%(tenant_id)s, %(workflow_id)s, %(job_type)s, %(payload)s, %(idempotency_key)s,
        %(meta_call_key)s, %(writes_meta)s, %(run_at)s, %(max_attempts)s)
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
RETURNING *
"""

TRANSITION_SQL = """
UPDATE meta_workflow_state
SET state = %(to_state)s, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s AND state = %(from_state)s
RETURNING workflow_id
"""

DUE_TIMERS_SQL = """
SELECT * FROM meta_workflow_timers
WHERE status = 'pending' AND run_at <= NOW()
ORDER BY run_at, id
FOR UPDATE SKIP LOCKED
LIMIT %(limit)s
"""


class PostgresWorkflowAdapter:
    """Skeleton. Uses CLAIM_JOB_SQL / ENQUEUE_JOB_SQL / TRANSITION_SQL / DUE_TIMERS_SQL,
    sets app.tenant_id with SET LOCAL per transaction (RLS), and never stores a token.
    Implemented in D2 (state, jobs) and D7 (timers). Until then every call refuses."""

    def __init__(self, connect: Callable[[], Any]) -> None:
        self._connect = connect

    def _not_yet(self, *_: Any, **__: Any) -> Any:
        raise NotImplementedError("PostgresWorkflowAdapter is implemented in GĐ3 D2/D7")

    start = transition = current_state = history = _not_yet
    enqueue = claim = complete = fail = _not_yet
    schedule_timer = due_timers = fire_timer = cancel_timer = _not_yet
