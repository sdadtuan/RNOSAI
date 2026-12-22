"""GĐ3 D2: ChangeRequest core behind PTT_META_AGENT_CR_CORE_ENABLED (default OFF).

State machine of spec v2.6 section 3.8 / GĐ3 plan 4.1, idempotency per (tenant_id, idempotency_key),
and one active ChangeRequest per Meta object through meta_cr_object_locks. A CR is a row of
campaign_write_requests (status 'DRAFT' and the GĐ3 columns), its change_request_items, one lock row per
object, and a WorkflowPort start step ('cr:' + id), all written in one tenant transaction.

Nothing here writes to Meta, calls an LLM or opens a network connection. No CR leaves DRAFT on its own:
later batches (policy D5, approval D6, executor D7) drive the transitions.
The TypeScript twin is services/ptt-crm-api/src/campaign-writes/change-requests.ts: same states,
transitions, ACTIVE_STATES, change_type map and fingerprint.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Mapping, Protocol, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.workflow_port import (
    Clock,
    InMemoryWorkflowAdapter,
    InMemoryWorkflowStore,
    PgWorkflowState,
    WorkflowStep,
    tenant_transaction,
    utc_now,
)

FLAG = "PTT_META_AGENT_CR_CORE_ENABLED"
WORKFLOW_TYPE = "change_request"
START_KEY = "cr:start"

STATES = (
    "DRAFT", "POLICY_CHECK", "REJECTED_BY_POLICY", "PENDING_APPROVAL", "EXPIRED", "REJECTED", "APPROVED",
    "SCHEDULED", "ON_HOLD", "CANCELLED", "QUEUED", "EXECUTING", "SUCCESS", "PARTIAL", "FAILED", "MONITORING",
    "VERIFIED", "ROLLED_BACK",
)

ALLOWED_TRANSITIONS: Mapping[str, frozenset[str]] = {
    "DRAFT": frozenset({"POLICY_CHECK"}),
    "POLICY_CHECK": frozenset({"REJECTED_BY_POLICY", "PENDING_APPROVAL", "SCHEDULED"}),
    "PENDING_APPROVAL": frozenset({"APPROVED", "REJECTED", "EXPIRED", "CANCELLED"}),
    "APPROVED": frozenset({"SCHEDULED"}),
    "SCHEDULED": frozenset({"ON_HOLD", "QUEUED", "CANCELLED"}),
    "ON_HOLD": frozenset({"SCHEDULED", "QUEUED", "CANCELLED", "EXPIRED"}),
    "QUEUED": frozenset({"EXECUTING", "ON_HOLD", "CANCELLED"}),
    "EXECUTING": frozenset({"SUCCESS", "PARTIAL", "FAILED", "DRAFT"}),
    "SUCCESS": frozenset({"MONITORING"}),
    "PARTIAL": frozenset({"MONITORING"}),
    "MONITORING": frozenset({"VERIFIED", "ROLLED_BACK"}),
    "REJECTED_BY_POLICY": frozenset(),
    "REJECTED": frozenset(),
    "EXPIRED": frozenset(),
    "CANCELLED": frozenset(),
    "FAILED": frozenset(),
    "VERIFIED": frozenset(),
    "ROLLED_BACK": frozenset(),
}
TERMINAL_STATES = frozenset(s for s, nxt in ALLOWED_TRANSITIONS.items() if not nxt)
# Proposal: SUCCESS / PARTIAL / MONITORING keep the lock during the 24-72h monitoring window.
ACTIVE_STATES = frozenset(STATES) - TERMINAL_STATES
# GĐ3 D8 (proposal): a rollback CR that ends without rolling back hands its object locks back to the original CR
# when that CR is still MONITORING, in the same transaction, so the objects are never unlocked in between.
LOCK_HANDBACK_STATES = frozenset({"FAILED", "CANCELLED", "EXPIRED", "REJECTED", "REJECTED_BY_POLICY"})

# Read/compare only (comment of the D1 cr-core migration); rows are never migrated.
LEGACY_STATUS_MAP: Mapping[str, str] = {
    "pending_approval": "PENDING_APPROVAL",
    "approved": "APPROVED",
    "rejected": "REJECTED",
    "executed": "SUCCESS",
    "execution_failed": "FAILED",
    "withdrawn": "CANCELLED",
}
# Pre-GĐ3 rows in these statuses still hold their campaign.
LEGACY_HOLDING_STATUSES = ("pending_approval", "approved")

OBJECT_LEVELS = frozenset({"campaign", "adset", "ad", "audience", "account"})
SOURCES = frozenset({"human", "agent", "playbook", "rollback"})
RISK_LEVELS = frozenset({"R0", "R1", "R2", "R3", "R4"})
AUTONOMY_LEVELS = frozenset({"L0", "L1", "L2", "L3"})

# Proposal: action -> existing change_type CHECK value (the CHECK is not widened; the real action is
# stored in the action column). An action outside this map is refused, not guessed.
CHANGE_TYPE_BY_ACTION: Mapping[str, str] = {
    "set_daily_budget": "daily_budget",
    "increase_budget": "daily_budget",
    "decrease_budget": "daily_budget",
    "daily_budget": "daily_budget",
    "budget": "daily_budget",
    "pause": "status",
    "resume": "status",
    "pause_campaign": "status",
    "pause_adset": "status",
    "pause_ad": "status",
    "pause_review": "status",
    "status": "status",
    "rename": "name",
    "name": "name",
}

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


class ChangeRequestError(Exception):
    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(message or code)
        self.code = code


class ChangeRequestCoreDisabled(ChangeRequestError):
    def __init__(self) -> None:
        super().__init__("cr_core_disabled", f"{FLAG} is off")


class InvalidTransitionError(ChangeRequestError):
    def __init__(self, from_state: str, to_state: str) -> None:
        super().__init__("invalid_transition", f"{from_state} -> {to_state} is not allowed")
        self.from_state = from_state
        self.to_state = to_state


class IdempotencyConflictError(ChangeRequestError):
    def __init__(self, key: str, cr_id: str) -> None:
        super().__init__("idempotency_conflict", f"idempotency_key {key!r} already used by CR {cr_id} with other content")
        self.idempotency_key = key
        self.cr_id = cr_id


class ObjectLockedError(ChangeRequestError):
    def __init__(self, object_level: str, object_id: str, held_by: str) -> None:
        super().__init__("object_locked", f"{object_level} {object_id} is held by CR {held_by}")
        self.object_level = object_level
        self.object_id = object_id
        self.held_by = held_by


class DuplicateIdempotencyKey(Exception):
    """Raised by a unit when the insert lost a race on (tenant_id, idempotency_key)."""


def cr_core_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def check_transition(from_state: str, to_state: str) -> None:
    if to_state not in ALLOWED_TRANSITIONS.get(from_state, frozenset()):
        raise InvalidTransitionError(from_state, to_state)


# GĐ3 D12: actions that exist only with their flag on, mapped onto the existing change_type CHECK (never widened).
GD3_FLAGGED_CHANGE_TYPES: Mapping[str, tuple[str, str]] = {
    "create_draft": ("PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED", "create_campaign"),
    "ab_test": ("PTT_META_AGENT_EXPERIMENTS_ENABLED", "create_adset"),
    "create_audience_rule": ("PTT_META_AGENT_AUDIENCES_ENABLED", "create_adset"),
    "create_lookalike": ("PTT_META_AGENT_AUDIENCES_ENABLED", "create_adset"),
    "customer_list_upload": ("PTT_META_AGENT_AUDIENCES_ENABLED", "create_adset"),
    "bandit_add_creative": ("PTT_META_AGENT_BANDIT_ENABLED", "update_ad_creative"),
}


def change_type_for(action: str, environ: Mapping[str, str] | None = None) -> str:
    flagged = GD3_FLAGGED_CHANGE_TYPES.get(action)
    if flagged is not None and flag_enabled(flagged[0], environ):
        return flagged[1]
    try:
        return CHANGE_TYPE_BY_ACTION[action]
    except KeyError:
        raise ChangeRequestError("change_type_unknown", f"no change_type mapping for action {action!r}") from None


@dataclass(frozen=True)
class ChangeItem:
    object_level: str
    object_id: str
    old_value: Any = None
    new_value: Any = None


@dataclass(frozen=True)
class ChangeRequest:
    id: str
    tenant_id: str
    client_id: str
    status: str
    idempotency_key: str | None
    source: str | None
    action: str | None
    object_level: str | None
    external_object_id: str | None
    recommendation_id: str | None = None
    parent_cr_id: str | None = None


@dataclass(frozen=True)
class CreateResult:
    change_request: ChangeRequest
    created: bool


@dataclass(frozen=True)
class TransitionResult:
    change_request: ChangeRequest
    step: WorkflowStep
    replayed: bool


def _normalize_json_numbers(value: Any) -> Any:
    """Normalize integer-valued floats (1.0 -> 1, -0.0 -> 0) recursively without touching bools,
    so Python and TypeScript canonical JSON produce identical text."""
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
        return {str(k): _normalize_json_numbers(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize_json_numbers(v) for v in value]
    return value


def canonical_json(value: Any) -> str:
    """Same text as the TypeScript canonicalJson: sorted keys, no spaces, UTF-8 kept as is,
    integer-valued floats normalized to integers."""
    return json.dumps(_normalize_json_numbers(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def fingerprint(
    *,
    client_id: str,
    source: str,
    action: str,
    items: Sequence[ChangeItem],
    recommendation_id: str | None = None,
    parent_cr_id: str | None = None,
    precondition: Any = None,
    diff: Any = None,
) -> str:
    """sha256 of the content that decides what the CR does. Two requests with one key and one fingerprint
    are the same request."""
    rows = sorted(canonical_json([i.object_level, i.object_id, i.old_value, i.new_value]) for i in items)
    doc = {
        "action": action,
        "client_id": client_id,
        "diff": diff,
        "items": [json.loads(row) for row in rows],
        "parent_cr_id": parent_cr_id,
        "precondition": precondition,
        "recommendation_id": recommendation_id,
        "source": source,
    }
    return hashlib.sha256(canonical_json(doc).encode("utf-8")).hexdigest()


def workflow_id_for(cr_id: str) -> str:
    return f"cr:{cr_id}"


class ChangeRequestUnit(Protocol):
    """Everything one CR operation needs, inside one tenant transaction."""

    def find_by_key(self, key: str) -> ChangeRequest | None: ...
    def find(self, cr_id: str) -> ChangeRequest | None: ...
    def insert(self, row: Mapping[str, Any]) -> ChangeRequest: ...
    def insert_items(self, cr_id: str, items: Sequence[ChangeItem]) -> None: ...
    def legacy_holder(self, campaign_id: str) -> str | None: ...
    def lock(self, object_level: str, object_id: str, cr_id: str) -> str | None: ...
    def set_status(self, cr_id: str, from_state: str, to_state: str) -> bool: ...
    def release(self, cr_id: str) -> None: ...
    # GĐ3 D8: move locks between a rollback CR and its parent (same objects, same transaction).
    def transfer_lock(self, object_level: str, object_id: str, from_cr: str, to_cr: str) -> bool: ...
    def transfer_locks(self, from_cr: str, to_cr: str) -> None: ...
    def workflow_start(self, workflow_id: str, detail: Mapping[str, Any]) -> WorkflowStep: ...
    def workflow_transition(self, workflow_id: str, from_state: str, to_state: str, key: str,
                            actor_id: str | None, reason: str | None) -> WorkflowStep: ...
    def find_step(self, workflow_id: str, key: str) -> WorkflowStep | None: ...
    # GĐ3 D5 (policy check). Used only by run_policy_check.
    def active_policies(self) -> Sequence[Any]: ...
    def record_policy_evaluation(self, row: Mapping[str, Any]) -> str: ...
    def attach_policy(self, cr_id: str, evaluation_id: str, risk_level: str | None, policy_version: int | None) -> None: ...
    def policy_state(self, cr_id: str) -> Mapping[str, Any] | None: ...


class ChangeRequestRepository(Protocol):
    def unit(self, tenant_id: str) -> Any: ...


def _require_uuid(name: str, value: str | None, *, optional: bool = False) -> str | None:
    if value is None and optional:
        return None
    if not isinstance(value, str) or not _UUID.fullmatch(value):
        raise ChangeRequestError(f"{name}_invalid")
    return value.lower()


def _json_value(value: Any) -> Any:
    return value if isinstance(value, dict) else {"value": value}


def create_change_request(
    repo: ChangeRequestRepository,
    *,
    tenant_id: str,
    client_id: str,
    submitted_by: str,
    source: str,
    idempotency_key: str,
    items: Sequence[ChangeItem],
    action: str,
    recommendation_id: str | None = None,
    risk_level: str | None = None,
    autonomy_level: str | None = None,
    precondition: Any = None,
    diff: Any = None,
    parent_cr_id: str | None = None,
    object_level: str | None = None,
    external_object_id: str | None = None,
    campaign_id: str | None = None,
    ad_account_id: str | None = None,
    policy_version: int | None = None,
    currency: str | None = None,
    account_timezone: str | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
    transfer_parent_locks: bool = False,
) -> CreateResult:
    """Create a DRAFT ChangeRequest, or return the one already created with this key and content.

    transfer_parent_locks (GĐ3 D8, rollback CRs only): an object locked by parent_cr_id moves to the new CR in the
    same transaction instead of raising object_locked."""
    if not cr_core_enabled(environ):
        raise ChangeRequestCoreDisabled()
    tenant = _require_uuid("tenant_id", tenant_id)
    client = _require_uuid("client_id", client_id)
    recommendation = _require_uuid("recommendation_id", recommendation_id, optional=True)
    parent = _require_uuid("parent_cr_id", parent_cr_id, optional=True)
    key = (idempotency_key or "").strip()
    if not key:
        raise ChangeRequestError("idempotency_key_required")
    if not (submitted_by or "").strip():
        raise ChangeRequestError("submitted_by_required")
    if source not in SOURCES:
        raise ChangeRequestError("source_invalid")
    if risk_level is not None and risk_level not in RISK_LEVELS:
        raise ChangeRequestError("risk_level_invalid")
    if autonomy_level is not None and autonomy_level not in AUTONOMY_LEVELS:
        raise ChangeRequestError("autonomy_level_invalid")
    if not items:
        raise ChangeRequestError("items_required")
    if transfer_parent_locks and (source != "rollback" or not parent):
        raise ChangeRequestError("lock_transfer_invalid", "only a rollback CR with parent_cr_id takes its parent's locks")
    for item in items:
        if item.object_level not in OBJECT_LEVELS:
            raise ChangeRequestError("object_level_invalid")
        if not str(item.object_id or "").strip():
            raise ChangeRequestError("object_id_required")
    change_type = change_type_for(action, environ)
    header_level = object_level or items[0].object_level
    header_object = external_object_id or items[0].object_id
    if header_level not in OBJECT_LEVELS:
        raise ChangeRequestError("object_level_invalid")
    # external_campaign_id is NOT NULL: the campaign itself, the parent campaign if given, else the object id.
    parent_campaign = (campaign_id or "").strip() or None
    external_campaign_id = header_object if header_level == "campaign" else (parent_campaign or header_object)
    fp = fingerprint(client_id=client, source=source, action=action, items=items, recommendation_id=recommendation,
                     parent_cr_id=parent, precondition=precondition, diff=diff)
    objects = sorted({(header_level, header_object)} | {(i.object_level, i.object_id) for i in items})
    legacy_campaigns = sorted(
        {oid for level, oid in objects if level == "campaign"} | ({parent_campaign} if parent_campaign else set())
    )
    cr_id = str(uuid.uuid4())
    row = {
        "id": cr_id, "tenant_id": tenant, "client_id": client, "channel": "meta",
        "external_account_id": ad_account_id, "external_campaign_id": external_campaign_id,
        "change_type": change_type, "old_value": _json_value(items[0].old_value),
        "new_value": _json_value(items[0].new_value), "status": "DRAFT", "submitted_by": submitted_by,
        "object_level": header_level, "external_object_id": header_object, "action": action, "source": source,
        "recommendation_id": recommendation, "risk_level": risk_level, "autonomy_level": autonomy_level,
        "policy_version": policy_version, "idempotency_key": key, "precondition": precondition, "diff": diff,
        "currency": currency, "account_timezone": account_timezone, "parent_cr_id": parent,
    }
    with repo.unit(tenant) as unit:
        existing = unit.find_by_key(key)
        if existing is not None:
            return _replay_create(unit, existing, key, fp)
        try:
            created = unit.insert(row)
        except DuplicateIdempotencyKey:
            existing = unit.find_by_key(key)
            if existing is None:
                raise
            return _replay_create(unit, existing, key, fp)
        unit.insert_items(cr_id, items)
        for campaign in legacy_campaigns:
            legacy = unit.legacy_holder(campaign)
            if legacy is not None:
                raise ObjectLockedError("campaign", campaign, legacy)
        for level, object_id in objects:
            holder = unit.lock(level, object_id, cr_id)
            if holder is not None and transfer_parent_locks and holder == parent:
                if unit.transfer_lock(level, object_id, holder, cr_id):
                    continue
            if holder is not None:
                raise ObjectLockedError(level, object_id, holder)
        unit.workflow_start(workflow_id_for(cr_id), {"fingerprint": fp, "objects": [list(o) for o in objects]})
    record_audit(
        AuditEvent(
            action="change_request.created",
            actor=submitted_by,
            object_ref=cr_id,
            tenant_id=tenant,
            after={"status": "DRAFT", "source": source, "action": action, "objects": [list(o) for o in objects]},
        ),
        audit_sink,
    )
    return CreateResult(created, True)


def _replay_create(unit: ChangeRequestUnit, existing: ChangeRequest, key: str, fp: str) -> CreateResult:
    start = unit.find_step(workflow_id_for(existing.id), START_KEY)
    if start is None or start.detail.get("fingerprint") != fp:
        raise IdempotencyConflictError(key, existing.id)
    return CreateResult(existing, False)


def transition_in_unit(
    unit: ChangeRequestUnit,
    *,
    cr_id: str,
    from_state: str,
    to_state: str,
    idempotency_key: str,
    actor_id: str | None = None,
    reason: str | None = None,
) -> TransitionResult:
    """Run one validated CAS transition inside an already-opened tenant ChangeRequestUnit."""
    cr = _require_uuid("cr_id", cr_id)
    assert cr is not None
    check_transition(from_state, to_state)
    row = unit.find(cr)
    if row is None:
        raise ChangeRequestError("not_found")
    replayed = unit.find_step(workflow_id_for(cr), idempotency_key) is not None
    step = unit.workflow_transition(workflow_id_for(cr), from_state, to_state, idempotency_key, actor_id, reason)
    if replayed:
        return TransitionResult(row, step, True)
    if not unit.set_status(cr, from_state, to_state):
        raise ChangeRequestError("status_conflict", f"CR {cr} is {row.status}, not {from_state}")
    if to_state in TERMINAL_STATES:
        heir = _lock_heir(unit, row, to_state)
        if heir is not None:
            unit.transfer_locks(cr, heir)
        else:
            unit.release(cr)
    updated = unit.find(cr)
    return TransitionResult(updated or row, step, False)


def _lock_heir(unit: ChangeRequestUnit, row: ChangeRequest, to_state: str) -> str | None:
    if row.source != "rollback" or not row.parent_cr_id or to_state not in LOCK_HANDBACK_STATES:
        return None
    parent = unit.find(row.parent_cr_id)
    return parent.id if parent is not None and parent.status == "MONITORING" else None


def transition_change_request(
    repo: ChangeRequestRepository,
    *,
    tenant_id: str,
    cr_id: str,
    from_state: str,
    to_state: str,
    idempotency_key: str,
    actor_id: str | None = None,
    reason: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> TransitionResult:
    """Compare-and-set a CR status along ALLOWED_TRANSITIONS, record the step, and release the object
    locks when the CR reaches a terminal state, in one transaction. A replayed key returns the first result."""
    if not cr_core_enabled(environ):
        raise ChangeRequestCoreDisabled()
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    check_transition(from_state, to_state)
    with repo.unit(tenant) as unit:
        return transition_in_unit(
            unit,
            cr_id=cr,
            from_state=from_state,
            to_state=to_state,
            idempotency_key=idempotency_key,
            actor_id=actor_id,
            reason=reason,
        )


class PolicyLiveDisabled(ChangeRequestError):
    def __init__(self) -> None:
        super().__init__("policy_live_disabled", "PTT_META_AGENT_CR_CORE_ENABLED and PTT_META_AGENT_POLICY_LIVE_ENABLED must both be on")


@dataclass(frozen=True)
class PolicyCheckResult:
    change_request: ChangeRequest
    evaluation_id: str | None
    decision_code: str | None
    states: tuple[str, ...]
    replayed: bool
    result: Mapping[str, Any] | None = None


def policy_check_key(stage: str, cr_id: str) -> str:
    return f"policy:{stage}:{cr_id}"


ROLLBACK_EXPIRED = "rollback_expired"


def rollback_cr_expired(row: Mapping[str, Any] | None) -> bool:
    """A rollback CR whose proposal deadline passed (cr_rollback.expire_rollback_proposals wrote
    meta_response.rollback.expired). It stays in DRAFT for good: no policy check, approval or execution."""
    if not row or str(row.get("source") or "") != "rollback":
        return False
    meta = row.get("meta_response")
    if isinstance(meta, str):
        try:
            meta = json.loads(meta or "{}")
        except json.JSONDecodeError:
            return False
    info = meta.get("rollback") if isinstance(meta, Mapping) else None
    return isinstance(info, Mapping) and bool(info.get("expired"))


def refuse_expired_rollback(row: Mapping[str, Any], *, stage: str, actor_id: str | None,
                            audit_sink: AuditSink | None = None) -> None:
    """Audit and raise ChangeRequestError(rollback_expired) when `row` is an expired rollback CR."""
    if not rollback_cr_expired(row):
        return
    expired = dict(((row.get("meta_response") or {}).get("rollback") or {}).get("expired") or {})
    record_audit(
        AuditEvent(
            action="change_request.rollback_expired_refused",
            actor=actor_id or "system",
            object_ref=str(row.get("id") or ""),
            tenant_id=str(row.get("tenant_id") or "") or None,
            after={"stage": stage, "status": row.get("status"), "parent_cr_id": expired.get("parent_cr_id"),
                   "expired_at": expired.get("at")},
        ),
        audit_sink,
    )
    raise ChangeRequestError(ROLLBACK_EXPIRED, f"rollback CR {row.get('id')} expired; it never leaves {row.get('status')}")


def run_policy_check(
    repo: ChangeRequestRepository,
    *,
    tenant_id: str,
    cr_id: str,
    action: Mapping[str, Any],
    context: Mapping[str, Any] | None = None,
    stage: str = "create",
    actor_id: str | None = None,
    params: Any = None,
    environ: Mapping[str, str] | None = None,
    now: Any = None,
    autonomy: Any = None,
) -> PolicyCheckResult:
    """GĐ3 D5: DRAFT -> POLICY_CHECK -> live evaluation -> meta_policy_evaluations row -> policy_evaluation_id,
    risk_level, policy_version on the CR -> REJECTED_BY_POLICY / PENDING_APPROVAL / SCHEDULED (-> ON_HOLD),
    all in one tenant transaction. Needs both the CR-core and the live-policy flag; otherwise it raises and
    nothing changes. Replaying the same (stage, cr_id) returns the stored outcome without a second evaluation.
    Only the create stage drives transitions here; approve (D6) and pre_execute (D7) call evaluate_policy and
    record_live_evaluation from their own flows (proposal). GĐ3 D10: a grant in `context` is dropped; only the
    server hook `autonomy` (autonomy_promotion.AutonomyHook) adds one and marks an ALLOW_AUTO CR."""
    from ptt_meta.autonomy_grant import GRANT_CTX_KEY
    from ptt_meta.meta_policy import evaluate_policy
    from ptt_meta.meta_policy_live import evaluation_row
    from ptt_meta.policy_params import policy_live_enabled, resolve_policy_params

    if not cr_core_enabled(environ) or not policy_live_enabled(environ):
        raise PolicyLiveDisabled()
    if stage != "create":
        raise ChangeRequestError("policy_stage_unsupported", f"run_policy_check drives the create stage only, not {stage!r}")
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    key = policy_check_key(stage, cr)
    with repo.unit(tenant) as unit:
        found = unit.find(cr)
        if found is not None and found.source == "rollback":
            from ptt_meta.cr_server_inputs import lock_cr_row

            refuse_expired_rollback(lock_cr_row(unit, cr) or {}, stage=stage, actor_id=actor_id)
        if unit.find_step(workflow_id_for(cr), key) is not None:
            row = unit.find(cr)
            state = unit.policy_state(cr) or {}
            assert row is not None
            return PolicyCheckResult(row, state.get("policy_evaluation_id"), None, (str(state.get("status")),), True)
        row = unit.find(cr)
        if row is None:
            raise ChangeRequestError("not_found")
        if row.status != "DRAFT":
            raise ChangeRequestError("status_conflict", f"CR {cr} is {row.status}, not DRAFT")
        ctx = dict(context or {})
        ctx.pop(GRANT_CTX_KEY, None)
        ctx.setdefault("tenant_id", tenant)
        ctx.setdefault("client_id", row.client_id)
        ctx.setdefault("source", row.source or "agent")
        if environ is not None:
            ctx["environ"] = environ
        if params is None:
            params = resolve_policy_params(
                tenant_id=tenant,
                client_id=ctx.get("client_id"),
                ad_account_id=ctx.get("ad_account_id"),
                playbook_code=ctx.get("playbook_code") or action.get("playbook_code"),
                documents=list(unit.active_policies()),
                environ=environ,
            )
        entered = transition_in_unit(unit, cr_id=cr, from_state="DRAFT", to_state="POLICY_CHECK", idempotency_key=key,
                                     actor_id=actor_id, reason="policy_check")
        if entered.replayed:
            # Another worker committed this check after the step lookup above: its evaluation stands, none is added.
            state = unit.policy_state(cr) or {}
            return PolicyCheckResult(unit.find(cr) or row, state.get("policy_evaluation_id"), None,
                                     (str(state.get("status")),), True)
        if autonomy is not None:
            from ptt_meta.cr_server_inputs import lock_cr_row

            autonomy.prepare(unit, lock_cr_row(unit, cr) or {}, action, ctx, params)
        result = evaluate_policy(dict(action), ctx, stage=stage, params=params, environ=environ, now=now)
        evaluation = evaluation_row(tenant_id=tenant, cr_id=cr, recommendation_id=row.recommendation_id, result=result)
        evaluation_id = unit.record_policy_evaluation(evaluation)
        risk = result.get("risk_level")
        unit.attach_policy(cr, evaluation_id, risk if risk in RISK_LEVELS else None, result.get("policy_version"))
        states = ["POLICY_CHECK"]
        current = "POLICY_CHECK"
        last = None
        for target in result["cr_path"]:
            last = transition_in_unit(unit, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"{key}:{target.lower()}", actor_id=actor_id,
                                      reason=str(result["decision_code"]))
            states.append(target)
            current = target
        final = last.change_request if last is not None else (unit.find(cr) or row)
        if autonomy is not None:
            autonomy.finish(unit, cr, result, current, params,
                            str(action.get("playbook_code") or ctx.get("playbook_code") or "") or None)
            final = unit.find(cr) or final
        return PolicyCheckResult(final, evaluation_id, str(result["decision_code"]), tuple(states), False, result)


# In-memory repository (unit tests). Rolls the whole store back when an operation raises.


@dataclass
class InMemoryChangeRequestStore:
    rows: dict[tuple[str, str], dict[str, Any]] = field(default_factory=dict)  # (tenant, id) -> row
    items: list[dict[str, Any]] = field(default_factory=list)
    locks: dict[tuple[str, str, str], str] = field(default_factory=dict)  # (tenant, level, object) -> cr_id
    legacy: list[dict[str, Any]] = field(default_factory=list)  # pre-GĐ3 campaign_write_requests rows
    workflow: InMemoryWorkflowStore = field(default_factory=InMemoryWorkflowStore)
    clock: Clock = utc_now
    evaluations: list[dict[str, Any]] = field(default_factory=list)  # meta_policy_evaluations rows (D5)
    policies: list[tuple[str, Any]] = field(default_factory=list)  # (tenant, PolicyDocument) (D5)
    approvals: list[dict[str, Any]] = field(default_factory=list)  # change_request_approvals rows (D6)
    role_assignments: list[tuple[str, str, str]] = field(default_factory=list)  # (tenant, user_ref, role_code) (D6)
    verifications: list[dict[str, Any]] = field(default_factory=list)  # meta_change_verifications rows (D8)
    performance: list[dict[str, Any]] = field(default_factory=list)  # daily_performance rows (experiment lock parents)
    entities: list[dict[str, Any]] = field(default_factory=list)  # meta_entities rows (S2-4 parent columns, read first)
    # client_channel_accounts rows by (tenant, client_id, external_account_id) (S2-1b currency / timezone of a DRAFT)
    accounts: dict[tuple[str, str, str], dict[str, Any]] = field(default_factory=dict)


def _cr_from(row: Mapping[str, Any]) -> ChangeRequest:
    return ChangeRequest(
        id=str(row["id"]), tenant_id=str(row["tenant_id"]), client_id=str(row["client_id"]), status=row["status"],
        idempotency_key=row.get("idempotency_key"), source=row.get("source"), action=row.get("action"),
        object_level=row.get("object_level"), external_object_id=row.get("external_object_id"),
        recommendation_id=str(row["recommendation_id"]) if row.get("recommendation_id") else None,
        parent_cr_id=str(row["parent_cr_id"]) if row.get("parent_cr_id") else None,
    )


class _InMemoryUnit:
    def __init__(self, store: InMemoryChangeRequestStore, tenant: str) -> None:
        self.store = store
        self.tenant = tenant
        self.port = InMemoryWorkflowAdapter(store.workflow, clock=store.clock)

    def find_by_key(self, key: str) -> ChangeRequest | None:
        for (tenant, _), row in self.store.rows.items():
            if tenant == self.tenant and row.get("idempotency_key") == key:
                return _cr_from(row)
        return None

    def find(self, cr_id: str) -> ChangeRequest | None:
        row = self.store.rows.get((self.tenant, cr_id))
        return _cr_from(row) if row else None

    def insert(self, row: Mapping[str, Any]) -> ChangeRequest:
        if self.find_by_key(row["idempotency_key"]) is not None:
            raise DuplicateIdempotencyKey(row["idempotency_key"])
        self.store.rows[(self.tenant, row["id"])] = dict(row)
        return _cr_from(row)

    def insert_items(self, cr_id: str, items: Sequence[ChangeItem]) -> None:
        for item in items:
            self.store.items.append({"tenant_id": self.tenant, "cr_id": cr_id, "object_id": item.object_id,
                                     "old_value": item.old_value, "new_value": item.new_value, "status": "pending"})

    def legacy_holder(self, campaign_id: str) -> str | None:
        for row in self.store.legacy:
            if (row["tenant_id"], row.get("channel", "meta"), row["external_campaign_id"]) == (
                self.tenant, "meta", campaign_id
            ) and row["status"] in LEGACY_HOLDING_STATUSES:
                return str(row["id"])
        return None

    def lock(self, object_level: str, object_id: str, cr_id: str) -> str | None:
        holder = self.store.locks.setdefault((self.tenant, object_level, object_id), cr_id)
        return None if holder == cr_id else holder

    def set_status(self, cr_id: str, from_state: str, to_state: str) -> bool:
        row = self.store.rows.get((self.tenant, cr_id))
        if row is None or row["status"] != from_state:
            return False
        row["status"] = to_state
        return True

    def release(self, cr_id: str) -> None:
        for key in [k for k, v in self.store.locks.items() if k[0] == self.tenant and v == cr_id]:
            del self.store.locks[key]

    def transfer_lock(self, object_level: str, object_id: str, from_cr: str, to_cr: str) -> bool:
        key = (self.tenant, object_level, object_id)
        if self.store.locks.get(key) != from_cr:
            return False
        self.store.locks[key] = to_cr
        return True

    def transfer_locks(self, from_cr: str, to_cr: str) -> None:
        for key in [k for k, v in self.store.locks.items() if k[0] == self.tenant and v == from_cr]:
            self.store.locks[key] = to_cr

    def workflow_start(self, workflow_id: str, detail: Mapping[str, Any]) -> WorkflowStep:
        return self.port.start(workflow_type=WORKFLOW_TYPE, workflow_id=workflow_id, tenant_id=self.tenant,
                               initial_state="DRAFT", idempotency_key=START_KEY, detail=detail)

    def workflow_transition(self, workflow_id: str, from_state: str, to_state: str, key: str,
                            actor_id: str | None, reason: str | None) -> WorkflowStep:
        return self.port.transition(tenant_id=self.tenant, workflow_id=workflow_id, from_state=from_state,
                                    to_state=to_state, idempotency_key=key, actor_id=actor_id, reason=reason)

    def find_step(self, workflow_id: str, key: str) -> WorkflowStep | None:
        return self.port.find_step(workflow_id, key, tenant_id=self.tenant)

    def active_policies(self) -> list[Any]:
        return [doc for tenant, doc in self.store.policies if tenant == self.tenant and doc.active]

    def record_policy_evaluation(self, row: Mapping[str, Any]) -> str:
        if row["tenant_id"] != self.tenant:
            raise ChangeRequestError("tenant_mismatch")
        self.store.evaluations.append(dict(row))
        return str(row["id"])

    def attach_policy(self, cr_id: str, evaluation_id: str, risk_level: str | None, policy_version: int | None) -> None:
        row = self.store.rows[(self.tenant, cr_id)]
        row["policy_evaluation_id"] = evaluation_id
        if risk_level is not None:
            row["risk_level"] = risk_level
        if policy_version is not None:
            row["policy_version"] = policy_version

    def policy_state(self, cr_id: str) -> dict[str, Any] | None:
        row = self.store.rows.get((self.tenant, cr_id))
        if row is None:
            return None
        return {key: row.get(key) for key in ("status", "policy_evaluation_id", "risk_level", "policy_version")}


class InMemoryChangeRequestRepository:
    def __init__(self, store: InMemoryChangeRequestStore | None = None) -> None:
        self.store = store if store is not None else InMemoryChangeRequestStore()

    @contextmanager
    def unit(self, tenant_id: str) -> Iterator[_InMemoryUnit]:
        wf = self.store.workflow
        saved = (copy.deepcopy(self.store.rows), list(self.store.items), dict(self.store.locks),
                 dict(wf.states), list(wf.steps), dict(wf.step_keys), list(self.store.evaluations),
                 list(self.store.approvals), list(self.store.verifications))
        try:
            yield _InMemoryUnit(self.store, tenant_id)
        except BaseException:
            (self.store.rows, self.store.items, self.store.locks, wf.states, wf.steps, wf.step_keys,
             self.store.evaluations, self.store.approvals, self.store.verifications) = saved
            raise


# Postgres repository. One tenant transaction per operation (app.tenant_id via set_config, never BYPASSRLS).

_CR_COLUMNS = """id::text, tenant_id::text, client_id::text, status, idempotency_key, source, action, object_level,
       external_object_id, recommendation_id::text, parent_cr_id::text"""

INSERT_CR_SQL = f"""
INSERT INTO campaign_write_requests (
    id, tenant_id, client_id, channel, external_account_id, external_campaign_id, change_type, old_value, new_value,
    status, submitted_by, object_level, external_object_id, action, source, recommendation_id, risk_level,
    autonomy_level, policy_version, idempotency_key, precondition, diff, currency, account_timezone, parent_cr_id
) VALUES (
    %(id)s, %(tenant_id)s, %(client_id)s, %(channel)s, %(external_account_id)s, %(external_campaign_id)s,
    %(change_type)s, %(old_value)s::jsonb, %(new_value)s::jsonb, %(status)s, %(submitted_by)s, %(object_level)s,
    %(external_object_id)s, %(action)s, %(source)s, %(recommendation_id)s, %(risk_level)s, %(autonomy_level)s,
    %(policy_version)s, %(idempotency_key)s, %(precondition)s::jsonb, %(diff)s::jsonb, %(currency)s,
    %(account_timezone)s, %(parent_cr_id)s
)
RETURNING {_CR_COLUMNS}
"""
FIND_CR_BY_KEY_SQL = f"""SELECT {_CR_COLUMNS} FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND idempotency_key = %(key)s"""
FIND_CR_SQL = f"""SELECT {_CR_COLUMNS} FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s"""
INSERT_ITEM_SQL = """
INSERT INTO change_request_items (tenant_id, cr_id, object_id, old_value, new_value)
VALUES (%(tenant_id)s, %(cr_id)s, %(object_id)s, %(old_value)s::jsonb, %(new_value)s::jsonb)
"""
LEGACY_HOLDER_SQL = """
SELECT id::text FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND channel = 'meta' AND external_campaign_id = %(campaign_id)s
  AND status IN ('pending_approval', 'approved')
ORDER BY created_at, id
LIMIT 1
"""
LOCK_OBJECT_SQL = """
INSERT INTO meta_cr_object_locks (tenant_id, object_level, object_id, cr_id)
VALUES (%(tenant_id)s, %(object_level)s, %(object_id)s, %(cr_id)s)
ON CONFLICT (tenant_id, object_level, object_id) DO NOTHING
RETURNING cr_id::text
"""
LOCK_HOLDER_SQL = """
SELECT cr_id::text FROM meta_cr_object_locks
WHERE tenant_id = %(tenant_id)s AND object_level = %(object_level)s AND object_id = %(object_id)s
"""
SET_STATUS_SQL = """
UPDATE campaign_write_requests SET status = %(to_state)s, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s AND status = %(from_state)s
RETURNING id
"""
RELEASE_LOCKS_SQL = "DELETE FROM meta_cr_object_locks WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s"
TRANSFER_LOCK_SQL = """
UPDATE meta_cr_object_locks SET cr_id = %(to_cr)s
WHERE tenant_id = %(tenant_id)s AND object_level = %(object_level)s AND object_id = %(object_id)s AND cr_id = %(from_cr)s
RETURNING cr_id::text
"""
TRANSFER_LOCKS_SQL = """
UPDATE meta_cr_object_locks SET cr_id = %(to_cr)s WHERE tenant_id = %(tenant_id)s AND cr_id = %(from_cr)s
"""
ATTACH_POLICY_SQL = """
UPDATE campaign_write_requests
SET policy_evaluation_id = %(evaluation_id)s, risk_level = COALESCE(%(risk_level)s, risk_level),
    policy_version = COALESCE(%(policy_version)s, policy_version), updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
RETURNING id
"""
POLICY_STATE_SQL = """
SELECT status, policy_evaluation_id::text, risk_level, policy_version FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
"""


def _jsonb(value: Any) -> str | None:
    return None if value is None else canonical_json(value)


class _PgUnit:
    def __init__(self, cur: Any, tenant: str) -> None:
        self.cur = cur
        self.tenant = tenant
        self.state = PgWorkflowState(cur, tenant)

    def _fetch_cr(self) -> ChangeRequest | None:
        names = [c[0] for c in self.cur.description]
        row = self.cur.fetchone()
        return _cr_from(dict(zip(names, row))) if row else None

    def find_by_key(self, key: str) -> ChangeRequest | None:
        self.cur.execute(FIND_CR_BY_KEY_SQL, {"tenant_id": self.tenant, "key": key})
        return self._fetch_cr()

    def find(self, cr_id: str) -> ChangeRequest | None:
        self.cur.execute(FIND_CR_SQL, {"tenant_id": self.tenant, "cr_id": cr_id})
        return self._fetch_cr()

    def insert(self, row: Mapping[str, Any]) -> ChangeRequest:
        import psycopg2.errors

        params = dict(row)
        for column in ("old_value", "new_value", "precondition", "diff"):
            params[column] = _jsonb(params[column])
        self.cur.execute("SAVEPOINT cr_insert")
        try:
            self.cur.execute(INSERT_CR_SQL, params)
        except psycopg2.errors.UniqueViolation as exc:
            self.cur.execute("ROLLBACK TO SAVEPOINT cr_insert")
            if "idx_cwr_gd3_tenant_idempotency" in str(exc):
                raise DuplicateIdempotencyKey(row["idempotency_key"]) from exc
            raise
        created = self._fetch_cr()
        self.cur.execute("RELEASE SAVEPOINT cr_insert")
        assert created is not None
        return created

    def insert_items(self, cr_id: str, items: Sequence[ChangeItem]) -> None:
        for item in items:
            self.cur.execute(INSERT_ITEM_SQL, {"tenant_id": self.tenant, "cr_id": cr_id, "object_id": item.object_id,
                                               "old_value": _jsonb(item.old_value), "new_value": _jsonb(item.new_value)})

    def legacy_holder(self, campaign_id: str) -> str | None:
        self.cur.execute(LEGACY_HOLDER_SQL, {"tenant_id": self.tenant, "campaign_id": campaign_id})
        row = self.cur.fetchone()
        return row[0] if row else None

    def lock(self, object_level: str, object_id: str, cr_id: str) -> str | None:
        params = {"tenant_id": self.tenant, "object_level": object_level, "object_id": object_id, "cr_id": cr_id}
        self.cur.execute(LOCK_OBJECT_SQL, params)
        if self.cur.fetchone() is not None:
            return None
        self.cur.execute(LOCK_HOLDER_SQL, params)
        row = self.cur.fetchone()
        holder = row[0] if row else None
        return None if holder in (None, cr_id) else holder

    def set_status(self, cr_id: str, from_state: str, to_state: str) -> bool:
        self.cur.execute(SET_STATUS_SQL, {"tenant_id": self.tenant, "cr_id": cr_id, "from_state": from_state,
                                          "to_state": to_state})
        return self.cur.fetchone() is not None

    def release(self, cr_id: str) -> None:
        self.cur.execute(RELEASE_LOCKS_SQL, {"tenant_id": self.tenant, "cr_id": cr_id})

    def transfer_lock(self, object_level: str, object_id: str, from_cr: str, to_cr: str) -> bool:
        self.cur.execute(TRANSFER_LOCK_SQL, {"tenant_id": self.tenant, "object_level": object_level,
                                             "object_id": object_id, "from_cr": from_cr, "to_cr": to_cr})
        return self.cur.fetchone() is not None

    def transfer_locks(self, from_cr: str, to_cr: str) -> None:
        self.cur.execute(TRANSFER_LOCKS_SQL, {"tenant_id": self.tenant, "from_cr": from_cr, "to_cr": to_cr})

    def workflow_start(self, workflow_id: str, detail: Mapping[str, Any]) -> WorkflowStep:
        return self.state.start(workflow_type=WORKFLOW_TYPE, workflow_id=workflow_id, initial_state="DRAFT",
                                idempotency_key=START_KEY, detail=detail)

    def workflow_transition(self, workflow_id: str, from_state: str, to_state: str, key: str,
                            actor_id: str | None, reason: str | None) -> WorkflowStep:
        return self.state.transition(workflow_id=workflow_id, from_state=from_state, to_state=to_state,
                                     idempotency_key=key, actor_id=actor_id, reason=reason)

    def find_step(self, workflow_id: str, key: str) -> WorkflowStep | None:
        return self.state.find_step(workflow_id, key)

    # meta_policies / meta_policy_evaluations / campaign_write_requests use the C4 policy: the D5 methods set
    # app.meta_tenant_rls = 'on' (transaction-local) besides app.tenant_id, and filter tenant_id in SQL.
    def active_policies(self) -> list[Any]:
        from ptt_meta.policy_params import list_active_policies_cur

        return list_active_policies_cur(self.cur, self.tenant)

    def record_policy_evaluation(self, row: Mapping[str, Any]) -> str:
        from ptt_meta.meta_policy_live import insert_evaluation_cur

        if row["tenant_id"] != self.tenant:
            raise ChangeRequestError("tenant_mismatch")
        return insert_evaluation_cur(self.cur, row)

    def attach_policy(self, cr_id: str, evaluation_id: str, risk_level: str | None, policy_version: int | None) -> None:
        from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

        self.cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": self.tenant})
        self.cur.execute(ATTACH_POLICY_SQL, {"tenant_id": self.tenant, "cr_id": cr_id, "evaluation_id": evaluation_id,
                                             "risk_level": risk_level, "policy_version": policy_version})
        if self.cur.fetchone() is None:
            raise ChangeRequestError("not_found")

    def policy_state(self, cr_id: str) -> dict[str, Any] | None:
        self.cur.execute(POLICY_STATE_SQL, {"tenant_id": self.tenant, "cr_id": cr_id})
        row = self.cur.fetchone()
        if row is None:
            return None
        return {"status": row[0], "policy_evaluation_id": row[1], "risk_level": row[2], "policy_version": row[3]}


class PostgresChangeRequestRepository:
    def __init__(self, connect: Callable[[], Any]) -> None:
        self._connect = connect

    @contextmanager
    def unit(self, tenant_id: str) -> Iterator[_PgUnit]:
        with tenant_transaction(self._connect, tenant_id) as cur:
            yield _PgUnit(cur, tenant_id)
