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
  replays inside the same tenant and workflow, and only for the same from/to states
  (otherwise WorkflowIdempotencyConflict).
- State is keyed by (tenant_id, workflow_id). transition/current_state/history take a
  keyword tenant_id; the in-memory adapter still accepts None when the workflow_id
  belongs to exactly one tenant, the Postgres adapter always needs it (strict RLS).
- Every datetime is timezone-aware and stored in UTC; a naive datetime is refused.

PostgresWorkflowAdapter implements state and jobs (D2) and timers (D7). Every call
runs in its own transaction with app.tenant_id set by set_config(..., true), never with
BYPASSRLS. PgWorkflowState runs the same state SQL on a caller's cursor, so a
ChangeRequest and its workflow step commit together.
No module here imports an LLM client or opens a network connection.
"""
from __future__ import annotations

import itertools
import json
import math
import re
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Iterator, Mapping, Protocol, Sequence, runtime_checkable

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


class WorkflowIdempotencyConflict(WorkflowConflict):
    """An idempotency key was replayed with different content than the recorded step or job."""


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
    actor_id: str | None = None
    reason: str | None = None


def _replay(step: WorkflowStep, from_state: str | None, to_state: str) -> WorkflowStep:
    if (step.from_state, step.to_state) != (from_state, to_state):
        raise WorkflowIdempotencyConflict(
            f"step key {step.idempotency_key!r} of {step.workflow_id} was {step.from_state}->{step.to_state}, "
            f"not {from_state}->{to_state}"
        )
    return step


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


def _require_workflow_id(value: str | None) -> str:
    if value is None or not isinstance(value, str) or not value.strip():
        raise WorkflowError("workflow_id is required")
    return value.strip()


def _normalize_payload_numbers(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        if value == 0.0:
            return 0
        return int(value) if value.is_integer() else value
    if isinstance(value, Mapping):
        return {str(k): _normalize_payload_numbers(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize_payload_numbers(v) for v in value]
    return value


def _canonical_payload(value: Any) -> str:
    return json.dumps(
        _normalize_payload_numbers(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str
    )


def _replay_job(
    existing: WorkflowJob,
    *,
    job_type: str,
    workflow_id: str,
    payload: Mapping[str, Any],
    writes_meta: bool,
    meta_call_key: str | None,
) -> WorkflowJob:
    if (
        existing.job_type != job_type
        or existing.workflow_id != workflow_id
        or _canonical_payload(existing.payload) != _canonical_payload(dict(payload))
        or bool(existing.writes_meta) != bool(writes_meta)
        or existing.meta_call_key != meta_call_key
    ):
        raise WorkflowIdempotencyConflict(
            f"job idempotency_key {existing.idempotency_key!r} already used by job {existing.job_id} with other content"
        )
    return existing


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
        self,
        *,
        workflow_type: str,
        workflow_id: str,
        tenant_id: str,
        initial_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
    ) -> WorkflowStep: ...

    def transition(
        self,
        *,
        workflow_id: str,
        from_state: str,
        to_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
        tenant_id: str | None = None,
        actor_id: str | None = None,
        reason: str | None = None,
    ) -> WorkflowStep: ...

    def current_state(self, workflow_id: str, *, tenant_id: str | None = None) -> str: ...

    def history(self, workflow_id: str, *, tenant_id: str | None = None) -> list[WorkflowStep]: ...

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
        self,
        *,
        worker_id: str,
        job_types: Iterable[str] | None = None,
        lease: timedelta = DEFAULT_LEASE,
        tenant_id: str | None = None,
    ) -> WorkflowJob | None: ...

    def complete(self, job_id: str, *, worker_id: str, tenant_id: str | None = None) -> WorkflowJob: ...

    def fail(
        self,
        job_id: str,
        *,
        worker_id: str,
        error: str,
        retry_at: datetime | None = None,
        tenant_id: str | None = None,
    ) -> WorkflowJob: ...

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

    states: dict[tuple[str, str], tuple[str, str]] = field(default_factory=dict)  # (tenant, workflow) -> (type, state)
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
        self,
        *,
        workflow_type: str,
        workflow_id: str,
        tenant_id: str,
        initial_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
    ) -> WorkflowStep:
        key = _require_key("idempotency_key", idempotency_key)
        scoped = (tenant_id, workflow_id, key)
        if scoped in self.store.step_keys:
            return _replay(self.store.step_keys[scoped], None, initial_state)
        if (tenant_id, workflow_id) in self.store.states:
            raise WorkflowConflict(f"workflow {workflow_id} already started")
        self.store.states[(tenant_id, workflow_id)] = (workflow_type, initial_state)
        return self._record(tenant_id, workflow_id, None, initial_state, key, dict(detail or {}), None, None)

    def find_step(self, workflow_id: str, idempotency_key: str, *, tenant_id: str) -> WorkflowStep | None:
        return self.store.step_keys.get((tenant_id, workflow_id, idempotency_key))

    def _tenant_of(self, workflow_id: str, tenant_id: str | None) -> str:
        """The tenant owning workflow_id. Without tenant_id, only an unambiguous workflow_id resolves."""
        if tenant_id is not None:
            return tenant_id
        owners = sorted({tenant for tenant, wid in self.store.states if wid == workflow_id})
        if not owners:
            raise WorkflowNotFound(workflow_id)
        if len(owners) > 1:
            raise WorkflowError(f"workflow {workflow_id} exists in {len(owners)} tenants; pass tenant_id")
        return owners[0]

    def transition(
        self,
        *,
        workflow_id: str,
        from_state: str,
        to_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
        tenant_id: str | None = None,
        actor_id: str | None = None,
        reason: str | None = None,
    ) -> WorkflowStep:
        key = _require_key("idempotency_key", idempotency_key)
        tenant = self._tenant_of(workflow_id, tenant_id)
        current = self.current_state(workflow_id, tenant_id=tenant)
        scoped = (tenant, workflow_id, key)
        if scoped in self.store.step_keys:
            return _replay(self.store.step_keys[scoped], from_state, to_state)
        if current != from_state:
            raise WorkflowConflict(f"workflow {workflow_id} is {current}, not {from_state}")
        workflow_type, _ = self.store.states[(tenant, workflow_id)]
        self.store.states[(tenant, workflow_id)] = (workflow_type, to_state)
        return self._record(tenant, workflow_id, from_state, to_state, key, dict(detail or {}), actor_id, reason)

    def _record(
        self,
        tenant_id: str,
        workflow_id: str,
        from_state: str | None,
        to_state: str,
        key: str,
        detail: Mapping[str, Any],
        actor_id: str | None,
        reason: str | None,
    ) -> WorkflowStep:
        workflow_type, _ = self.store.states[(tenant_id, workflow_id)]
        step = WorkflowStep(
            workflow_id, workflow_type, tenant_id, from_state, to_state, key, self._clock(), detail, actor_id, reason
        )
        self.store.steps.append(step)
        self.store.step_keys[(tenant_id, workflow_id, key)] = step
        return step

    def current_state(self, workflow_id: str, *, tenant_id: str | None = None) -> str:
        tenant = self._tenant_of(workflow_id, tenant_id)
        try:
            return self.store.states[(tenant, workflow_id)][1]
        except KeyError:
            raise WorkflowNotFound(workflow_id) from None

    def history(self, workflow_id: str, *, tenant_id: str | None = None) -> list[WorkflowStep]:
        tenant = self._tenant_of(workflow_id, tenant_id)
        return [step for step in self.store.steps if step.workflow_id == workflow_id and step.tenant_id == tenant]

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
        wid = _require_workflow_id(workflow_id)
        key = _require_key("idempotency_key", idempotency_key)
        if writes_meta:
            meta_call_key = _require_key("meta_call_key", meta_call_key)
        if max_attempts < 1:
            raise ValueError("max_attempts must be at least 1")
        when = as_utc("run_at", run_at) if run_at is not None else as_utc("clock", self._clock())
        scoped = (tenant_id, key)
        if scoped in self.store.job_keys:
            return _replay_job(
                self.store.jobs[self.store.job_keys[scoped]],
                job_type=job_type,
                workflow_id=wid,
                payload=payload,
                writes_meta=writes_meta,
                meta_call_key=meta_call_key,
            )
        job = WorkflowJob(
            job_id=self._next_id("job"),
            job_type=job_type,
            tenant_id=tenant_id,
            workflow_id=wid,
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
        self,
        *,
        worker_id: str,
        job_types: Iterable[str] | None = None,
        lease: timedelta = DEFAULT_LEASE,
        tenant_id: str | None = None,
    ) -> WorkflowJob | None:
        now = self._clock()
        self._reap_abandoned_last_attempts(now)
        wanted = set(job_types) if job_types is not None else None
        candidates = []
        for job in self.store.jobs.values():
            if tenant_id is not None and job.tenant_id != tenant_id:
                continue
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

    def _owned(self, job_id: str, worker_id: str, tenant_id: str | None) -> WorkflowJob:
        now = as_utc("clock", self._clock())
        job = self.store.jobs.get(job_id)
        if (
            job is None
            or job.status != JOB_RUNNING
            or job.locked_by != worker_id
            or tenant_id not in (None, job.tenant_id)
            or job.locked_until is None
            or job.locked_until <= now
        ):
            raise WorkflowConflict(f"job {job_id} is not held by {worker_id}")
        return job

    def complete(self, job_id: str, *, worker_id: str, tenant_id: str | None = None) -> WorkflowJob:
        job = replace(self._owned(job_id, worker_id, tenant_id), status=JOB_DONE, locked_by=None, locked_until=None)
        self.store.jobs[job_id] = job
        return job

    def fail(
        self,
        job_id: str,
        *,
        worker_id: str,
        error: str,
        retry_at: datetime | None = None,
        tenant_id: str | None = None,
    ) -> WorkflowJob:
        when = as_utc("retry_at", retry_at) if retry_at is not None else as_utc("clock", self._clock())
        job = self._owned(job_id, worker_id, tenant_id)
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


SET_TENANT_SQL = "SELECT set_config('app.tenant_id', %(tenant_id)s, true)"

START_STATE_SQL = """
INSERT INTO meta_workflow_state (tenant_id, workflow_id, workflow_type, state)
VALUES (%(tenant_id)s, %(workflow_id)s, %(workflow_type)s, %(state)s)
ON CONFLICT (tenant_id, workflow_id) DO NOTHING
RETURNING workflow_id
"""

CURRENT_STATE_SQL = """
SELECT workflow_type, state FROM meta_workflow_state
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s
"""

FIND_STEP_SQL = """
SELECT * FROM meta_workflow_steps
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s AND idempotency_key = %(idempotency_key)s
"""

INSERT_STEP_SQL = """
INSERT INTO meta_workflow_steps
    (tenant_id, workflow_id, workflow_type, from_state, to_state, idempotency_key, actor_id, reason, metadata)
VALUES (%(tenant_id)s, %(workflow_id)s, %(workflow_type)s, %(from_state)s, %(to_state)s, %(idempotency_key)s,
        %(actor_id)s, %(reason)s, %(metadata)s::jsonb)
RETURNING *
"""

HISTORY_SQL = """
SELECT * FROM meta_workflow_steps
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s
ORDER BY created_at, id
"""

FIND_JOB_SQL = "SELECT * FROM meta_workflow_jobs WHERE tenant_id = %(tenant_id)s AND idempotency_key = %(idempotency_key)s"

COMPLETE_JOB_SQL = """
UPDATE meta_workflow_jobs
SET status = 'done', locked_by = NULL, locked_until = NULL, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(job_id)s AND status = 'running'
  AND locked_by = %(worker_id)s AND locked_until > NOW()
RETURNING *
"""

FAIL_JOB_SQL = """
UPDATE meta_workflow_jobs
SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'failed' END,
    locked_by = NULL, locked_until = NULL, last_error = left(%(error)s, 500),
    run_at = COALESCE(%(retry_at)s, NOW()), updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(job_id)s AND status = 'running'
  AND locked_by = %(worker_id)s AND locked_until > NOW()
RETURNING *
"""


def _rows(cur: Any) -> list[dict[str, Any]]:
    names = [column[0] for column in cur.description]
    return [dict(zip(names, row)) for row in cur.fetchall()]


def _one(cur: Any) -> dict[str, Any] | None:
    rows = _rows(cur) if cur.description else []
    return rows[0] if rows else None


def _step(row: Mapping[str, Any]) -> WorkflowStep:
    return WorkflowStep(
        workflow_id=row["workflow_id"],
        workflow_type=row["workflow_type"],
        tenant_id=str(row["tenant_id"]),
        from_state=row["from_state"],
        to_state=row["to_state"],
        idempotency_key=row["idempotency_key"],
        at=row["created_at"],
        detail=dict(row["metadata"] or {}),
        actor_id=row["actor_id"],
        reason=row["reason"],
    )


def _job(row: Mapping[str, Any]) -> WorkflowJob:
    return WorkflowJob(
        job_id=str(row["id"]),
        job_type=row["job_type"],
        tenant_id=str(row["tenant_id"]),
        workflow_id=row["workflow_id"],
        payload=dict(row["payload"] or {}),
        idempotency_key=row["idempotency_key"],
        run_at=row["run_at"],
        meta_call_key=row["meta_call_key"],
        writes_meta=row["writes_meta"],
        status=row["status"],
        attempts=row["attempts"],
        max_attempts=row["max_attempts"],
        locked_by=row["locked_by"],
        locked_until=row["locked_until"],
        last_error=row["last_error"],
    )


def _require_tenant(tenant_id: str | None) -> str:
    if tenant_id is None or not str(tenant_id).strip():
        raise WorkflowError("tenant_id is required: under strict RLS a call without a tenant sees no rows")
    return str(tenant_id)


class PgWorkflowState:
    """State-machine SQL on a cursor whose transaction already set app.tenant_id to `tenant_id`.
    Used by PostgresWorkflowAdapter and by ChangeRequest code that must commit the CR row and its
    workflow step together."""

    def __init__(self, cur: Any, tenant_id: str) -> None:
        self._cur = cur
        self._tenant = _require_tenant(tenant_id)

    def find_step(self, workflow_id: str, key: str) -> WorkflowStep | None:
        self._cur.execute(FIND_STEP_SQL, {"tenant_id": self._tenant, "workflow_id": workflow_id, "idempotency_key": key})
        row = _one(self._cur)
        return _step(row) if row else None

    def _insert_step(
        self,
        workflow_id: str,
        workflow_type: str,
        from_state: str | None,
        to_state: str,
        key: str,
        detail: Mapping[str, Any],
        actor_id: str | None,
        reason: str | None,
    ) -> WorkflowStep:
        self._cur.execute(
            INSERT_STEP_SQL,
            {
                "tenant_id": self._tenant,
                "workflow_id": workflow_id,
                "workflow_type": workflow_type,
                "from_state": from_state,
                "to_state": to_state,
                "idempotency_key": key,
                "actor_id": actor_id,
                "reason": reason,
                "metadata": json.dumps(dict(detail), sort_keys=True, default=str),
            },
        )
        return _step(_one(self._cur) or {})

    def start(
        self,
        *,
        workflow_type: str,
        workflow_id: str,
        initial_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
    ) -> WorkflowStep:
        key = _require_key("idempotency_key", idempotency_key)
        replayed = self.find_step(workflow_id, key)
        if replayed is not None:
            return _replay(replayed, None, initial_state)
        self._cur.execute(
            START_STATE_SQL,
            {"tenant_id": self._tenant, "workflow_id": workflow_id, "workflow_type": workflow_type, "state": initial_state},
        )
        if _one(self._cur) is None:
            raise WorkflowConflict(f"workflow {workflow_id} already started")
        return self._insert_step(workflow_id, workflow_type, None, initial_state, key, dict(detail or {}), None, None)

    def transition(
        self,
        *,
        workflow_id: str,
        from_state: str,
        to_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
        actor_id: str | None = None,
        reason: str | None = None,
    ) -> WorkflowStep:
        key = _require_key("idempotency_key", idempotency_key)
        replayed = self.find_step(workflow_id, key)
        if replayed is not None:
            return _replay(replayed, from_state, to_state)
        self._cur.execute(
            TRANSITION_SQL,
            {"tenant_id": self._tenant, "workflow_id": workflow_id, "from_state": from_state, "to_state": to_state},
        )
        if _one(self._cur) is None:
            # A concurrent caller with the same key may have committed between the two statements.
            replayed = self.find_step(workflow_id, key)
            if replayed is not None:
                return _replay(replayed, from_state, to_state)
            current = self.current_state(workflow_id)
            raise WorkflowConflict(f"workflow {workflow_id} is {current}, not {from_state}")
        workflow_type, _ = self._state(workflow_id)
        return self._insert_step(workflow_id, workflow_type, from_state, to_state, key, dict(detail or {}), actor_id, reason)

    def _state(self, workflow_id: str) -> tuple[str, str]:
        self._cur.execute(CURRENT_STATE_SQL, {"tenant_id": self._tenant, "workflow_id": workflow_id})
        row = _one(self._cur)
        if row is None:
            raise WorkflowNotFound(workflow_id)
        return row["workflow_type"], row["state"]

    def current_state(self, workflow_id: str) -> str:
        return self._state(workflow_id)[1]

    def history(self, workflow_id: str) -> list[WorkflowStep]:
        self._cur.execute(HISTORY_SQL, {"tenant_id": self._tenant, "workflow_id": workflow_id})
        return [_step(row) for row in _rows(self._cur)]


@contextmanager
def tenant_transaction(connect: Callable[[], Any], tenant_id: str) -> Iterator[Any]:
    """One transaction on a fresh connection with app.tenant_id set for that transaction only.
    Commits on success, rolls back on any error, always closes the connection."""
    tenant = _require_tenant(tenant_id)
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute(SET_TENANT_SQL, {"tenant_id": tenant})
            yield cur
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


class PostgresWorkflowAdapter:
    """WorkflowPort on the D1/D2 tables. Each call is one tenant transaction (strict RLS, never
    BYPASSRLS) and needs tenant_id, timers included (D7)."""

    def __init__(self, connect: Callable[[], Any]) -> None:
        self._connect = connect

    def start(
        self,
        *,
        workflow_type: str,
        workflow_id: str,
        tenant_id: str,
        initial_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
    ) -> WorkflowStep:
        with tenant_transaction(self._connect, tenant_id) as cur:
            return PgWorkflowState(cur, tenant_id).start(
                workflow_type=workflow_type, workflow_id=workflow_id, initial_state=initial_state,
                idempotency_key=idempotency_key, detail=detail,
            )

    def transition(
        self,
        *,
        workflow_id: str,
        from_state: str,
        to_state: str,
        idempotency_key: str,
        detail: Mapping[str, Any] | None = None,
        tenant_id: str | None = None,
        actor_id: str | None = None,
        reason: str | None = None,
    ) -> WorkflowStep:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return PgWorkflowState(cur, tenant).transition(
                workflow_id=workflow_id, from_state=from_state, to_state=to_state, idempotency_key=idempotency_key,
                detail=detail, actor_id=actor_id, reason=reason,
            )

    def current_state(self, workflow_id: str, *, tenant_id: str | None = None) -> str:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return PgWorkflowState(cur, tenant).current_state(workflow_id)

    def history(self, workflow_id: str, *, tenant_id: str | None = None) -> list[WorkflowStep]:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return PgWorkflowState(cur, tenant).history(workflow_id)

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
        wid = _require_workflow_id(workflow_id)
        key = _require_key("idempotency_key", idempotency_key)
        if writes_meta:
            meta_call_key = _require_key("meta_call_key", meta_call_key)
        if max_attempts < 1:
            raise ValueError("max_attempts must be at least 1")
        when = as_utc("run_at", run_at) if run_at is not None else utc_now()
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(
                ENQUEUE_JOB_SQL,
                {
                    "tenant_id": tenant_id, "workflow_id": wid, "job_type": job_type,
                    "payload": _canonical_payload(dict(payload)), "idempotency_key": key,
                    "meta_call_key": meta_call_key, "writes_meta": writes_meta, "run_at": when,
                    "max_attempts": max_attempts,
                },
            )
            row = _one(cur)
            if row is not None:
                return _job(row)
            cur.execute(FIND_JOB_SQL, {"tenant_id": tenant_id, "idempotency_key": key})
            existing = _one(cur)
            if existing is None:
                raise WorkflowError(f"job with key {key!r} disappeared after conflict")
            return _replay_job(
                _job(existing),
                job_type=job_type,
                workflow_id=wid,
                payload=payload,
                writes_meta=writes_meta,
                meta_call_key=meta_call_key,
            )

    def claim(
        self,
        *,
        worker_id: str,
        job_types: Iterable[str] | None = None,
        lease: timedelta = DEFAULT_LEASE,
        tenant_id: str | None = None,
    ) -> WorkflowJob | None:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return claim_in_transaction(cur, worker_id=worker_id, job_types=job_types, lease=lease)

    def complete(self, job_id: str, *, worker_id: str, tenant_id: str | None = None) -> WorkflowJob:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            cur.execute(COMPLETE_JOB_SQL, {"tenant_id": tenant, "job_id": job_id, "worker_id": worker_id})
            row = _one(cur)
        if row is None:
            raise WorkflowConflict(f"job {job_id} is not held by {worker_id}")
        return _job(row)

    def fail(
        self,
        job_id: str,
        *,
        worker_id: str,
        error: str,
        retry_at: datetime | None = None,
        tenant_id: str | None = None,
    ) -> WorkflowJob:
        tenant = _require_tenant(tenant_id)
        when = as_utc("retry_at", retry_at) if retry_at is not None else None
        with tenant_transaction(self._connect, tenant) as cur:
            cur.execute(
                FAIL_JOB_SQL,
                {"tenant_id": tenant, "job_id": job_id, "worker_id": worker_id, "error": error, "retry_at": when},
            )
            row = _one(cur)
        if row is None:
            raise WorkflowConflict(f"job {job_id} is not held by {worker_id}")
        return _job(row)

    # Timers (D7). due/fire/cancel take tenant_id as a keyword, like claim: strict RLS needs it.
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
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return schedule_timer_in_transaction(cur, tenant_id=tenant, workflow_id=workflow_id, kind=kind,
                                                 run_at=run_at, deadline_at=deadline_at, idempotency_key=idempotency_key)

    def due_timers(self, *, limit: int = 100, tenant_id: str | None = None, now: datetime | None = None) -> list[WorkflowTimer]:
        """Pending timers with run_at <= NOW() of one tenant, oldest first. `now` replaces the DB clock (tests only)."""
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return due_timers_in_transaction(cur, tenant_id=tenant, limit=limit, now=now)

    def fire_timer(self, timer_id: str, *, tenant_id: str | None = None) -> WorkflowTimer:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return set_timer_in_transaction(cur, tenant_id=tenant, timer_id=timer_id, status=TIMER_FIRED)

    def cancel_timer(self, timer_id: str, *, tenant_id: str | None = None) -> WorkflowTimer:
        tenant = _require_tenant(tenant_id)
        with tenant_transaction(self._connect, tenant) as cur:
            return set_timer_in_transaction(cur, tenant_id=tenant, timer_id=timer_id, status=TIMER_CANCELLED)


_TIMER_COLUMNS = "id::text, tenant_id::text, workflow_id, kind, run_at, deadline_at, idempotency_key, status"
SCHEDULE_TIMER_SQL = f"""
INSERT INTO meta_workflow_timers (tenant_id, workflow_id, kind, run_at, deadline_at, idempotency_key)
VALUES (%(tenant_id)s, %(workflow_id)s, %(kind)s, %(run_at)s, %(deadline_at)s, %(idempotency_key)s)
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
RETURNING {_TIMER_COLUMNS}
"""
FIND_TIMER_BY_KEY_SQL = f"""SELECT {_TIMER_COLUMNS} FROM meta_workflow_timers
WHERE tenant_id = %(tenant_id)s AND idempotency_key = %(idempotency_key)s"""
FIND_TIMER_SQL = f"""SELECT {_TIMER_COLUMNS} FROM meta_workflow_timers
WHERE tenant_id = %(tenant_id)s AND id = %(timer_id)s"""
TENANT_DUE_TIMERS_SQL = f"""
SELECT {_TIMER_COLUMNS} FROM meta_workflow_timers
WHERE tenant_id = %(tenant_id)s AND status = 'pending' AND run_at <= COALESCE(%(now)s::timestamptz, NOW())
ORDER BY run_at, id
FOR UPDATE SKIP LOCKED
LIMIT %(limit)s
"""
TENANT_DUE_TIMERS_OF_KINDS_SQL = f"""
SELECT {_TIMER_COLUMNS} FROM meta_workflow_timers
WHERE tenant_id = %(tenant_id)s AND status = 'pending' AND run_at <= COALESCE(%(now)s::timestamptz, NOW())
  AND kind = ANY(%(kinds)s::text[])
ORDER BY run_at, id
FOR UPDATE SKIP LOCKED
LIMIT %(limit)s
"""
SET_TIMER_SQL = f"""
UPDATE meta_workflow_timers SET status = %(status)s
WHERE tenant_id = %(tenant_id)s AND id = %(timer_id)s AND status = 'pending'
RETURNING {_TIMER_COLUMNS}
"""
PENDING_TIMERS_FOR_WORKFLOW_SQL = f"""
SELECT {_TIMER_COLUMNS} FROM meta_workflow_timers
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s AND status = 'pending'
ORDER BY run_at, id
FOR UPDATE
"""
_UUID_TEXT = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
CR_WORKFLOW_ID = re.compile(r"^cr:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$")
# campaign_write_requests keeps the legacy RLS policy: app.meta_tenant_rls = 'on' plus the tenant filter in SQL.
CR_OF_TENANT_SQL = """SELECT set_config('app.meta_tenant_rls', 'on', true), set_config('app.tenant_id', %(tenant_id)s, true),
EXISTS (SELECT 1 FROM campaign_write_requests WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s::uuid)"""


def timer_workflow_cr(workflow_id: str) -> str | None:
    """The CR id of a "cr:<uuid>" workflow id, else None."""
    found = CR_WORKFLOW_ID.fullmatch(str(workflow_id or ""))
    return found.group(1).lower() if found else None


def _timer(row: Mapping[str, Any]) -> WorkflowTimer:
    return WorkflowTimer(
        timer_id=str(row["id"]), workflow_id=row["workflow_id"], tenant_id=str(row["tenant_id"]), kind=row["kind"],
        run_at=row["run_at"], deadline_at=row["deadline_at"], idempotency_key=row["idempotency_key"],
        status=row["status"],
    )


def schedule_timer_in_transaction(
    cur: Any,
    *,
    tenant_id: str,
    workflow_id: str,
    kind: str,
    run_at: datetime,
    deadline_at: datetime,
    idempotency_key: str,
) -> WorkflowTimer:
    """schedule_timer on a cursor whose transaction set app.tenant_id, so a timer commits with the CR transition
    that needs it. A second call with the same (tenant, key) returns the first timer unchanged.

    A "cr:<uuid>" workflow must be a CR of this tenant (WorkflowNotFound otherwise, no timer). Other workflow ids
    may get a timer before their workflow starts, as in the D0 contract (proposal)."""
    tenant = _require_tenant(tenant_id)
    key = _require_key("idempotency_key", idempotency_key)
    wid = _require_workflow_id(workflow_id)
    if not str(kind or "").strip():
        raise WorkflowError("timer kind is required")
    run_at = as_utc("run_at", run_at)
    deadline_at = as_utc("deadline_at", deadline_at)
    if deadline_at < run_at:
        raise ValueError("deadline_at must not be before run_at")
    cr_id = timer_workflow_cr(wid)
    if cr_id is not None:
        cur.execute(CR_OF_TENANT_SQL, {"tenant_id": tenant, "cr_id": cr_id})
        row = cur.fetchone()
        if not row or not row[-1]:
            raise WorkflowNotFound(f"workflow {wid} is not a change request of tenant {tenant}")
    cur.execute(SCHEDULE_TIMER_SQL, {"tenant_id": tenant, "workflow_id": wid, "kind": kind, "run_at": run_at,
                                     "deadline_at": deadline_at, "idempotency_key": key})
    row = _one(cur)
    if row is None:
        cur.execute(FIND_TIMER_BY_KEY_SQL, {"tenant_id": tenant, "idempotency_key": key})
        row = _one(cur)
        if row is None:
            raise WorkflowError(f"timer with key {key!r} disappeared after conflict")
    return _timer(row)


def due_timers_in_transaction(cur: Any, *, tenant_id: str, limit: int = 100, now: datetime | None = None) -> list[WorkflowTimer]:
    """Due timers of one tenant, row-locked with SKIP LOCKED until the caller's transaction ends: a second worker
    running this at the same time gets the other timers, never the same one."""
    tenant = _require_tenant(tenant_id)
    when = as_utc("now", now) if now is not None else None
    cur.execute(TENANT_DUE_TIMERS_SQL, {"tenant_id": tenant, "limit": max(0, int(limit)), "now": when})
    return [_timer(row) for row in _rows(cur)]


def claim_due_timers_in_transaction(cur: Any, *, tenant_id: str, limit: int = 100, now: datetime | None = None,
                                    kinds: Sequence[str] | None = None) -> list[WorkflowTimer]:
    """Take the due timers of one tenant and mark them fired in the caller's transaction (SKIP LOCKED): the claim
    and the work it triggers commit or roll back together, and two workers never take the same timer.
    `kinds` limits the claim to the timers one pass handles (the executor and the D8 verify pass)."""
    if kinds is None:
        due = due_timers_in_transaction(cur, tenant_id=tenant_id, limit=limit, now=now)
    else:
        tenant = _require_tenant(tenant_id)
        when = as_utc("now", now) if now is not None else None
        cur.execute(TENANT_DUE_TIMERS_OF_KINDS_SQL, {"tenant_id": tenant, "limit": max(0, int(limit)), "now": when,
                                                     "kinds": list(kinds)})
        due = [_timer(row) for row in _rows(cur)]
    return [set_timer_in_transaction(cur, tenant_id=tenant_id, timer_id=t.timer_id, status=TIMER_FIRED) for t in due]


def set_timer_in_transaction(cur: Any, *, tenant_id: str, timer_id: str, status: str) -> WorkflowTimer:
    """pending -> fired / cancelled. A timer that is no longer pending is returned as it is; a timer that does not
    exist in this tenant raises WorkflowNotFound (proposal)."""
    tenant = _require_tenant(tenant_id)
    if status not in (TIMER_FIRED, TIMER_CANCELLED):
        raise ValueError("timer status must be fired or cancelled")
    if not _UUID_TEXT.fullmatch(str(timer_id or "")):
        raise WorkflowNotFound(str(timer_id))
    cur.execute(SET_TIMER_SQL, {"tenant_id": tenant, "timer_id": timer_id, "status": status})
    row = _one(cur)
    if row is None:
        cur.execute(FIND_TIMER_SQL, {"tenant_id": tenant, "timer_id": timer_id})
        row = _one(cur)
        if row is None:
            raise WorkflowNotFound(str(timer_id))
    return _timer(row)


def cancel_workflow_timers_in_transaction(cur: Any, *, tenant_id: str, workflow_id: str) -> list[WorkflowTimer]:
    """Cancel every pending timer of one workflow (a CR that ended or was cancelled)."""
    tenant = _require_tenant(tenant_id)
    cur.execute(PENDING_TIMERS_FOR_WORKFLOW_SQL, {"tenant_id": tenant, "workflow_id": workflow_id})
    pending = [_timer(row) for row in _rows(cur)]
    return [set_timer_in_transaction(cur, tenant_id=tenant, timer_id=t.timer_id, status=TIMER_CANCELLED) for t in pending]


def claim_in_transaction(
    cur: Any, *, worker_id: str, job_types: Iterable[str] | None = None, lease: timedelta = DEFAULT_LEASE
) -> WorkflowJob | None:
    """REAP_DEAD_JOBS_SQL then CLAIM_JOB_SQL on a cursor whose transaction set app.tenant_id."""
    cur.execute(REAP_DEAD_JOBS_SQL)
    cur.execute(
        CLAIM_JOB_SQL,
        {"worker_id": worker_id, "lease": lease, "job_types": list(job_types) if job_types is not None else None},
    )
    row = _one(cur)
    return _job(row) if row else None
