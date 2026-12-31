"""S2-2: one background pass over the GĐ3 change-request life cycle (stub mode; S2-3 real-write mode below).

    python -m ptt_meta.gd3_worker --once

Works only when PTT_META_AGENT_GD3_WORKER_ENABLED=1 and the S2-1 runtime stub is on
(PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED=1 and PTT_META_CAMPAIGN_WRITE_STUB=1); otherwise it logs "disabled" and exits 0
without writing anything. One worker at a time: a session advisory lock on its own connection, held for the whole
pass ("locked" and exit 0 when another worker has it). K0 is checked before the pass, before each tenant and before
each step; when engaged nothing more is sent.

Per active tenant, in this order, with a write gate on MetaWriteMock (never a transport) and the database reader:
1. policy check of recommendation DRAFTs never checked (the ones Nest left "pending" when cr_api did not answer);
2. expire_overdue_approvals; 3. resume_held_crs_live; 4. run_executor_pass; 5. run_verify_pass;
6. expire_rollback_proposals, then run_rollback_pass.
Steps 2 and 3 also run inside run_executor_pass; every one of these functions is idempotent, so running them again is
safe. A step whose flags are off is skipped and logged; an error in one tenant is recorded and the next tenant runs.
Audit events of the pass carry request_id = run_id. Logs are JSON without tokens or personal data.
No Meta, no model, no network in stub mode.

S2-3: with PTT_META_AGENT_GD3_REAL_WRITE_ENABLED=1 and the rest of campaign_write.real_write_mode (and the runtime stub
flag off), the same pass runs with the gate on GraphWriteTransport (real Meta writes for the pilot ad accounts only),
GraphReader and the daily_performance metrics. Both runtime flags on: no real transport (cr_api_runtime.runtime_mode).
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, ContextManager, Iterator, Mapping, Sequence

from ptt_meta.agent_flags import gd3_worker_enabled, kill_k0_engaged
from ptt_meta.change_requests import ChangeRequestError, _InMemoryUnit

logger = logging.getLogger("ptt_meta.gd3_worker")

WORKER_ACTOR = "system:gd3_worker"
# Session advisory lock of the worker (one bigint, fixed): pg_try_advisory_lock / pg_advisory_unlock.
WORKER_LOCK_KEY = 0x5032_4733_574B
DISABLED_CODES = frozenset({"executor_disabled", "verify_disabled", "rollback_disabled", "cr_core_disabled",
                            "policy_live_disabled", "cr_approval_disabled"})
STEPS = ("policy_check", "expire_approvals", "resume_held", "executor", "verify", "rollback")

PENDING_DRAFTS_SQL = """
SELECT id::text FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s::uuid AND status = 'DRAFT' AND recommendation_id IS NOT NULL
  AND policy_evaluation_id IS NULL
ORDER BY created_at, id
LIMIT %(limit)s
"""


@dataclass
class WorkerRun:
    run_id: str
    outcome: str = "done"  # done / disabled / locked / k0
    tenants: list[str] = field(default_factory=list)
    steps: list[dict[str, Any]] = field(default_factory=list)
    errors: list[dict[str, Any]] = field(default_factory=list)


def _log(event: str, **fields: Any) -> None:
    logger.info(json.dumps({"event": event, **fields}, ensure_ascii=False, sort_keys=True, default=str))


def persist_target() -> bool:
    """meta_api_calls rows go through ptt_jobs.db.pg_connection, whose fallback is a local default database; the
    worker logs calls only when DATABASE_URL / PTT_DATABASE_URL name the target explicitly."""
    import os

    return any((os.environ.get(name) or "").strip() for name in ("DATABASE_URL", "PTT_DATABASE_URL"))


def worker_enabled(environ: Mapping[str, str]) -> bool:
    """The worker flag and a runtime: the stub, or S2-3 real-write mode (checked here with K0 left aside, so an engaged
    K0 is reported as "k0" by run_once, never as "disabled")."""
    from ptt_meta.agent_flags import KILL_K0
    from ptt_meta.cr_api_runtime import RUNTIME_OFF, runtime_mode

    return gd3_worker_enabled(environ) and runtime_mode({**dict(environ), KILL_K0: "0"}) != RUNTIME_OFF


@contextmanager
def pg_session_lock(connect: Callable[[], Any], key: int = WORKER_LOCK_KEY) -> Iterator[bool]:
    """pg_try_advisory_lock on a connection kept for the whole pass; released (and the connection closed) after."""
    conn = connect()
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT pg_try_advisory_lock(%s)", (key,))
            got = bool(cur.fetchone()[0])
        try:
            yield got
        finally:
            if got:
                with conn.cursor() as cur:
                    cur.execute("SELECT pg_advisory_unlock(%s)", (key,))
    finally:
        conn.close()


def pending_drafts(repo: Any, tenant: str, limit: int) -> list[str]:
    from ptt_meta.cr_server_inputs import legacy_rls

    with repo.unit(tenant) as unit:
        if isinstance(unit, _InMemoryUnit):
            rows = sorted((str(row.get("created_at") or ""), cr) for (owner, cr), row in unit.store.rows.items()
                          if owner == unit.tenant and row.get("status") == "DRAFT" and row.get("recommendation_id")
                          and not row.get("policy_evaluation_id"))
            return [cr for _, cr in rows][: max(0, limit)]
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(PENDING_DRAFTS_SQL, {"tenant_id": unit.tenant, "limit": limit})
        return [str(r[0]) for r in unit.cur.fetchall()]


def worker_facts(repo: Any, tenant: str, now: datetime) -> Callable[[Mapping[str, Any], Sequence[Any]], dict[str, Any]]:
    """Server facts for a CR the worker drives: caps from the CR creator's current roles in tenant_role_assignments,
    the CR's own client as scope (the creator was inside it when the CR was made; Nest checked it), data age from the
    newest snapshot. Read in its own tenant transaction."""
    from ptt_meta.cr_api_facts import server_facts

    def facts(row: Mapping[str, Any], _items: Sequence[Any] = ()) -> dict[str, Any]:
        with repo.unit(tenant) as unit:
            return server_facts(unit, row, actor=str(row.get("submitted_by") or ""),
                                client_scope=[str(row.get("client_id") or "")], now=now)

    return facts


def _policy_check_drafts(repo: Any, tenant: str, *, stores: Mapping[str, Any], environ: Mapping[str, str],
                         now: datetime, limit: int) -> dict[str, Any]:
    from ptt_meta.cr_server_inputs import lock_cr_row, run_policy_check_server

    facts = worker_facts(repo, tenant, now)
    done: list[tuple[str, str]] = []
    errors: list[tuple[str, str]] = []
    for cr in pending_drafts(repo, tenant, limit):
        with repo.unit(tenant) as unit:
            row = lock_cr_row(unit, cr)
        if row is None or row.get("status") != "DRAFT":
            continue
        try:
            result = run_policy_check_server(repo, tenant_id=tenant, cr_id=cr, fresh_facts=facts(row), stores=stores,
                                             actor_id=WORKER_ACTOR, environ=environ, now=now)
        except ChangeRequestError as exc:
            if exc.code in DISABLED_CODES:
                raise
            errors.append((cr, exc.code))
            continue
        done.append((cr, result.states[-1] if result.states else ""))
    return {"count": len(done), "results": done, "errors": errors}


def run_tenant(repo: Any, tenant: str, *, environ: Mapping[str, str], kill_store: Any, breaker_store: Any,
               clock: Callable[[], datetime], run_id: str, limit: int = 100,
               gate_factory: Callable[[], Any] | None = None) -> tuple[list[dict[str, Any]], bool]:
    """The six steps for one tenant. Returns (step records, stopped_by_k0). S2-3 real-write mode: the gate on
    GraphWriteTransport, its GraphReader for verify / rollback and the daily_performance metrics for checkpoints."""
    from ptt_meta.cr_api_runtime import RUNTIME_REAL, TenantStubReader, runtime_mode, stub_write_gate
    from ptt_meta.cr_approvals import expire_overdue_approvals
    from ptt_meta.cr_rollback import expire_rollback_proposals, run_rollback_pass
    from ptt_meta.cr_verify import run_verify_pass
    from ptt_meta.executor import resume_held_crs_live, run_executor_pass
    from ptt_meta.graph_write_transport import is_graph_write_transport
    from ptt_meta.real_write_runtime import daily_performance_metrics, real_write_gate

    now = clock()
    real = runtime_mode(environ) == RUNTIME_REAL
    if gate_factory:
        gate = gate_factory()
    elif real:
        gate = real_write_gate(environ, kill_switch_store=kill_store, breaker_store=breaker_store, repo=repo,
                               clock=clock, persist_calls=persist_target())
    else:
        gate = stub_write_gate(environ, kill_switch_store=kill_store, breaker_store=breaker_store, repo=repo,
                               clock=clock, persist_calls=persist_target())
    transport = getattr(gate, "transport", None)
    if real and is_graph_write_transport(transport):
        reader: Any = transport.reader.for_tenant(tenant)
        metrics = daily_performance_metrics(repo)
    else:
        reader = TenantStubReader(repo, tenant)
        metrics = None
    facts = worker_facts(repo, tenant, now)
    stores = {"kill_switch_store": kill_store, "breaker_store": breaker_store, "write_gate": gate}
    worker_id = f"gd3_worker:{run_id}"
    common = {"tenant_id": tenant, "environ": environ, "now": now, "limit": limit}

    def rollback_step() -> dict[str, Any]:
        expired = expire_rollback_proposals(repo, **common)
        passed = run_rollback_pass(repo, gate=gate, reader=reader, fresh_facts=facts, kill_switch_store=kill_store,
                                   breaker_store=breaker_store, worker_id=worker_id, **common)
        return {"count": len(expired) + len(passed.results) + len(passed.settled) + len(passed.cancelled),
                "errors": list(passed.errors)}

    steps: list[tuple[str, Callable[[], dict[str, Any]]]] = [
        ("policy_check", lambda: _policy_check_drafts(repo, tenant, stores=stores, environ=environ, now=now,
                                                      limit=limit)),
        ("expire_approvals", lambda: {"count": len(expire_overdue_approvals(repo, **common))}),
        ("resume_held", lambda: {"count": len(resume_held_crs_live(
            repo, gate=gate, fresh_facts=facts, kill_switch_store=kill_store, breaker_store=breaker_store,
            **common))}),
        ("executor", lambda: (lambda p: {"count": len(p.results), "errors": list(p.errors)})(run_executor_pass(
            repo, gate=gate, fresh_facts=facts, kill_switch_store=kill_store, breaker_store=breaker_store,
            worker_id=worker_id, **common))),
        ("verify", lambda: (lambda p: {"count": len(p.verified) + len(p.checkpoints), "errors": list(p.errors)})(
            run_verify_pass(repo, reader=reader, metrics=metrics, breaker_store=breaker_store, fresh_facts=facts,
                            stores=stores, **common))),
        ("rollback", rollback_step),
    ]
    records: list[dict[str, Any]] = []
    for name, step in steps:
        if kill_k0_engaged(environ):
            _log("k0", run_id=run_id, tenant_id=tenant, step=name)
            return records, True
        try:
            out = step()
        except ChangeRequestError as exc:
            if exc.code not in DISABLED_CODES:
                raise
            record = {"tenant_id": tenant, "step": name, "skipped": exc.code}
            _log("step_skipped", run_id=run_id, **record)
            records.append(record)
            continue
        record = {"tenant_id": tenant, "step": name, "count": int(out.get("count") or 0),
                  "errors": [list(e) for e in out.get("errors") or []]}
        _log("step", run_id=run_id, **record)
        records.append(record)
    return records, False


def run_once(repo: Any, *, environ: Mapping[str, str], tenants: Callable[[], list[str]],
             lock: Callable[[], ContextManager[bool]], kill_store: Any, breaker_store: Any,
             clock: Callable[[], datetime] | None = None, limit: int = 100, run_id: str | None = None,
             gate_factory: Callable[[], Any] | None = None) -> WorkerRun:
    """One pass. Never raises for one tenant: its error is recorded and the next tenant runs."""
    from ptt_meta.audit_stub import audit_request
    from ptt_meta.workflow_port import utc_now

    run = WorkerRun(run_id=run_id or uuid.uuid4().hex)
    env = dict(environ)
    from ptt_meta.agent_flags import GD3_WORKER
    from ptt_meta.feature_flag_runtime import current_flag_reader, env_decision

    if env_decision(env.get(GD3_WORKER)) == "locked_off" or (not worker_enabled(env) and current_flag_reader() is None):
        run.outcome = "disabled"
        _log("disabled", run_id=run.run_id)
        return run
    if kill_k0_engaged(env):
        run.outcome = "k0"
        _log("k0", run_id=run.run_id)
        return run
    with lock() as got:
        if not got:
            run.outcome = "locked"
            _log("locked", run_id=run.run_id)
            return run
        tick = clock or utc_now
        _log("start", run_id=run.run_id)
        with audit_request(run.run_id):
            for tenant in tenants():
                if kill_k0_engaged(env):
                    run.outcome = "k0"
                    _log("k0", run_id=run.run_id, tenant_id=tenant)
                    break
                from ptt_meta.feature_flag_runtime import set_runtime_tenant

                set_runtime_tenant(tenant)
                if not worker_enabled(env):
                    _log("disabled", run_id=run.run_id, tenant_id=tenant)
                    continue
                run.tenants.append(tenant)
                try:
                    records, stopped = run_tenant(repo, tenant, environ=env, kill_store=kill_store,
                                                  breaker_store=breaker_store, clock=tick, run_id=run.run_id,
                                                  limit=limit, gate_factory=gate_factory)
                except Exception as exc:
                    code = exc.code if isinstance(exc, ChangeRequestError) else exc.__class__.__name__
                    run.errors.append({"tenant_id": tenant, "code": code})
                    _log("tenant_error", run_id=run.run_id, tenant_id=tenant, code=code)
                    continue
                run.steps.extend(records)
                if stopped:
                    run.outcome = "k0"
                    break
        _log("end", run_id=run.run_id, outcome=run.outcome, tenants=len(run.tenants), errors=len(run.errors))
    return run


def main(argv: Sequence[str] | None = None) -> int:
    import os

    parser = argparse.ArgumentParser(prog="python -m ptt_meta.gd3_worker")
    parser.add_argument("--once", action="store_true", required=True, help="run one pass and exit")
    parser.add_argument("--limit", type=int, default=100)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stderr)
    env = dict(os.environ)
    from ptt_meta.agent_flags import GD3_WORKER
    from ptt_meta.feature_flag_runtime import env_decision, install_flag_reader, pg_flag_reader, set_runtime_tenant

    decision = env_decision(env.get(GD3_WORKER))
    db_configured = any(
        (os.environ.get(name) or "").strip()
        for name in ("PTT_META_GD3_API_DATABASE_URL", "DATABASE_URL", "PTT_META_TENANT_TEST_DATABASE_URL")
    )
    # Env unset may read the DB. Without a database URL the old fail-closed path stays: disabled, no connection.
    if decision == "locked_off" or (decision != "on" and not db_configured):
        _log("disabled", run_id=None)
        return 0

    import psycopg2

    from ptt_meta.change_requests import PostgresChangeRequestRepository
    from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
    from ptt_meta.cr_api import database_url
    from ptt_meta.kill_switches import PostgresKillSwitchStore
    from ptt_meta.workflow_worker import list_active_tenants

    url = database_url()

    def connect() -> Any:
        return psycopg2.connect(url)

    reader_conn = None
    try:
        if db_configured:
            try:
                reader_conn = connect()
                install_flag_reader(pg_flag_reader(reader_conn))
            except Exception:
                _log("disabled", run_id=None)
                return 0
        if not worker_enabled(env):
            _log("disabled", run_id=None)
            return 0
        run = run_once(PostgresChangeRequestRepository(connect), environ=env, tenants=lambda: list_active_tenants(connect),
                       lock=lambda: pg_session_lock(connect), kill_store=PostgresKillSwitchStore(connect),
                       breaker_store=PostgresCircuitBreakerStore(connect), limit=args.limit)
        return 1 if run.errors else 0
    finally:
        set_runtime_tenant(None)
        install_flag_reader(None)
        if reader_conn is not None:
            try:
                reader_conn.close()
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
