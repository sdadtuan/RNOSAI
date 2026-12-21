"""GĐ3 D7 part B: deterministic executor for approved ChangeRequests (T3.2, T3.3, FR-8.1, FR-8.5, FR-8.6, AC-1, AC-9).

SCHEDULED -> QUEUED -> (pre_execute policy) -> EXECUTING -> SUCCESS / PARTIAL / FAILED, EXECUTING -> DRAFT on
E_CONFLICT, QUEUED -> ON_HOLD when pre_execute or the pilot gate holds, ON_HOLD -> SCHEDULED / EXPIRED.

Rules kept here:
- Behind PTT_META_AGENT_CR_CORE_ENABLED + PTT_META_AGENT_EXECUTOR_ENABLED + PTT_META_AGENT_WRITE_GATEWAY_ENABLED +
  PTT_META_AGENT_POLICY_LIVE_ENABLED; any of them off -> ExecutorDisabled, nothing changes, nothing is sent.
- Every write goes through WriteQuotaGate built on a MetaWriteMock (D7 has no HTTP transport).
- No DB transaction stays open while the (mock) Meta call runs: claim + intent, then per item a short "dispatching"
  mark, the call outside any transaction, and a short transaction recording the result. A worker that dies after
  the call resends the same meta_call_key and gets the mock's replay.
- meta_response is only ever merged (cr_server_inputs.merge_meta_response), under meta_response.execution.
- Policy inputs are built on the server (cr_server_inputs); the time is the server clock in the CR's timezone.
Verify / MONITORING / rollback are D8; nothing here creates a rollback or compensation CR.
No LLM, no network.
"""
from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Callable, Mapping, Sequence

from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.change_requests import (
    TERMINAL_STATES,
    ChangeRequestError,
    _InMemoryUnit,
    _require_uuid,
    cr_core_enabled,
    refuse_expired_rollback,
    transition_in_unit,
    workflow_id_for,
)
from ptt_meta.experiments import note_contamination
from ptt_meta.kill_switches import HOLD_MAX_DURATION
from ptt_meta.cr_server_inputs import (
    EXECUTOR_FLAG,
    ExecutorDisabled,
    attach_experiment_lock,
    build_policy_action,
    build_policy_context,
    cr_items,
    executor_enabled,
    item_expected,
    item_target,
    legacy_rls,
    lock_cr_row,
    merge_meta_response,
    normalize_value,
    server_params,
    write_field,
)
from ptt_meta.workflow_port import (
    DEFAULT_LEASE,
    TIMER_PENDING,
    WorkflowTimer,
    as_utc,
    WorkflowNotFound,
    cancel_workflow_timers_in_transaction,
    claim_due_timers_in_transaction,
    schedule_timer_in_transaction,
)

FLAG = EXECUTOR_FLAG
CR_CORE_FLAG = "PTT_META_AGENT_CR_CORE_ENABLED"
WRITE_GATEWAY_FLAG = "PTT_META_AGENT_WRITE_GATEWAY_ENABLED"
POLICY_LIVE_FLAG = "PTT_META_AGENT_POLICY_LIVE_ENABLED"
REQUIRED_FLAGS = (CR_CORE_FLAG, FLAG, WRITE_GATEWAY_FLAG, POLICY_LIVE_FLAG)

EXECUTOR_ACTOR = "system:executor"
HOLD_ACTOR = "system:hold_recheck"
# Item status in change_request_items (proposal; the column has no CHECK).
ITEM_PENDING = "pending"
ITEM_APPLIED = "applied"
ITEM_FAILED = "failed"
ITEM_SKIPPED = "skipped"
ITEM_UNKNOWN = "unknown"
ITEM_FINAL = frozenset({ITEM_APPLIED, ITEM_FAILED, ITEM_SKIPPED, ITEM_UNKNOWN})

# Timer kinds (proposal).
TIMER_APPROVAL_SLA = "approval_sla"
TIMER_EXECUTE_AFTER = "execute_after"
TIMER_BLACKOUT_END = "blackout_end"
TIMER_ON_HOLD_EXPIRY = "on_hold_expiry"
TIMER_EDIT_GAP_RETRY = "edit_gap_retry"
TIMER_KINDS = (TIMER_APPROVAL_SLA, TIMER_EXECUTE_AFTER, TIMER_BLACKOUT_END, TIMER_ON_HOLD_EXPIRY, TIMER_EDIT_GAP_RETRY)

E_CONFLICT = "E_CONFLICT"
E_PRECONDITION_MISSING = "E_PRECONDITION_MISSING"
E_DEAD_LETTER = "E_DEAD_LETTER"
E_STUB_READ_FAILED = "E_STUB_READ_FAILED"
# S2-3 real-write mode: the live read before AC-9 failed (wait) / Meta has no such object / a dispatching item found
# on resume (never resent).
E_GRAPH_READ_FAILED = "E_GRAPH_READ_FAILED"
E_OBJECT_NOT_FOUND = "E_NOT_FOUND"
E_RESUMED_UNKNOWN = "E_RESUMED_UNKNOWN"
# Errors after which waiting helps (not a Meta failure): retry at retry_at.
_WAIT_ERRORS = frozenset({"E_EDIT_TOO_SOON", "E_QUOTA_EXHAUSTED", "E_RATE_LIMIT"})
# Emergency stop answered by the mock itself (K0 read from the process environment).
_BLOCKED_ERRORS = frozenset({"E_KILL_K0"})
_CANCELLABLE = ("SCHEDULED", "QUEUED", "ON_HOLD")
_REPLAY_STATES = frozenset({"SUCCESS", "PARTIAL", "MONITORING"}) | TERMINAL_STATES

ERROR_CODES = ("executor_disabled", "write_transport_not_allowed", "not_found", "status_conflict", "cancel_forbidden",
               "write_field_unknown")

FactsProvider = Callable[[Mapping[str, Any], Sequence[Mapping[str, Any]]], Mapping[str, Any]]


class ExecutorError(ChangeRequestError):
    pass


@dataclass(frozen=True)
class ItemResult:
    object_id: str
    field: str
    status: str
    error: str | None = None
    meta_call_key: str | None = None
    replayed: bool = False


@dataclass(frozen=True)
class ExecutionResult:
    cr_id: str
    status: str
    outcome: str  # success / partial / failed / draft / on_hold / waiting / not_due / busy / replayed / cancelled / expired / scheduled
    states: tuple[str, ...] = ()
    items: tuple[ItemResult, ...] = ()
    reason: str | None = None
    retry_at: datetime | None = None
    evaluation_id: str | None = None
    decision_code: str | None = None
    verify_required: bool = False
    replayed: bool = False


@dataclass
class ExecutorPass:
    results: list[ExecutionResult] = field(default_factory=list)
    timers: list[WorkflowTimer] = field(default_factory=list)
    errors: list[tuple[str, str]] = field(default_factory=list)


def missing_flags(environ: Mapping[str, str] | None = None) -> list[str]:
    from ptt_meta.policy_params import policy_live_enabled
    from ptt_meta.write_gateway import write_gateway_enabled

    state = {CR_CORE_FLAG: cr_core_enabled(environ), FLAG: executor_enabled(environ),
             WRITE_GATEWAY_FLAG: write_gateway_enabled(environ), POLICY_LIVE_FLAG: policy_live_enabled(environ)}
    return [name for name in REQUIRED_FLAGS if not state[name]]


def require_executor(environ: Mapping[str, str] | None = None) -> None:
    missing = missing_flags(environ)
    if missing:
        raise ExecutorDisabled(missing)


class LiveObjects:
    """S2-3 real-write mode: what _mock_of gives instead of a MetaWriteMock. _run_items fills `objects` from
    GraphReader right before the AC-9 check; it never writes anything."""

    live = True

    def __init__(self) -> None:
        self.objects: dict[str, dict[str, Any]] = {}


def _mock_of(gate: Any, environ: Mapping[str, str] | None = None) -> Any:
    """The MetaWriteMock behind a gate. D7 refuses any gate with a transport (no path to the real Graph API). S2-3:
    except a GraphWriteTransport (with no mock) while real_write_mode is on; a LiveObjects cache then stands for the
    mock."""
    from ptt_meta.campaign_write import real_write_mode
    from ptt_meta.graph_write_transport import is_graph_write_transport

    mock = getattr(gate, "_mock", None)
    transport = getattr(gate, "_transport", None)
    if transport is not None:
        if mock is None and is_graph_write_transport(transport) and real_write_mode(environ):
            return LiveObjects()
        raise ExecutorError("write_transport_not_allowed", "D7 writes only through WriteQuotaGate(mock=MetaWriteMock)")
    if mock is None:
        raise ExecutorError("write_transport_not_allowed", "D7 writes only through WriteQuotaGate(mock=MetaWriteMock)")
    return mock


def _live_reader(gate: Any, tenant: str, mock: Any) -> Any:
    """The tenant's GraphReader in real-write mode, else None."""
    if not getattr(mock, "live", False):
        return None
    return gate.transport.reader.for_tenant(tenant)


# --- small storage helpers (memory or Postgres unit) --------------------------------------------------------------

SET_ITEM_STATUS_SQL = """
UPDATE change_request_items SET status = %(status)s
WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s AND object_id = %(object_id)s
"""
SET_EXECUTION_SQL = """
UPDATE campaign_write_requests
SET executed_at = COALESCE(%(executed_at)s, executed_at), execution_error = COALESCE(%(error)s, execution_error),
    updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
"""
CRS_IN_STATES_SQL = """
SELECT id::text FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND status = ANY(%(states)s::text[])
ORDER BY created_at, id
LIMIT %(limit)s
"""
ACCOUNT_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended(%(key)s, 0))"

_process_locks: dict[tuple[str, str], threading.Lock] = {}
_process_locks_guard = threading.Lock()


def _account_lock(tenant: str, ad_account: str | None) -> threading.Lock:
    """One lock per (tenant, ad account) in this process: sends to one ad account never overlap (record_write_outcome
    expects its caller to serialize per ad account). Across processes the claim and dispatch transactions also take
    pg_advisory_xact_lock on the same key (proposal)."""
    key = (tenant, str(ad_account or ""))
    with _process_locks_guard:
        return _process_locks.setdefault(key, threading.Lock())


def _pg_account_lock(unit: Any, row: Mapping[str, Any]) -> None:
    if not isinstance(unit, _InMemoryUnit):
        unit.cur.execute(ACCOUNT_LOCK_SQL, {"key": f"meta_write:{unit.tenant}:{row.get('external_account_id') or ''}"})


def _set_item_status(unit: Any, cr_id: str, object_id: str, status: str) -> None:
    if isinstance(unit, _InMemoryUnit):
        for item in unit.store.items:
            if item["tenant_id"] == unit.tenant and item["cr_id"] == cr_id and item["object_id"] == object_id:
                item["status"] = status
        return
    unit.cur.execute(SET_ITEM_STATUS_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id, "object_id": object_id,
                                           "status": status})


def _set_execution(unit: Any, cr_id: str, *, executed_at: datetime | None = None, error: str | None = None) -> None:
    if isinstance(unit, _InMemoryUnit):
        row = unit.store.rows[(unit.tenant, cr_id)]
        if executed_at is not None:
            row["executed_at"] = executed_at
        if error is not None:
            row["execution_error"] = error
        return
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(SET_EXECUTION_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id, "executed_at": executed_at,
                                         "error": error})


def _crs_in_states(unit: Any, states: Sequence[str], limit: int) -> list[str]:
    if isinstance(unit, _InMemoryUnit):
        rows = [(row.get("created_at") or "", cr) for (tenant, cr), row in unit.store.rows.items()
                if tenant == unit.tenant and row["status"] in states]
        return [cr for _, cr in rows][:limit]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(CRS_IN_STATES_SQL, {"tenant_id": unit.tenant, "states": list(states), "limit": limit})
    return [str(r[0]) for r in unit.cur.fetchall()]


def schedule_timer_in_unit(unit: Any, *, cr_id: str, kind: str, run_at: datetime, deadline_at: datetime | None = None,
                           mark: str) -> WorkflowTimer:
    """Timer with key timer:<kind>:<cr_id>:<mark> (proposal), in the unit's transaction."""
    key = f"timer:{kind}:{cr_id}:{mark}"
    deadline = deadline_at or run_at
    if isinstance(unit, _InMemoryUnit):
        if (unit.tenant, cr_id) not in unit.store.rows:
            raise WorkflowNotFound(f"workflow cr:{cr_id} is not a change request of tenant {unit.tenant}")
        return unit.port.schedule_timer(workflow_id=workflow_id_for(cr_id), tenant_id=unit.tenant, kind=kind,
                                        run_at=run_at, deadline_at=deadline, idempotency_key=key)
    return schedule_timer_in_transaction(unit.cur, tenant_id=unit.tenant, workflow_id=workflow_id_for(cr_id), kind=kind,
                                         run_at=run_at, deadline_at=deadline, idempotency_key=key)


def cancel_timers_in_unit(unit: Any, cr_id: str) -> list[WorkflowTimer]:
    """Cancel the pending timers of a CR (it ended or was cancelled)."""
    wid = workflow_id_for(cr_id)
    if isinstance(unit, _InMemoryUnit):
        pending = [t for t in unit.store.workflow.timers.values()
                   if t.tenant_id == unit.tenant and t.workflow_id == wid and t.status == TIMER_PENDING]
        return [unit.port.cancel_timer(t.timer_id) for t in pending]
    return cancel_workflow_timers_in_transaction(unit.cur, tenant_id=unit.tenant, workflow_id=wid)


def due_timers_in_unit(unit: Any, now: datetime, limit: int, kinds: Sequence[str] = TIMER_KINDS) -> list[WorkflowTimer]:
    """Due timers of the tenant of the given kinds, marked fired in the same transaction (SKIP LOCKED: two workers
    never take one). The executor pass takes its own kinds only, so the D8 verify timers stay for the verify pass."""
    if isinstance(unit, _InMemoryUnit):
        due = [t for t in unit.store.workflow.timers.values()
               if t.tenant_id == unit.tenant and t.status == TIMER_PENDING and t.run_at <= now and t.kind in kinds]
        due = sorted(due, key=lambda t: (t.run_at, t.timer_id))[:limit]
        return [unit.port.fire_timer(t.timer_id) for t in due]
    return claim_due_timers_in_transaction(unit.cur, tenant_id=unit.tenant, limit=limit, now=now, kinds=kinds)


# --- execution record in meta_response.execution -----------------------------------------------------------------


def _execution(row: Mapping[str, Any]) -> dict[str, Any]:
    meta = row.get("meta_response") or {}
    value = meta.get("execution") if isinstance(meta, Mapping) else None
    return dict(value) if isinstance(value, Mapping) else {}


def _merge_execution(unit: Any, cr_id: str, row: Mapping[str, Any], **changes: Any) -> dict[str, Any]:
    """Update meta_response.execution key by key (the rest of meta_response is never touched)."""
    current = _execution(lock_cr_row(unit, cr_id) or row)
    items = dict(current.get("items") or {})
    for object_id, patch in (changes.pop("items", None) or {}).items():
        items[object_id] = {**dict(items.get(object_id) or {}), **dict(patch)}
    current.update(changes)
    if items:
        current["items"] = items
    merge_meta_response(unit, cr_id, {"execution": current})
    return current


def _unused_key(unit: Any, cr_id: str, prefix: str, start: int) -> tuple[str, int]:
    n = max(1, start)
    while unit.find_step(workflow_id_for(cr_id), f"{prefix}:{n}") is not None:
        n += 1
    return f"{prefix}:{n}", n


def meta_call_key(cr_id: str, object_id: str, field_name: str, cycle: int) -> str:
    """cr:<cr_id>:<object_id>:<field>:<cycle> (proposal); the same execution cycle always resends the same key."""
    return f"cr:{cr_id}:{object_id}:{field_name}:{cycle}"


def _server_now(now: datetime | None) -> datetime:
    from ptt_meta.cr_approvals import server_now

    return server_now(now)


def _facts(provider: FactsProvider | Mapping[str, Any] | None, row: Mapping[str, Any],
           items: Sequence[Mapping[str, Any]]) -> Mapping[str, Any]:
    if provider is None:
        return {}
    if callable(provider):
        return dict(provider(row, items) or {})
    return dict(provider)


def _audit(action: str, tenant: str, cr_id: str, before: Mapping[str, Any] | None, after: Mapping[str, Any],
           sink: AuditSink | None) -> None:
    record_audit(AuditEvent(action=action, actor=EXECUTOR_ACTOR, object_ref=cr_id, tenant_id=tenant,
                            before=dict(before) if before else None, after=dict(after)), sink)


# --- pre_execute --------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _PreExecute:
    proceed: bool
    evaluation_id: str | None
    decision_code: str
    reason_codes: tuple[str, ...]
    result: Mapping[str, Any]


def _pre_execute(unit: Any, row: Mapping[str, Any], items: Sequence[Mapping[str, Any]], *, gate: Any,
                 facts: Mapping[str, Any], stores: Mapping[str, Any], environ: Mapping[str, str] | None,
                 moment: datetime) -> _PreExecute:
    """evaluate_policy(stage="pre_execute") on server inputs, recorded in meta_policy_evaluations. GĐ3 D10: an
    auto-applied CR (no signatures) also needs its level and auto eligibility again, otherwise it is held."""
    from ptt_meta.autonomy_grant import GRANT_CTX_KEY
    from ptt_meta.autonomy_promotion import auto_recheck, resolve_grant
    from ptt_meta.meta_policy import evaluate_policy
    from ptt_meta.meta_policy_live import evaluation_row

    action = build_policy_action(row, items)
    ctx, _ = build_policy_context(row, items, fresh_facts=facts, stores={**stores, "write_gate": gate}, now=moment,
                                  environ=environ)
    params = server_params(unit, row, action, environ)
    attach_experiment_lock(unit, row, items, ctx, environ)
    grant = resolve_grant(unit, row, action, ctx, environ=environ, now=moment, params=params)
    if grant is not None:
        ctx[GRANT_CTX_KEY] = grant
    result = evaluate_policy(action, ctx, stage="pre_execute", params=params, environ=environ, now=moment)
    evaluation_id = unit.record_policy_evaluation(evaluation_row(
        tenant_id=unit.tenant, cr_id=str(row["id"]), recommendation_id=row.get("recommendation_id"), result=result))
    proceed = list(result.get("cr_path") or []) == ["EXECUTING"]
    if proceed:
        note_contamination(unit, row, ctx, action, now=moment, environ=environ)
    decision_code = str(result.get("decision_code"))
    reasons = tuple(result.get("reason_codes") or ())
    dropped = auto_recheck(row, result)
    if proceed and dropped is not None:
        proceed, decision_code = False, dropped
        reasons = reasons + (dropped,) + tuple(grant.reasons if grant is not None else ("l2_flag_off",))
    return _PreExecute(proceed, evaluation_id, decision_code, reasons, result)


def _blackout_end(result: Mapping[str, Any], row: Mapping[str, Any], moment: datetime) -> datetime | None:
    """Next end of the blackout window in the CR timezone (from the BLACKOUT check), as UTC."""
    for check in result.get("checks") or []:
        if check.get("rule_id") != "BLACKOUT" or not check.get("on_hold") or not check.get("hold_until_local"):
            continue
        tz_name = row.get("account_timezone")
        if not tz_name:
            return None
        try:
            from zoneinfo import ZoneInfo

            zone = ZoneInfo(str(tz_name))
            hour, minute = (int(x) for x in str(check["hold_until_local"]).split(":", 1))
        except Exception:
            return None
        local = moment.astimezone(zone)
        end = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if end <= local:
            end = end + timedelta(days=1)
        return as_utc("blackout_end", end)
    return None


def _hold(unit: Any, row: Mapping[str, Any], cr: str, *, from_state: str, cycle: int, moment: datetime,
          reason: str, detail: Mapping[str, Any], blackout_end: datetime | None = None) -> None:
    key, _ = _unused_key(unit, cr, f"exec:{cr}:on_hold", cycle)
    transition_in_unit(unit, cr_id=cr, from_state=from_state, to_state="ON_HOLD", idempotency_key=key,
                       actor_id=EXECUTOR_ACTOR, reason=reason)
    _merge_execution(unit, cr, row, hold={"reason": reason, "at": moment.isoformat(), **dict(detail)})
    schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_ON_HOLD_EXPIRY, run_at=moment + HOLD_MAX_DURATION,
                           mark=key.rsplit(":", 1)[1] + ":" + moment.isoformat())
    if blackout_end is not None:
        schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_BLACKOUT_END, run_at=blackout_end, mark=blackout_end.isoformat())


# --- main entry -----------------------------------------------------------------------------------------------------


def execute_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    gate: Any,
    fresh_facts: FactsProvider | Mapping[str, Any] | None = None,
    kill_switch_store: Any = None,
    breaker_store: Any = None,
    worker_id: str | None = None,
    lease: timedelta = DEFAULT_LEASE,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
    draft_data: Any = None,
    audience_source: Any = None,
) -> ExecutionResult:
    """Drive one CR as far as it can go now. SCHEDULED (due) -> QUEUED; QUEUED -> pre_execute -> pilot gate ->
    EXECUTING (or ON_HOLD); EXECUTING -> items in order through the gate -> SUCCESS / PARTIAL / FAILED / DRAFT.
    A finished CR returns its stored outcome (replayed). An EXECUTING CR whose lease is held by another live worker
    is left alone (busy); after the lease it is resumed with the same meta_call_keys."""
    require_executor(environ)
    from ptt_meta.audiences import audiences_enabled
    from ptt_meta.draft_gateway import draft_campaigns_enabled

    if audiences_enabled(environ):
        from ptt_meta import audiences

        tenant = _require_uuid("tenant_id", tenant_id)
        cr = _require_uuid("cr_id", cr_id)
        assert tenant is not None and cr is not None
        with repo.unit(tenant) as unit:
            found = lock_cr_row(unit, cr)
        if found is not None and audiences.is_audience_cr(found):
            return audiences.execute_audience_change_request(
                repo, tenant_id=tenant, cr_id=cr, gate=gate, source=audience_source, data=draft_data,
                fresh_facts=fresh_facts, kill_switch_store=kill_switch_store, breaker_store=breaker_store,
                environ=environ, now=now, audit_sink=audit_sink)
    if draft_campaigns_enabled(environ):
        from ptt_meta import draft_campaigns

        tenant = _require_uuid("tenant_id", tenant_id)
        cr = _require_uuid("cr_id", cr_id)
        assert tenant is not None and cr is not None
        if draft_campaigns.is_draft_cr(repo, tenant, cr):
            return draft_campaigns.execute_draft_change_request(
                repo, tenant_id=tenant, cr_id=cr, gate=gate, draft_data=draft_data, fresh_facts=fresh_facts,
                kill_switch_store=kill_switch_store, breaker_store=breaker_store, worker_id=worker_id, lease=lease,
                environ=environ, now=now, audit_sink=audit_sink)
    mock = _mock_of(gate, environ)
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    worker = (worker_id or "").strip() or f"executor:{uuid.uuid4().hex}"
    moment = _server_now(now)
    stores = {"kill_switch_store": kill_switch_store if kill_switch_store is not None else gate.kill_switch_store,
              "breaker_store": breaker_store if breaker_store is not None else gate.breaker_store}
    states: list[str] = []

    # (1) short transactions: SCHEDULED -> QUEUED, then pre_execute, pilot gate and the claim QUEUED -> EXECUTING.
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ExecutorError("not_found")
        status = row["status"]
        if status in _REPLAY_STATES or status not in ("SCHEDULED", "QUEUED", "EXECUTING"):
            return _stored(row, replayed=status in _REPLAY_STATES)
        refuse_expired_rollback(row, stage="execute", actor_id=EXECUTOR_ACTOR, audit_sink=audit_sink)
        _pg_account_lock(unit, row)
        execution = _execution(row)
        if status == "SCHEDULED":
            after = row.get("execute_after")
            if after is not None and as_utc("execute_after", after) > moment:
                schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_EXECUTE_AFTER, run_at=as_utc("execute_after", after),
                                       mark=as_utc("execute_after", after).isoformat())
                return ExecutionResult(cr, status, "not_due", retry_at=as_utc("execute_after", after))
            key, cycle = _unused_key(unit, cr, f"exec:{cr}:queued", int(execution.get("cycle") or 0) + 1)
            transition_in_unit(unit, cr_id=cr, from_state="SCHEDULED", to_state="QUEUED", idempotency_key=key,
                               actor_id=EXECUTOR_ACTOR, reason="execute_after_reached")
            _merge_execution(unit, cr, row, cycle=cycle, queued_at=moment.isoformat())
            states.append("QUEUED")
            status = "QUEUED"
    claimed: ExecutionResult | None = None
    if status == "QUEUED":
        claimed = _claim(repo, tenant, cr, gate=gate, mock=mock, fresh_facts=fresh_facts, stores=stores,
                         worker=worker, lease=lease, environ=environ, moment=moment, audit_sink=audit_sink)
        if claimed.status != "EXECUTING":
            return _with_states(claimed, states)
        states.extend(claimed.states)
    # (2) + (3) items outside any transaction, each result in its own short transaction.
    result = _run_items(repo, tenant, cr, gate=gate, mock=mock, stores=stores, worker=worker, lease=lease,
                        environ=environ, moment=moment, audit_sink=audit_sink)
    return _with_states(result, states, claimed)


def _with_states(result: ExecutionResult, before: Sequence[str], claimed: ExecutionResult | None = None) -> ExecutionResult:
    if not before and claimed is None:
        return result
    return ExecutionResult(result.cr_id, result.status, result.outcome, tuple(before) + result.states, result.items,
                           result.reason, result.retry_at, result.evaluation_id or (claimed and claimed.evaluation_id),
                           result.decision_code or (claimed and claimed.decision_code), result.verify_required,
                           result.replayed)


def _stored(row: Mapping[str, Any], *, replayed: bool) -> ExecutionResult:
    execution = _execution(row)
    items = tuple(ItemResult(oid, str(v.get("field")), str(v.get("state") or ITEM_PENDING), v.get("error"),
                             v.get("meta_call_key"), bool(v.get("replayed")))
                  for oid, v in sorted((execution.get("items") or {}).items()))
    outcome = "replayed" if replayed else str(row["status"]).lower()
    return ExecutionResult(str(row["id"]), str(row["status"]), outcome, (), items, execution.get("outcome_reason"),
                           verify_required=bool(execution.get("verify_required")), replayed=replayed)


def _claim(repo: Any, tenant: str, cr: str, *, gate: Any, mock: Any, fresh_facts: Any, stores: Mapping[str, Any],
           worker: str, lease: timedelta, environ: Mapping[str, str] | None, moment: datetime,
           audit_sink: AuditSink | None) -> ExecutionResult:
    from ptt_meta.campaign_write import campaign_write_allowed
    from ptt_meta.real_write_pilot import pilot_hold_reason

    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ExecutorError("not_found")
        if row["status"] != "QUEUED":
            return _stored(row, replayed=False) if row["status"] != "EXECUTING" else ExecutionResult(
                cr, "EXECUTING", "busy")
        refuse_expired_rollback(row, stage="pre_execute", actor_id=EXECUTOR_ACTOR, audit_sink=audit_sink)
        _pg_account_lock(unit, row)
        items = cr_items(unit, cr)
        field_name = write_field(row)
        execution = _execution(row)
        cycle = int(execution.get("cycle") or 1)
        # 30 s per object (3.8): wait for retry_at instead of holding (proposal).
        for item in items:
            error, retry_at, _, _ = gate.precheck_slot(tenant, str(row.get("external_account_id") or ""),
                                                       str(item["object_id"]))
            if error == "E_EDIT_TOO_SOON" and retry_at is not None:
                schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_EDIT_GAP_RETRY, run_at=retry_at, mark=retry_at.isoformat())
                _merge_execution(unit, cr, row, waiting={"reason": error, "retry_at": retry_at.isoformat()})
                return ExecutionResult(cr, "QUEUED", "waiting", reason=error, retry_at=retry_at)
        check = _pre_execute(unit, row, items, gate=gate, facts=_facts(fresh_facts, row, items), stores=stores,
                             environ=environ, moment=moment)
        if not check.proceed:
            _hold(unit, row, cr, from_state="QUEUED", cycle=cycle, moment=moment, reason=check.decision_code,
                  detail={"reason_codes": list(check.reason_codes), "evaluation_id": check.evaluation_id},
                  blackout_end=_blackout_end(check.result, row, moment))
            _audit("change_request.on_hold", tenant, cr, {"status": "QUEUED"},
                   {"status": "ON_HOLD", "reason": check.decision_code}, audit_sink)
            return ExecutionResult(cr, "ON_HOLD", "on_hold", ("ON_HOLD",), reason=check.decision_code,
                                   evaluation_id=check.evaluation_id, decision_code=check.decision_code)
        allowed, pilot_reason = campaign_write_allowed(client_id=str(row.get("client_id") or ""),
                                                       external_campaign_id=str(row.get("external_campaign_id") or ""),
                                                       ad_account_id=str(row.get("external_account_id") or ""),
                                                       environ=environ)
        if allowed:
            pilot_reason = pilot_hold_reason(unit, row, moment, environ)
            allowed = pilot_reason is None
        if not allowed:
            reason = pilot_reason or "pilot_blocked"
            _hold(unit, row, cr, from_state="QUEUED", cycle=cycle, moment=moment, reason=reason,
                  detail={"pilot": reason, "evaluation_id": check.evaluation_id})
            return ExecutionResult(cr, "ON_HOLD", "on_hold", ("ON_HOLD",), reason=reason,
                                   evaluation_id=check.evaluation_id, decision_code=check.decision_code)
        key, cycle = _unused_key(unit, cr, f"exec:{cr}:executing", cycle)
        transition_in_unit(unit, cr_id=cr, from_state="QUEUED", to_state="EXECUTING", idempotency_key=key,
                           actor_id=EXECUTOR_ACTOR, reason=check.decision_code)
        single = len(items) == 1
        plan = {}
        for item in items:
            oid = str(item["object_id"])
            expected, source = item_expected(row, item, field_name, single=single)
            plan[oid] = {"field": field_name, "value": item_target(row, item, field_name, single=single),
                         "expected": expected, "expected_source": source,
                         "meta_call_key": meta_call_key(cr, oid, field_name, cycle), "state": "planned", "attempts": 0}
            _set_item_status(unit, cr, oid, ITEM_PENDING)
        current = _execution(row)
        current.update({"cycle": cycle, "owner": worker, "lease_until": (moment + lease).isoformat(),
                        "started_at": moment.isoformat(), "evaluation_id": check.evaluation_id,
                        "decision_code": check.decision_code, "items": plan})
        for stale in ("waiting", "hold", "outcome", "outcome_reason", "verify_required", "finished_at"):
            current.pop(stale, None)
        merge_meta_response(unit, cr, {"execution": current})
        _audit("change_request.executing", tenant, cr, {"status": "QUEUED"},
               {"status": "EXECUTING", "cycle": cycle, "meta_call_keys": sorted(p["meta_call_key"] for p in plan.values())},
               audit_sink)
        return ExecutionResult(cr, "EXECUTING", "executing", ("EXECUTING",), evaluation_id=check.evaluation_id,
                               decision_code=check.decision_code)


def _lease_ok(execution: Mapping[str, Any], worker: str, moment: datetime) -> bool:
    owner = execution.get("owner")
    until = execution.get("lease_until")
    if owner in (None, worker) or not until:
        return True
    try:
        return datetime.fromisoformat(str(until)) <= moment
    except ValueError:
        return True


def _classify(outcome: Any) -> str:
    """WriteOutcome -> applied / wait / blocked / unknown / conflict / failed."""
    from ptt_meta.write_gateway import STATUS_DEAD_LETTER, STATUS_REFUSED, STATUS_SENT, STATUS_UNKNOWN

    if outcome.status == STATUS_SENT and outcome.ok:
        return "applied"
    if outcome.status == STATUS_UNKNOWN:
        return "unknown"
    if outcome.status == STATUS_DEAD_LETTER:
        return "failed"
    if outcome.error in _WAIT_ERRORS:
        return "wait"
    if outcome.status == STATUS_REFUSED or outcome.error in _BLOCKED_ERRORS:
        return "blocked"
    if outcome.error == E_CONFLICT:
        return "conflict"
    return "failed"


def _result_detail(outcome: Any) -> dict[str, Any]:
    raw = outcome.result
    detail: dict[str, Any] = {"gateway_status": outcome.status, "error": outcome.error, "attempts": outcome.attempts,
                              "verify_required": bool((outcome.detail or {}).get("verify_required"))}
    if outcome.code is not None:
        detail["code"] = outcome.code
    if outcome.subcode is not None:
        detail["subcode"] = outcome.subcode
    if outcome.retry_at is not None:
        detail["retry_at"] = outcome.retry_at.isoformat()
    for name in ("before", "after", "replayed", "applied"):
        if raw is not None and hasattr(raw, name):
            detail[name] = getattr(raw, name)
    return detail


def _stub_state(repo: Any, tenant: str, environ: Mapping[str, str] | None) -> Any:
    """S2-2: with the runtime stub on, the current value of an object comes from the stub writes stored in the
    tenant's database (the reader rollback uses), not from this process's MetaWriteMock memory."""
    from ptt_meta.cr_api_runtime import TenantStubReader, stub_runtime_enabled

    return TenantStubReader(repo, tenant) if stub_runtime_enabled(environ) else None


def _load_stub_object(mock: Any, state: Any, oid: str, field_name: str, account: str, expected: Any) -> None:
    """Puts the stored value in this process's mock before the AC-9 check and the write. No stored value: an object
    the mock does not know gets `expected`, so the check is skipped as before. A read error propagates."""
    found, stored = state.read(oid, field_name)
    if oid not in mock.objects:
        mock.seed(oid, account, **({field_name: stored} if found else
                                   {field_name: expected} if expected is not None else {}))
    elif found:
        mock.objects[oid][field_name] = stored


def _run_items(repo: Any, tenant: str, cr: str, *, gate: Any, mock: Any, stores: Mapping[str, Any], worker: str,
               lease: timedelta, environ: Mapping[str, str] | None, moment: datetime,
               audit_sink: AuditSink | None) -> ExecutionResult:
    from ptt_meta.kill_switches import should_stop_before_next_step
    from ptt_meta.write_gateway import WriteRequest, priority_for

    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ExecutorError("not_found")
        if row["status"] != "EXECUTING":
            return _stored(row, replayed=row["status"] in _REPLAY_STATES)
        execution = _execution(row)
        if not _lease_ok(execution, worker, moment):
            return ExecutionResult(cr, "EXECUTING", "busy")
        _pg_account_lock(unit, row)
        order = [str(i["object_id"]) for i in cr_items(unit, cr)]
        _merge_execution(unit, cr, row, owner=worker, lease_until=(moment + lease).isoformat())
    plan = dict(execution.get("items") or {})
    source = str(row.get("source") or "agent")
    action_code = build_policy_action(row, [])["code"]
    diff = row.get("diff") if isinstance(row.get("diff"), Mapping) else {}
    playbook = str(diff.get("playbook_code")) if diff.get("playbook_code") else None
    protective = playbook in ("PB-01", "PB-07")
    stub_state = _stub_state(repo, tenant, environ)
    live = _live_reader(gate, tenant, mock)
    stop: tuple[str, str] | None = None  # (kind, reason)
    retry_at: datetime | None = None
    ran = 0
    for oid in order:
        entry = dict(plan.get(oid) or {})
        if not entry or entry.get("state") in ITEM_FINAL:
            continue
        if ran > 0 or any((plan.get(o) or {}).get("state") == ITEM_APPLIED for o in order):
            decision = should_stop_before_next_step(
                {"tenant_id": tenant, "client_id": row.get("client_id"), "ad_account_id": row.get("external_account_id"),
                 "object_id": oid, "campaign_id": row.get("external_campaign_id"), "source": source,
                 "playbook_code": playbook},
                store=stores.get("kill_switch_store"), cr_repo=repo, cr_id=cr, environ=environ)
            if decision.stop:
                stop = ("blocked", decision.reason_code or "E_KILL_SWITCH")
                break
        field_name = str(entry["field"])
        expected = entry.get("expected")
        resumed = entry.get("state") == "dispatching"
        if expected is None and source in ("agent", "playbook"):
            stop = ("conflict", E_PRECONDITION_MISSING)
            plan[oid] = {**entry, "state": ITEM_FAILED, "error": E_PRECONDITION_MISSING}
            _record_item(repo, tenant, cr, row, oid, plan[oid], ITEM_FAILED)
            break
        if stub_state is not None:
            try:
                _load_stub_object(mock, stub_state, oid, field_name, str(row.get("external_account_id") or ""), expected)
            except Exception:
                # Fail closed: nothing is sent without the current value; the CR waits for the next pass.
                stop = ("wait", E_STUB_READ_FAILED)
                break
        if live is not None:
            if resumed:
                # A real call that may have gone out is never sent again: verify reads it back.
                plan[oid] = {**entry, "state": ITEM_UNKNOWN, "error": E_RESUMED_UNKNOWN, "verify_required": True}
                _record_item(repo, tenant, cr, row, oid, plan[oid], ITEM_UNKNOWN)
                stop = ("unknown", E_RESUMED_UNKNOWN)
                break
            try:
                found, value = live.read(oid, field_name)
            except Exception:
                stop = ("wait", E_GRAPH_READ_FAILED)
                break
            if not found:
                stop = ("failed", E_OBJECT_NOT_FOUND)
                plan[oid] = {**entry, "state": ITEM_FAILED, "error": E_OBJECT_NOT_FOUND}
                _record_item(repo, tenant, cr, row, oid, plan[oid], ITEM_FAILED)
                break
            mock.objects[oid] = {field_name: value}
        # AC-9: read the current value right before the call (a resumed call relies on the mock's check and replay).
        if not resumed and expected is not None and oid in mock.objects:
            current = normalize_value(field_name, mock.objects[oid].get(field_name))
            if current != expected:
                stop = ("conflict", E_CONFLICT)
                plan[oid] = {**entry, "state": ITEM_FAILED, "error": E_CONFLICT, "current": current}
                _record_item(repo, tenant, cr, row, oid, plan[oid], ITEM_FAILED)
                break
        attempts = int(entry.get("attempts") or 0)
        if not _mark_dispatching(repo, tenant, cr, row, oid, attempts + 1, worker):
            return ExecutionResult(cr, "EXECUTING", "busy")
        request = WriteRequest(
            tenant_id=tenant, ad_account_id=str(row.get("external_account_id") or ""), object_id=oid, field=field_name,
            value=entry.get("value"), meta_call_key=str(entry["meta_call_key"]),
            priority=priority_for(source=source, is_protective=protective), source=source, action=action_code,
            is_protective=protective, client_id=row.get("client_id"), campaign_id=row.get("external_campaign_id"),
            playbook_code=playbook, expected=expected, check_expected=expected is not None, cr_id=cr,
        )
        with _account_lock(tenant, row.get("external_account_id")):
            outcome = gate.write(request)
        ran += 1
        kind = _classify(outcome)
        detail = _result_detail(outcome)
        if kind == "wait" and attempts + 1 >= gate.max_attempts:
            kind, detail["error"] = "failed", E_DEAD_LETTER
        state = {"applied": ITEM_APPLIED, "unknown": ITEM_UNKNOWN, "failed": ITEM_FAILED, "conflict": ITEM_FAILED}.get(kind)
        plan[oid] = {**entry, **detail, "attempts": attempts + 1,
                     "state": state or ("waiting" if kind == "wait" else "planned")}
        _record_item(repo, tenant, cr, row, oid, plan[oid], state)
        if kind == "applied":
            continue
        if kind == "wait":
            retry_at = outcome.retry_at
            stop = ("wait", str(outcome.error))
        else:
            stop = (kind, str(detail.get("error") or outcome.error or kind))
        break
    return _finish(repo, tenant, cr, row, plan, order, stop=stop, retry_at=retry_at, moment=moment, audit_sink=audit_sink)


def _mark_dispatching(repo: Any, tenant: str, cr: str, row: Mapping[str, Any], oid: str, attempt: int, worker: str) -> bool:
    with repo.unit(tenant) as unit:
        current = lock_cr_row(unit, cr)
        if current is None or current["status"] != "EXECUTING" or _execution(current).get("owner") != worker:
            return False
        _pg_account_lock(unit, current)
        _merge_execution(unit, cr, current, items={oid: {"state": "dispatching", "attempts": attempt}})
        return True


def _record_item(repo: Any, tenant: str, cr: str, row: Mapping[str, Any], oid: str, entry: Mapping[str, Any],
                 status: str | None) -> None:
    with repo.unit(tenant) as unit:
        current = lock_cr_row(unit, cr) or row
        _merge_execution(unit, cr, current, items={oid: dict(entry)})
        if status is not None:
            _set_item_status(unit, cr, oid, status)


def _finish(repo: Any, tenant: str, cr: str, row: Mapping[str, Any], plan: dict[str, Any], order: Sequence[str], *,
            stop: tuple[str, str] | None, retry_at: datetime | None, moment: datetime,
            audit_sink: AuditSink | None) -> ExecutionResult:
    with repo.unit(tenant) as unit:
        current = lock_cr_row(unit, cr)
        if current is None:
            raise ExecutorError("not_found")
        if current["status"] != "EXECUTING":
            return _stored(current, replayed=current["status"] in _REPLAY_STATES)
        execution = _execution(current)
        cycle = int(execution.get("cycle") or 1)
        applied = [o for o in order if (plan.get(o) or {}).get("state") == ITEM_APPLIED]
        unknown = [o for o in order if (plan.get(o) or {}).get("state") == ITEM_UNKNOWN]
        items = _item_results(plan, order)
        if stop is not None and stop[0] == "wait":
            if retry_at is not None:
                schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_EDIT_GAP_RETRY, run_at=retry_at, mark=retry_at.isoformat())
            _merge_execution(unit, cr, current, owner=None, lease_until=None,
                             waiting={"reason": stop[1], "retry_at": retry_at.isoformat() if retry_at else None})
            return ExecutionResult(cr, "EXECUTING", "waiting", (), items, stop[1], retry_at)
        if stop is None:
            target, reason = "SUCCESS", "all_items_applied"
        elif stop[0] == "conflict" and not applied and not unknown:
            target, reason = "DRAFT", stop[1]
        elif applied or unknown:
            target, reason = "PARTIAL", stop[1]
        else:
            target, reason = "FAILED", stop[1]
        verify = bool(unknown)
        skipped = {}
        for oid in order:
            if (plan.get(oid) or {}).get("state") not in ITEM_FINAL:
                skipped[oid] = {"state": ITEM_SKIPPED}
                _set_item_status(unit, cr, oid, ITEM_SKIPPED)
                plan[oid] = {**dict(plan.get(oid) or {}), "state": ITEM_SKIPPED}
        key, _ = _unused_key(unit, cr, f"exec:{cr}:{target.lower()}", cycle)
        transition_in_unit(unit, cr_id=cr, from_state="EXECUTING", to_state=target, idempotency_key=key,
                           actor_id=EXECUTOR_ACTOR, reason=reason)
        if target in ("SUCCESS", "PARTIAL") and applied:
            from ptt_meta.autonomy_promotion import set_undo_window

            _set_execution(unit, cr, executed_at=moment)
            set_undo_window(unit, cr, current, moment)
        if target == "FAILED":
            _set_execution(unit, cr, error=reason)
        if target in TERMINAL_STATES:
            cancel_timers_in_unit(unit, cr)
        _merge_execution(unit, cr, current, items=skipped, outcome=target.lower(), outcome_reason=reason,
                         verify_required=verify, finished_at=moment.isoformat(), owner=None, lease_until=None)
        _audit("change_request.executed", tenant, cr, {"status": "EXECUTING"},
               {"status": target, "reason": reason, "applied": applied, "unknown": unknown,
                "verify_required": verify}, audit_sink)
        return ExecutionResult(cr, target, target.lower(), (target,), _item_results(plan, order), reason,
                               verify_required=verify)


def _item_results(plan: Mapping[str, Any], order: Sequence[str]) -> tuple[ItemResult, ...]:
    out = []
    for oid in order:
        entry = plan.get(oid) or {}
        out.append(ItemResult(oid, str(entry.get("field")), str(entry.get("state") or ITEM_PENDING), entry.get("error"),
                              entry.get("meta_call_key"), bool(entry.get("replayed"))))
    return tuple(out)


# --- ON_HOLD, cancel, pass ------------------------------------------------------------------------------------------


def _held_since(unit: Any, cr: str) -> datetime | None:
    from ptt_meta.cr_approvals import _ops

    return _ops(unit).entered_at(cr, "ON_HOLD")


def resume_held_crs_live(
    repo: Any,
    *,
    tenant_id: str,
    gate: Any,
    fresh_facts: FactsProvider | Mapping[str, Any] | None = None,
    kill_switch_store: Any = None,
    breaker_store: Any = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    limit: int = 100,
    audit_sink: AuditSink | None = None,
) -> list[ExecutionResult]:
    """ON_HOLD CRs of one tenant: held >= 24 h -> EXPIRED (locks released, timers cancelled); otherwise pre_execute is
    re-checked on server inputs and the pilot gate; both pass -> ON_HOLD -> SCHEDULED (proposal), else it stays held.
    resume_held_crs (D3) is not changed."""
    from ptt_meta.campaign_write import campaign_write_allowed
    from ptt_meta.real_write_pilot import pilot_hold_reason

    require_executor(environ)
    _mock_of(gate, environ)
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    moment = _server_now(now)
    stores = {"kill_switch_store": kill_switch_store if kill_switch_store is not None else gate.kill_switch_store,
              "breaker_store": breaker_store if breaker_store is not None else gate.breaker_store}
    with repo.unit(tenant) as unit:
        held = _crs_in_states(unit, ("ON_HOLD",), limit)
    out: list[ExecutionResult] = []
    for cr in held:
        with repo.unit(tenant) as unit:
            row = lock_cr_row(unit, cr)
            if row is None or row["status"] != "ON_HOLD":
                continue
            since = _held_since(unit, cr)
            cycle = int(_execution(row).get("cycle") or 1)
            if since is not None and moment - as_utc("held_since", since) >= HOLD_MAX_DURATION:
                key, _ = _unused_key(unit, cr, f"hold:{cr}:expired", cycle)
                transition_in_unit(unit, cr_id=cr, from_state="ON_HOLD", to_state="EXPIRED", idempotency_key=key,
                                   actor_id=HOLD_ACTOR, reason="on_hold_expired")
                cancel_timers_in_unit(unit, cr)
                _merge_execution(unit, cr, row, outcome="expired", outcome_reason="on_hold_expired",
                                 finished_at=moment.isoformat())
                _audit("change_request.expired", tenant, cr, {"status": "ON_HOLD"}, {"status": "EXPIRED"}, audit_sink)
                out.append(ExecutionResult(cr, "EXPIRED", "expired", ("EXPIRED",), reason="on_hold_expired"))
                continue
            items = cr_items(unit, cr)
            check = _pre_execute(unit, row, items, gate=gate, facts=_facts(fresh_facts, row, items), stores=stores,
                                 environ=environ, moment=moment)
            allowed, pilot_reason = campaign_write_allowed(client_id=str(row.get("client_id") or ""),
                                                           external_campaign_id=str(row.get("external_campaign_id") or ""),
                                                           ad_account_id=str(row.get("external_account_id") or ""),
                                                           environ=environ)
            if check.proceed and allowed:
                pilot_reason = pilot_hold_reason(unit, row, moment, environ)
                allowed = pilot_reason is None
            if not check.proceed or not allowed:
                reason = check.decision_code if not check.proceed else (pilot_reason or "pilot_blocked")
                _merge_execution(unit, cr, row, hold={"reason": reason, "at": moment.isoformat(),
                                                      "evaluation_id": check.evaluation_id,
                                                      "reason_codes": list(check.reason_codes)})
                out.append(ExecutionResult(cr, "ON_HOLD", "on_hold", (), reason=reason,
                                           evaluation_id=check.evaluation_id, decision_code=check.decision_code))
                continue
            key, _ = _unused_key(unit, cr, f"hold:{cr}:scheduled", cycle)
            transition_in_unit(unit, cr_id=cr, from_state="ON_HOLD", to_state="SCHEDULED", idempotency_key=key,
                               actor_id=HOLD_ACTOR, reason=check.decision_code)
            out.append(ExecutionResult(cr, "SCHEDULED", "scheduled", ("SCHEDULED",), evaluation_id=check.evaluation_id,
                                       decision_code=check.decision_code))
    return out


def cancel_scheduled_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    reason: str | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> ExecutionResult:
    """The creator or an admin_tenant (tenant_role_assignments, as in D6) cancels a CR that has not started:
    SCHEDULED / QUEUED / ON_HOLD -> CANCELLED, locks released, pending timers cancelled. EXECUTING and later ->
    status_conflict. Needs the CR-core and executor flags only (cancelling never writes to Meta)."""
    from ptt_meta.cr_approvals import ROLE_ADMIN, _ops

    if not cr_core_enabled(environ) or not executor_enabled(environ):
        raise ExecutorDisabled([n for n, on in ((CR_CORE_FLAG, cr_core_enabled(environ)), (FLAG, executor_enabled(environ)))
                                if not on])
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    actor = (actor_id or "").strip()
    if not actor:
        raise ExecutorError("cancel_forbidden", "actor_id is required")
    key = f"exec:{cr}:cancelled"
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ExecutorError("not_found")
        if unit.find_step(workflow_id_for(cr), key) is not None:
            return ExecutionResult(cr, row["status"], "cancelled", (), replayed=True)
        if actor != str(row.get("submitted_by") or "").strip() and ROLE_ADMIN not in _ops(unit).roles(actor):
            raise ExecutorError("cancel_forbidden", "only the creator or an admin_tenant cancels a ChangeRequest")
        if row["status"] not in _CANCELLABLE:
            raise ExecutorError("status_conflict", f"CR {cr} is {row['status']}; only {list(_CANCELLABLE)} can be cancelled")
        transition_in_unit(unit, cr_id=cr, from_state=row["status"], to_state="CANCELLED", idempotency_key=key,
                           actor_id=actor, reason=(reason or "").strip() or "cancelled")
        cancel_timers_in_unit(unit, cr)
        _audit("change_request.cancelled", tenant, cr, {"status": row["status"]}, {"status": "CANCELLED"}, audit_sink)
        return ExecutionResult(cr, "CANCELLED", "cancelled", ("CANCELLED",), reason=(reason or "").strip() or "cancelled")


def schedule_approval_sla_timer(repo: Any, *, tenant_id: str, cr_id: str, environ: Mapping[str, str] | None = None) -> WorkflowTimer | None:
    """Durable timer at the approval deadline of a PENDING_APPROVAL CR (D6 approval_sla_deadline)."""
    from ptt_meta.cr_approvals import PENDING, _ops, approval_sla_deadline

    require_executor(environ)
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None or row["status"] != PENDING:
            return None
        deadline = approval_sla_deadline(row, _ops(unit).entered_at(cr))
        if deadline is None:
            return None
        when = as_utc("deadline", deadline)
        return schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_APPROVAL_SLA, run_at=when, mark=when.isoformat())


def run_executor_pass(
    repo: Any,
    *,
    tenant_id: str,
    gate: Any,
    fresh_facts: FactsProvider | Mapping[str, Any] | None = None,
    kill_switch_store: Any = None,
    breaker_store: Any = None,
    worker_id: str | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    limit: int = 100,
    audit_sink: AuditSink | None = None,
) -> ExecutorPass:
    """One executor pass for one tenant, callable from tests (no background loop, not wired into ptt-worker):
    fire the due timers (approval_sla -> D6 expire_overdue_approvals when the approval flag is on), re-check ON_HOLD
    CRs, then drive SCHEDULED / QUEUED / EXECUTING CRs. Timers are hints: the CR state is the source of truth."""
    from ptt_meta.cr_approvals import cr_approval_enabled, expire_overdue_approvals

    require_executor(environ)
    _mock_of(gate, environ)
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    moment = _server_now(now)
    worker = (worker_id or "").strip() or f"executor:{uuid.uuid4().hex}"
    out = ExecutorPass()
    with repo.unit(tenant) as unit:
        out.timers = due_timers_in_unit(unit, moment, limit)
    if any(t.kind == TIMER_APPROVAL_SLA for t in out.timers) and cr_approval_enabled(environ):
        expire_overdue_approvals(repo, tenant_id=tenant, now=moment, environ=environ)
    common = {"gate": gate, "fresh_facts": fresh_facts, "kill_switch_store": kill_switch_store,
              "breaker_store": breaker_store, "environ": environ, "now": moment}
    out.results.extend(resume_held_crs_live(repo, tenant_id=tenant, limit=limit, audit_sink=audit_sink, **common))
    with repo.unit(tenant) as unit:
        candidates = _crs_in_states(unit, ("SCHEDULED", "QUEUED", "EXECUTING"), limit)
    for cr in candidates:
        try:
            out.results.append(execute_change_request(repo, tenant_id=tenant, cr_id=cr, worker_id=worker,
                                                      audit_sink=audit_sink, **common))
        except ChangeRequestError as exc:
            out.errors.append((cr, exc.code))
    return out
