"""One worker pass over the active tenants (GĐ3 decision after D1 review: no BYPASSRLS).

The workflow tables use strict tenant RLS, so a worker only sees the jobs and timers of the
tenant set in app.tenant_id. A pass therefore loops over tenants with status 'active' (ordered
by id) and, per tenant, runs one transaction:

    BEGIN; set_config('app.tenant_id', tenant, true); REAP_DEAD_JOBS_SQL; CLAIM_JOB_SQL;
    DUE_TIMERS_SQL; COMMIT

A failure in one tenant rolls back that tenant only and the pass goes on. D2 ships the function
and its tests; nothing runs it yet (no background loop, not wired into ptt-worker). Timer
handling itself is D7: the due timers are only returned here.
No LLM, no network.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Callable, Iterable

from ptt_meta.workflow_port import (
    DEFAULT_LEASE,
    DUE_TIMERS_SQL,
    WorkflowJob,
    _rows,
    claim_in_transaction,
    tenant_transaction,
)

ACTIVE_TENANTS_SQL = "SELECT id::text FROM tenants WHERE status = 'active' ORDER BY id"


@dataclass
class WorkerPass:
    jobs: list[tuple[str, WorkflowJob]] = field(default_factory=list)
    due_timers: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    errors: list[tuple[str, str]] = field(default_factory=list)


def list_active_tenants(connect: Callable[[], Any]) -> list[str]:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute(ACTIVE_TENANTS_SQL)
            tenants = [row[0] for row in cur.fetchall()]
        conn.commit()
        return tenants
    finally:
        conn.close()


def run_worker_pass_per_tenant(
    connect: Callable[[], Any],
    *,
    worker_id: str,
    tenants: Iterable[str] | None = None,
    job_types: Iterable[str] | None = None,
    lease: timedelta = DEFAULT_LEASE,
    timer_limit: int = 100,
) -> WorkerPass:
    """Claim at most one job and read the due timers of every active tenant, one transaction each.
    `tenants` overrides the tenants query (for callers that cannot read the tenants table)."""
    result = WorkerPass()
    wanted = list(job_types) if job_types is not None else None
    for tenant in list(tenants) if tenants is not None else list_active_tenants(connect):
        try:
            with tenant_transaction(connect, tenant) as cur:
                job = claim_in_transaction(cur, worker_id=worker_id, job_types=wanted, lease=lease)
                cur.execute(DUE_TIMERS_SQL, {"limit": timer_limit})
                timers = _rows(cur)
        except Exception as exc:  # one tenant's failure must not stop the others
            result.errors.append((tenant, f"{type(exc).__name__}: {exc}"[:500]))
            continue
        if job is not None:
            result.jobs.append((tenant, job))
        result.due_timers.extend((tenant, timer) for timer in timers)
    return result
