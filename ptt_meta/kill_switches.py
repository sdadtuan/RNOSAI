"""GĐ3 D3: Multi-level Kill Switch K0–K5 behind PTT_META_AGENT_KILL_SWITCH_ENABLED (default OFF).

Spec v2.6 sections 3.8, 4.9.3 (step 1), 4.9.8, 5.3, FR-7.20, AC-7, E_KILL_SWITCH; GĐ3 plan 4.3.

Design invariants:
- Process emergency stop PTT_META_AGENT_KILL_K0 is ALWAYS checked first and without touching the
  database, even when PTT_META_AGENT_KILL_SWITCH_ENABLED is OFF or the database is unreachable.
- When PTT_META_AGENT_KILL_SWITCH_ENABLED is OFF and K0 env is not engaged, evaluate_kill_switches
  never queries the database and returns blocked=False.
- Evaluation order when enabled: K0 env -> K0 DB (SELECT public.ptt_meta_k0_active()) -> K1 (tenant)
  -> K2 (client) -> K3 (ad account) -> K4 (playbook, tenant-wide or <client_id>:<playbook_code>)
  -> K5 (pinned object in meta_object_pins / meta_kill_switches, blocking agent/playbook sources only).
- Database errors while evaluating with the flag ON fail closed for writes (blocked=True,
  reason_code='E_KILL_SWITCH_STATE_UNKNOWN', proposal).
- K1–K5 queries run inside a strict tenant transaction (set_config('app.tenant_id', ..., true));
  K0 across tenants iterates active tenants one transaction per tenant (never BYPASSRLS).
- APPROVED -> ON_HOLD uses the existing ALLOWED_TRANSITIONS path APPROVED -> SCHEDULED -> ON_HOLD
  inside a single tenant transaction so no new state-machine edge is invented.
- EXECUTING CRs are never interrupted mid-call; they are latched for saga stop before the next step
  (should_stop_before_next_step -> suggested_state='PARTIAL').
- Resuming ON_HOLD CRs expires holds >= 24h (spec 4.9.8 default) to EXPIRED (releasing object locks)
  and re-evaluates Policy Engine at stage='pre_execute' before allowing ON_HOLD -> SCHEDULED.
- Zero Meta writes, zero network calls, zero LLM paths (AC-29).

D4 follow-ups:
- public.ptt_meta_k0_active() only sees K0 rows under FORCE RLS when its owner has rolsuper or
  rolbypassrls; verify_k0_function_owner() reports that and never changes ownership.
- Re-activating an already active switch re-sweeps CRs a previous partial run missed.
- Clearing a switch removes the kill_switch_halt marker of EXECUTING/PARTIAL CRs that no other
  switch still blocks.
- K5 on a parent campaign also blocks agent/playbook CRs on its ad sets and ads.
"""
from __future__ import annotations

import json
import os
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Mapping, Protocol, Sequence, Union

from ptt_meta.agent_flags import flag_enabled, kill_k0_engaged
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.change_requests import (
    FLAG as CR_CORE_FLAG,
    SOURCES,
    ChangeRequestError,
    ChangeRequestRepository,
    InMemoryChangeRequestRepository,
    transition_change_request,
    transition_in_unit,
    workflow_id_for,
)
from ptt_meta.workflow_port import Clock, WorkflowConflict, as_utc, tenant_transaction, utc_now
from ptt_meta.workflow_worker import list_active_tenants

FLAG = "PTT_META_AGENT_KILL_SWITCH_ENABLED"
DEFAULT_TENANT_ENV = "PTT_META_AGENT_DEFAULT_TENANT_ID"

E_KILL_SWITCH = "E_KILL_SWITCH"
# Proposal: fail-closed reason code when kill-switch DB state cannot be verified while flag is ON.
E_KILL_SWITCH_STATE_UNKNOWN = "E_KILL_SWITCH_STATE_UNKNOWN"

LEVEL_K0 = "K0"
LEVEL_K1 = "K1"
LEVEL_K2 = "K2"
LEVEL_K3 = "K3"
LEVEL_K4 = "K4"
LEVEL_K5 = "K5"
LEVELS = (LEVEL_K0, LEVEL_K1, LEVEL_K2, LEVEL_K3, LEVEL_K4, LEVEL_K5)

HOLDABLE_STATES = ("APPROVED", "SCHEDULED", "QUEUED")
# Spec 4.9.8 / C1 / C2: K5 blocks agent/playbook; human is allowed; proposal: rollback is not blocked by K5.
K5_BLOCKED_SOURCES = frozenset({"agent", "playbook"})
HOLD_MAX_DURATION = timedelta(hours=24)

# Proposal: map stored CR action names onto meta_policy.py matrix codes for pre_execute re-checks.
CR_ACTION_TO_POLICY_CODE: Mapping[str, str] = {
    "increase_budget": "budget_increase",
    "set_daily_budget": "budget_increase",
    "daily_budget": "budget_increase",
    "budget": "budget_increase",
    "decrease_budget": "budget_decrease",
    "pause_review": "pause_adset",
    "pause_adset": "pause_adset",
    "pause_ad": "pause_ad",
    "pause_campaign": "pause_campaign_protective",
    "pause": "pause_campaign_protective",
    "rename": "rename",
    "name": "rename",
}

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


class KillSwitchError(Exception):
    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(message or code)
        self.code = code


class KillSwitchDisabled(KillSwitchError):
    def __init__(self) -> None:
        super().__init__("kill_switch_disabled", f"{FLAG} is off")


def kill_switch_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def k0_env_engaged(environ: Mapping[str, str] | None = None) -> bool:
    return kill_k0_engaged(environ)


def format_k4_scope(playbook_code: str, client_id: str | None = None) -> str:
    """Proposal for K4 scope_id: '<playbook_code>' tenant-wide, or '<client_uuid>:<playbook_code>' per client."""
    code = (playbook_code or "").strip()
    if not code:
        raise KillSwitchError("scope_id_required", "playbook_code is required for K4")
    if client_id is None or not str(client_id).strip():
        return code
    cid = _require_uuid("client_id", client_id)
    return f"{cid}:{code}"


def _require_uuid(name: str, value: str | None, *, optional: bool = False) -> str | None:
    if value is None and optional:
        return None
    if not isinstance(value, str) or not _UUID.fullmatch(value.strip()):
        raise KillSwitchError(f"{name}_invalid")
    return value.strip().lower()


def _normalize_scope(level: str, scope_id: str | None) -> str | None:
    if level not in LEVELS:
        raise KillSwitchError("level_invalid", f"unknown kill switch level {level!r}")
    raw = (scope_id or "").strip()
    if level in (LEVEL_K0, LEVEL_K1):
        if raw:
            raise KillSwitchError("scope_id_not_allowed", f"{level} does not take a scope_id")
        return None
    if not raw:
        raise KillSwitchError("scope_id_required", f"{level} requires scope_id")
    if level == LEVEL_K2:
        return _require_uuid("scope_id", raw)
    if level == LEVEL_K4 and ":" in raw:
        prefix, code = raw.split(":", 1)
        cid = _require_uuid("client_id", prefix)
        if not code.strip():
            raise KillSwitchError("scope_id_required", "K4 playbook_code cannot be empty")
        return f"{cid}:{code.strip()}"
    return raw


def _resolve_platform_tenant(
    explicit: str | None,
    environ: Mapping[str, str] | None,
) -> str | None:
    candidate = (explicit or "").strip()
    if not candidate:
        source = os.environ if environ is None else environ
        candidate = (source.get(DEFAULT_TENANT_ENV) or "").strip()
    if not candidate:
        return None
    return _require_uuid("platform_tenant_id", candidate)


@dataclass(frozen=True)
class KillSwitchRow:
    id: str
    tenant_id: str
    level: str
    scope_id: str | None
    active: bool
    reason: str | None
    actor: str | None
    activated_at: datetime | None
    deactivated_at: datetime | None = None
    created_at: datetime | None = None


@dataclass(frozen=True)
class ObjectPinRow:
    id: str
    tenant_id: str
    client_id: str
    object_id: str
    actor_id: str
    until_at: datetime | None = None
    created_at: datetime | None = None


@dataclass(frozen=True)
class KillSwitchContext:
    tenant_id: str | None = None
    client_id: str | None = None
    ad_account_id: str | None = None
    playbook_code: str | None = None
    object_id: str | None = None
    object_ids: tuple[str, ...] = ()
    source: str = "agent"
    campaign_id: str | None = None


@dataclass(frozen=True)
class KillSwitchDecision:
    blocked: bool
    level: str | None
    reason_code: str | None
    detail: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class _TenantKillState:
    k0_active: bool
    active_switches: tuple[tuple[str, str | None, str], ...]  # (level, scope_id, switch_id)
    pinned_object_ids: frozenset[str]


@dataclass(frozen=True)
class CandidateCR:
    id: str
    tenant_id: str
    client_id: str
    status: str
    source: str | None
    action: str | None
    ad_account_id: str | None
    object_level: str | None
    external_object_id: str | None
    external_campaign_id: str | None
    object_ids: tuple[str, ...]
    playbook_code: str | None
    currency: str | None
    diff: Any
    halted: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class ActivateResult:
    switch: KillSwitchRow
    already_active: bool
    held_cr_ids: tuple[str, ...] = ()
    flagged_executing_cr_ids: tuple[str, ...] = ()
    tenant_errors: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class ResumeHoldStay:
    cr_id: str
    tenant_id: str
    reason: str
    decision_code: str | None = None


@dataclass(frozen=True)
class ResumeResult:
    scheduled_cr_ids: tuple[str, ...] = ()
    expired_cr_ids: tuple[str, ...] = ()
    still_held: tuple[ResumeHoldStay, ...] = ()
    tenant_errors: tuple[tuple[str, str], ...] = ()
    cleared_halt_cr_ids: tuple[str, ...] = ()
    kept_halt_cr_ids: tuple[str, ...] = ()


@dataclass(frozen=True)
class K0FunctionOwnerCheck:
    ok: bool
    owner: str | None
    rolsuper: bool
    rolbypassrls: bool
    reason: str | None = None


@dataclass(frozen=True)
class DeactivateResult:
    switch: KillSwitchRow | None
    was_active: bool
    resume: ResumeResult | None = None


@dataclass(frozen=True)
class SagaStopDecision:
    stop: bool
    suggested_state: str | None
    level: str | None
    reason_code: str | None
    detail: Mapping[str, Any] = field(default_factory=dict)


class KillSwitchStore(Protocol):
    def now(self) -> datetime: ...
    def read_state(
        self,
        tenant_id: str,
        *,
        object_ids: Sequence[str],
        check_pins: bool,
    ) -> _TenantKillState: ...
    def activate_row(
        self,
        tenant_id: str,
        *,
        level: str,
        scope_id: str | None,
        actor: str,
        reason: str,
        client_id: str | None = None,
    ) -> tuple[KillSwitchRow, bool]: ...
    def deactivate_row(
        self,
        tenant_id: str,
        *,
        level: str,
        scope_id: str | None,
        client_id: str | None = None,
    ) -> tuple[KillSwitchRow | None, bool]: ...
    def active_tenants(self, cr_repo: ChangeRequestRepository | None = None) -> list[str]: ...
    def list_crs_in_states(
        self,
        cr_repo: ChangeRequestRepository,
        tenant_id: str,
        states: Sequence[str],
    ) -> list[CandidateCR]: ...
    def flag_executing_cr(
        self,
        cr_repo: ChangeRequestRepository,
        *,
        tenant_id: str,
        cr_id: str,
        halt_info: Mapping[str, Any],
    ) -> bool: ...
    def latest_on_hold_entry(
        self,
        cr_repo: ChangeRequestRepository,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> tuple[datetime, str] | None: ...
    def is_cr_halted(
        self,
        cr_repo: ChangeRequestRepository | None,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> Mapping[str, Any] | None: ...
    def clear_cr_halt(
        self,
        cr_repo: ChangeRequestRepository | None,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> bool: ...


def _coerce_context(ctx: KillSwitchContext | Mapping[str, Any]) -> KillSwitchContext:
    if isinstance(ctx, KillSwitchContext):
        return ctx
    raw_ids = ctx.get("object_ids") or ()
    extra_ids = tuple(str(x).strip() for x in raw_ids if str(x).strip()) if isinstance(raw_ids, (list, tuple, set, frozenset)) else ()
    return KillSwitchContext(
        tenant_id=str(ctx["tenant_id"]).strip() if ctx.get("tenant_id") is not None else None,
        client_id=str(ctx["client_id"]).strip() if ctx.get("client_id") is not None else None,
        ad_account_id=str(ctx["ad_account_id"]).strip() if ctx.get("ad_account_id") is not None else None,
        playbook_code=str(ctx["playbook_code"]).strip() if ctx.get("playbook_code") is not None else None,
        object_id=str(ctx["object_id"]).strip() if ctx.get("object_id") is not None else None,
        object_ids=extra_ids,
        source=str(ctx.get("source") or "agent").strip(),
        campaign_id=str(ctx["campaign_id"]).strip() if ctx.get("campaign_id") else None,
    )


def _all_object_ids(c: KillSwitchContext) -> tuple[str, ...]:
    seen: list[str] = []
    for oid in ((c.object_id,) if c.object_id else ()) + tuple(c.object_ids):
        text = (oid or "").strip()
        if text and text not in seen:
            seen.append(text)
    return tuple(seen)


def evaluate_kill_switches(
    ctx: KillSwitchContext | Mapping[str, Any],
    *,
    store: KillSwitchStore | None = None,
    environ: Mapping[str, str] | None = None,
) -> KillSwitchDecision:
    """Evaluate K0 env -> K0 DB -> K1 -> K2 -> K3 -> K4 -> K5.

    K0 env is checked before anything else and never needs a database connection.
    When PTT_META_AGENT_KILL_SWITCH_ENABLED is OFF and K0 env is not set, returns blocked=False
    without touching `store`.
    """
    if k0_env_engaged(environ):
        return KillSwitchDecision(
            blocked=True,
            level=LEVEL_K0,
            reason_code=E_KILL_SWITCH,
            detail={"via": "env", "flag": "PTT_META_AGENT_KILL_K0"},
        )
    if not kill_switch_enabled(environ):
        return KillSwitchDecision(blocked=False, level=None, reason_code=None, detail={"enabled": False})

    parsed = _coerce_context(ctx)
    if store is None:
        return KillSwitchDecision(
            blocked=True,
            level=None,
            reason_code=E_KILL_SWITCH_STATE_UNKNOWN,
            detail={"error": "missing_store"},
        )
    if not parsed.tenant_id or not _UUID.fullmatch(parsed.tenant_id):
        return KillSwitchDecision(
            blocked=True,
            level=None,
            reason_code=E_KILL_SWITCH_STATE_UNKNOWN,
            detail={"error": "tenant_id_required"},
        )
    tenant = parsed.tenant_id.lower()
    source = parsed.source if parsed.source in SOURCES else "agent"
    object_ids = _all_object_ids(parsed)
    if parsed.campaign_id and parsed.campaign_id not in object_ids:
        object_ids = (*object_ids, parsed.campaign_id)
    check_pins = source in K5_BLOCKED_SOURCES and bool(object_ids)

    try:
        state = store.read_state(tenant, object_ids=object_ids, check_pins=check_pins)
    except Exception as exc:
        return KillSwitchDecision(
            blocked=True,
            level=None,
            reason_code=E_KILL_SWITCH_STATE_UNKNOWN,
            detail={"error": type(exc).__name__},
        )

    if state.k0_active:
        return KillSwitchDecision(
            blocked=True,
            level=LEVEL_K0,
            reason_code=E_KILL_SWITCH,
            detail={"via": "db"},
        )

    by_level: dict[str, list[tuple[str | None, str]]] = {}
    for lvl, sid, sw_id in state.active_switches:
        by_level.setdefault(lvl, []).append((sid, sw_id))

    if by_level.get(LEVEL_K1):
        _, sw_id = by_level[LEVEL_K1][0]
        return KillSwitchDecision(
            blocked=True,
            level=LEVEL_K1,
            reason_code=E_KILL_SWITCH,
            detail={"switch_id": sw_id, "tenant_id": tenant},
        )

    client_norm = parsed.client_id.lower() if parsed.client_id else None
    if client_norm and by_level.get(LEVEL_K2):
        for sid, sw_id in by_level[LEVEL_K2]:
            if (sid or "").lower() == client_norm:
                return KillSwitchDecision(
                    blocked=True,
                    level=LEVEL_K2,
                    reason_code=E_KILL_SWITCH,
                    detail={"switch_id": sw_id, "scope_id": sid},
                )

    if parsed.ad_account_id and by_level.get(LEVEL_K3):
        for sid, sw_id in by_level[LEVEL_K3]:
            if sid == parsed.ad_account_id:
                return KillSwitchDecision(
                    blocked=True,
                    level=LEVEL_K3,
                    reason_code=E_KILL_SWITCH,
                    detail={"switch_id": sw_id, "scope_id": sid},
                )

    if parsed.playbook_code and by_level.get(LEVEL_K4):
        valid_k4 = {parsed.playbook_code}
        if client_norm:
            valid_k4.add(f"{client_norm}:{parsed.playbook_code}")
        for sid, sw_id in by_level[LEVEL_K4]:
            if sid in valid_k4:
                return KillSwitchDecision(
                    blocked=True,
                    level=LEVEL_K4,
                    reason_code=E_KILL_SWITCH,
                    detail={"switch_id": sw_id, "scope_id": sid},
                )

    if source in K5_BLOCKED_SOURCES and object_ids:
        k5_switches = {sid: sw_id for sid, sw_id in by_level.get(LEVEL_K5, ()) if sid}
        for oid in object_ids:
            if oid in state.pinned_object_ids:
                return KillSwitchDecision(
                    blocked=True,
                    level=LEVEL_K5,
                    reason_code=E_KILL_SWITCH,
                    detail={"via": "meta_object_pins", "object_id": oid},
                )
            if oid in k5_switches:
                return KillSwitchDecision(
                    blocked=True,
                    level=LEVEL_K5,
                    reason_code=E_KILL_SWITCH,
                    detail={"via": "meta_kill_switches", "switch_id": k5_switches[oid], "object_id": oid},
                )

    return KillSwitchDecision(blocked=False, level=None, reason_code=None, detail={})


def parent_campaign_of(cr: CandidateCR) -> str | None:
    """external_campaign_id of an ad set/ad CR when it names a parent campaign (D2 falls back to the
    object id itself when no parent is known, which is not a parent)."""
    if cr.object_level not in ("adset", "ad"):
        return None
    parent = (cr.external_campaign_id or "").strip()
    if not parent or parent == cr.external_object_id or parent in cr.object_ids:
        return None
    return parent


def _kill_context_for_cr(cr: CandidateCR) -> KillSwitchContext:
    return KillSwitchContext(
        tenant_id=cr.tenant_id,
        client_id=cr.client_id,
        ad_account_id=cr.ad_account_id,
        playbook_code=cr.playbook_code,
        object_id=cr.external_object_id,
        object_ids=cr.object_ids,
        source=cr.source or "agent",
        campaign_id=parent_campaign_of(cr),
    )


def _cr_matches_scope(
    cr: CandidateCR,
    *,
    level: str,
    scope_id: str | None,
    client_id: str | None = None,
) -> bool:
    if level in (LEVEL_K0, LEVEL_K1):
        return True
    if level == LEVEL_K2:
        return bool(scope_id) and cr.client_id.lower() == scope_id.lower()
    if level == LEVEL_K3:
        return bool(scope_id) and cr.ad_account_id == scope_id
    if level == LEVEL_K4:
        if not scope_id or not cr.playbook_code:
            return False
        if ":" in scope_id:
            scoped_client, code = scope_id.split(":", 1)
            return cr.client_id.lower() == scoped_client.lower() and cr.playbook_code == code
        return cr.playbook_code == scope_id
    if level == LEVEL_K5:
        if not scope_id:
            return False
        if (cr.source or "agent") not in K5_BLOCKED_SOURCES:
            return False
        if client_id and cr.client_id.lower() != client_id.lower():
            return False
        all_objs = set(cr.object_ids)
        if cr.external_object_id:
            all_objs.add(cr.external_object_id)
        if cr.external_campaign_id and cr.object_level == "campaign":
            all_objs.add(cr.external_campaign_id)
        parent = parent_campaign_of(cr)
        if parent:
            all_objs.add(parent)
        return scope_id in all_objs
    return False


def _hold_single_cr(
    cr_repo: ChangeRequestRepository,
    *,
    cr: CandidateCR,
    switch_id: str,
    level: str,
    actor: str,
    cr_environ: Mapping[str, str],
) -> bool:
    return hold_candidate_cr(
        cr_repo,
        cr=cr,
        key_prefix=f"ks:{switch_id}",
        reason=f"kill_switch:{level}",
        actor=actor,
        cr_environ=cr_environ,
    )


def hold_candidate_cr(
    cr_repo: ChangeRequestRepository,
    *,
    cr: CandidateCR,
    key_prefix: str,
    reason: str,
    actor: str,
    cr_environ: Mapping[str, str],
) -> bool:
    """Move an APPROVED/SCHEDULED/QUEUED CR to ON_HOLD. Returns False when it is no longer in that
    state (lost a race) instead of raising."""
    try:
        if cr.status == "APPROVED":
            # Spec 4.9.8 requires APPROVED -> ON_HOLD; D2 ALLOWED_TRANSITIONS only has
            # APPROVED -> SCHEDULED -> ON_HOLD, so both steps run atomically in one transaction.
            with cr_repo.unit(cr.tenant_id) as unit:
                transition_in_unit(
                    unit,
                    cr_id=cr.id,
                    from_state="APPROVED",
                    to_state="SCHEDULED",
                    idempotency_key=f"{key_prefix}:schedule:{cr.id}",
                    actor_id=actor,
                    reason=reason,
                )
                transition_in_unit(
                    unit,
                    cr_id=cr.id,
                    from_state="SCHEDULED",
                    to_state="ON_HOLD",
                    idempotency_key=f"{key_prefix}:hold:{cr.id}",
                    actor_id=actor,
                    reason=reason,
                )
            return True
        if cr.status in ("SCHEDULED", "QUEUED"):
            transition_change_request(
                cr_repo,
                tenant_id=cr.tenant_id,
                cr_id=cr.id,
                from_state=cr.status,
                to_state="ON_HOLD",
                idempotency_key=f"{key_prefix}:hold:{cr.id}",
                actor_id=actor,
                reason=reason,
                environ=cr_environ,
            )
            return True
    except (ChangeRequestError, WorkflowConflict):
        return False
    return False


def activate_kill_switch(
    store: KillSwitchStore,
    *,
    tenant_id: str,
    level: str,
    scope_id: str | None = None,
    actor: str,
    reason: str,
    cr_repo: ChangeRequestRepository | None = None,
    platform_tenant_id: str | None = None,
    client_id: str | None = None,
    tenants: Iterable[str] | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> ActivateResult:
    """Activate K0–K5, record audit, move matching APPROVED/SCHEDULED/QUEUED CRs to ON_HOLD, and
    latch matching EXECUTING CRs to stop before their next saga step. Idempotent when already active."""
    if not kill_switch_enabled(environ):
        raise KillSwitchDisabled()
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    norm_scope = _normalize_scope(level, scope_id)
    norm_client = _require_uuid("client_id", client_id, optional=True)
    actor_clean = (actor or "").strip()
    if not actor_clean:
        raise KillSwitchError("actor_required", "actor is required")
    reason_clean = (reason or "").strip()
    if not reason_clean:
        raise KillSwitchError("reason_required", "reason is required to activate a kill switch")

    if level == LEVEL_K0:
        platform = _resolve_platform_tenant(platform_tenant_id, environ)
        if not platform:
            raise KillSwitchError(
                "platform_tenant_required",
                f"K0 requires platform_tenant_id or {DEFAULT_TENANT_ENV}",
            )
        if tenant != platform:
            raise KillSwitchError(
                "k0_requires_platform_tenant",
                "K0 may only be activated on the platform tenant",
            )

    switch, already_active = store.activate_row(
        tenant,
        level=level,
        scope_id=norm_scope,
        actor=actor_clean,
        reason=reason_clean,
        client_id=norm_client,
    )

    held_ids: list[str] = []
    executing_ids: list[str] = []
    errors: list[tuple[str, str]] = []
    if cr_repo is not None:
        held_ids, executing_ids, errors = _sweep_crs_for_switch(
            store,
            cr_repo,
            switch=switch,
            tenant=tenant,
            level=level,
            scope_id=norm_scope,
            client_id=norm_client,
            actor=actor_clean,
            reason=reason_clean,
            tenants=tenants,
            environ=environ,
        )

    # Proposal: a repeat call on an active switch is audited only when its sweep moved something.
    if not already_active or held_ids or executing_ids:
        record_audit(
            AuditEvent(
                action="kill_switch.activated",
                actor=actor_clean,
                object_ref=switch.id,
                tenant_id=tenant,
                after={
                    "level": level,
                    "scope_id": norm_scope,
                    "active": True,
                    "reason": reason_clean,
                    "already_active": already_active,
                    "held_cr_ids": held_ids,
                    "flagged_executing_cr_ids": executing_ids,
                },
            ),
            audit_sink,
        )
    return ActivateResult(
        switch=switch,
        already_active=already_active,
        held_cr_ids=tuple(held_ids),
        flagged_executing_cr_ids=tuple(executing_ids),
        tenant_errors=tuple(errors),
    )


def _sweep_crs_for_switch(
    store: KillSwitchStore,
    cr_repo: ChangeRequestRepository,
    *,
    switch: KillSwitchRow,
    tenant: str,
    level: str,
    scope_id: str | None,
    client_id: str | None,
    actor: str,
    reason: str,
    tenants: Iterable[str] | None,
    environ: Mapping[str, str] | None,
) -> tuple[list[str], list[str], list[tuple[str, str]]]:
    """Hold APPROVED/SCHEDULED/QUEUED CRs in scope and latch EXECUTING ones. CRs already ON_HOLD are
    never listed and EXECUTING CRs that already carry a halt marker are skipped, so a repeat sweep
    only picks up what an earlier run missed."""
    cr_env = {**(os.environ if environ is None else environ), CR_CORE_FLAG: "1"}
    target_tenants = (
        list(tenants)
        if tenants is not None
        else (store.active_tenants(cr_repo) if level == LEVEL_K0 else [tenant])
    )
    halt_info = {
        "level": level,
        "switch_id": switch.id,
        "scope_id": scope_id,
        "actor": actor,
        "reason": reason,
        "at": store.now().isoformat(),
    }
    held_ids: list[str] = []
    executing_ids: list[str] = []
    errors: list[tuple[str, str]] = []
    for target_tenant in target_tenants:
        try:
            candidates = store.list_crs_in_states(cr_repo, target_tenant, (*HOLDABLE_STATES, "EXECUTING"))
            for cr in candidates:
                if not _cr_matches_scope(cr, level=level, scope_id=scope_id, client_id=client_id):
                    continue
                if cr.status == "EXECUTING":
                    if cr.halted:
                        continue
                    if store.flag_executing_cr(cr_repo, tenant_id=target_tenant, cr_id=cr.id, halt_info=halt_info):
                        executing_ids.append(cr.id)
                elif _hold_single_cr(
                    cr_repo,
                    cr=cr,
                    switch_id=switch.id,
                    level=level,
                    actor=actor,
                    cr_environ=cr_env,
                ):
                    held_ids.append(cr.id)
        except Exception as exc:
            if level == LEVEL_K0:
                errors.append((target_tenant, f"{type(exc).__name__}: {exc}"[:500]))
            else:
                raise
    return held_ids, executing_ids, errors


PolicyInputProvider = Callable[[CandidateCR], Union[tuple[dict[str, Any], dict[str, Any]], dict[str, Any]]]


def _policy_inputs_for_cr(
    cr: CandidateCR,
    policy_context: Mapping[str, Any] | PolicyInputProvider | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    diff_map = cr.diff if isinstance(cr.diff, Mapping) else {}
    code = str(diff_map.get("code") or CR_ACTION_TO_POLICY_CODE.get(cr.action or "", cr.action or ""))
    action: dict[str, Any] = {
        "code": code,
        "object_id": cr.external_object_id,
    }
    currency = cr.currency or diff_map.get("currency")
    if currency:
        action["currency"] = currency
    if "pct" in diff_map:
        action["pct"] = diff_map["pct"]
    if cr.playbook_code:
        action["playbook_code"] = cr.playbook_code

    ctx: dict[str, Any] = {}
    if callable(policy_context):
        provided = policy_context(cr)
        if isinstance(provided, tuple) and len(provided) == 2:
            action.update(provided[0])
            ctx.update(provided[1])
        elif isinstance(provided, Mapping):
            ctx.update(provided)
    elif isinstance(policy_context, Mapping):
        ctx.update(policy_context)
    return action, ctx


def resume_held_crs(
    store: KillSwitchStore,
    cr_repo: ChangeRequestRepository,
    *,
    tenant_id: str,
    level: str,
    scope_id: str | None = None,
    actor: str,
    client_id: str | None = None,
    platform_tenant_id: str | None = None,
    tenants: Iterable[str] | None = None,
    policy_context: Mapping[str, Any] | PolicyInputProvider | None = None,
    now: datetime | None = None,
    hold_max_duration: timedelta = HOLD_MAX_DURATION,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> ResumeResult:
    """Release ON_HOLD CRs in the cleared scope when no other kill switch blocks them:
    - held >= 24h (spec 4.9.8 default) -> EXPIRED (releases object locks);
    - within 24h -> re-evaluate Policy Engine at stage='pre_execute'; only non-DENY and non-on_hold
      moves ON_HOLD -> SCHEDULED. Otherwise keeps ON_HOLD and records the reason.
    """
    if not kill_switch_enabled(environ):
        raise KillSwitchDisabled()
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    norm_scope = _normalize_scope(level, scope_id)
    norm_client = _require_uuid("client_id", client_id, optional=True)
    actor_clean = (actor or "").strip()
    if not actor_clean:
        raise KillSwitchError("actor_required", "actor is required")
    if level == LEVEL_K0:
        platform = _resolve_platform_tenant(platform_tenant_id, environ)
        if not platform or tenant != platform:
            raise KillSwitchError("k0_requires_platform_tenant", "K0 requires the platform tenant")

    from ptt_meta.meta_policy import simulate_policy

    effective_now = as_utc("now", now) if now is not None else as_utc("clock", store.now())
    cr_env = {**(os.environ if environ is None else environ), CR_CORE_FLAG: "1"}
    target_tenants = (
        list(tenants)
        if tenants is not None
        else (store.active_tenants(cr_repo) if level == LEVEL_K0 else [tenant])
    )

    scheduled: list[str] = []
    expired: list[str] = []
    still_held: list[ResumeHoldStay] = []
    errors: list[tuple[str, str]] = []
    cleared_halts: list[str] = []
    kept_halts: list[str] = []

    for target_tenant in target_tenants:
        try:
            halted_crs = store.list_crs_in_states(cr_repo, target_tenant, ("EXECUTING", "PARTIAL"))
            for cr in halted_crs:
                if not cr.halted or not _halt_belongs_to_scope(
                    cr, level=level, scope_id=norm_scope, client_id=norm_client
                ):
                    continue
                blocking = evaluate_kill_switches(_kill_context_for_cr(cr), store=store, environ=environ)
                if blocking.blocked:
                    kept_halts.append(cr.id)
                    continue
                if store.clear_cr_halt(cr_repo, tenant_id=cr.tenant_id, cr_id=cr.id):
                    cleared_halts.append(cr.id)
                    record_audit(
                        AuditEvent(
                            action="kill_switch.halt_cleared",
                            actor=actor_clean,
                            object_ref=cr.id,
                            tenant_id=cr.tenant_id,
                            before={"kill_switch_halt": dict(cr.halted)},
                            after={"status": cr.status, "cleared_by_level": level, "scope_id": norm_scope},
                        ),
                        audit_sink,
                    )

            held_crs = store.list_crs_in_states(cr_repo, target_tenant, ("ON_HOLD",))
            for cr in held_crs:
                if not _cr_matches_scope(cr, level=level, scope_id=norm_scope, client_id=norm_client):
                    continue
                still_blocked = evaluate_kill_switches(_kill_context_for_cr(cr), store=store, environ=environ)
                if still_blocked.blocked:
                    reason = f"kill_switch:{still_blocked.level or still_blocked.reason_code}"
                    still_held.append(ResumeHoldStay(cr.id, cr.tenant_id, reason, still_blocked.reason_code))
                    continue

                entry = store.latest_on_hold_entry(cr_repo, tenant_id=cr.tenant_id, cr_id=cr.id)
                if entry is None:
                    still_held.append(ResumeHoldStay(cr.id, cr.tenant_id, "missing_on_hold_step"))
                    continue
                held_since, hold_token = entry
                if effective_now >= as_utc("held_since", held_since) + hold_max_duration:
                    transition_change_request(
                        cr_repo,
                        tenant_id=cr.tenant_id,
                        cr_id=cr.id,
                        from_state="ON_HOLD",
                        to_state="EXPIRED",
                        idempotency_key=f"ks:expire:{hold_token}:{cr.id}",
                        actor_id=actor_clean,
                        reason="on_hold_expired_24h",
                        environ=cr_env,
                    )
                    expired.append(cr.id)
                    continue

                action, ctx = _policy_inputs_for_cr(cr, policy_context)
                ctx.update(
                    {
                        "stage": "pre_execute",
                        "tenant_id": cr.tenant_id,
                        "client_id": cr.client_id,
                        "ad_account_id": cr.ad_account_id,
                        "playbook_code": cr.playbook_code,
                        "object_id": cr.external_object_id,
                        "object_ids": cr.object_ids,
                        "campaign_id": parent_campaign_of(cr),
                        "source": cr.source or "agent",
                        "kill_switch_store": store,
                        "environ": environ,
                    }
                )
                scored = simulate_policy(action, ctx)
                if scored["decision"] == "DENY" or scored.get("on_hold"):
                    hold_reason = f"policy_pre_execute:{scored['decision_code']}"
                    still_held.append(
                        ResumeHoldStay(cr.id, cr.tenant_id, hold_reason, str(scored["decision_code"]))
                    )
                    record_audit(
                        AuditEvent(
                            action="change_request.hold_retained",
                            actor=actor_clean,
                            object_ref=cr.id,
                            tenant_id=cr.tenant_id,
                            after={
                                "status": "ON_HOLD",
                                "stage": "pre_execute",
                                "decision_code": scored["decision_code"],
                                "explanation": scored["explanation"],
                            },
                        ),
                        audit_sink,
                    )
                    continue

                transition_change_request(
                    cr_repo,
                    tenant_id=cr.tenant_id,
                    cr_id=cr.id,
                    from_state="ON_HOLD",
                    to_state="SCHEDULED",
                    idempotency_key=f"ks:resume:{hold_token}:{cr.id}",
                    actor_id=actor_clean,
                    reason=f"kill_switch_cleared:{level}",
                    environ=cr_env,
                )
                scheduled.append(cr.id)
        except Exception as exc:
            if level == LEVEL_K0:
                errors.append((target_tenant, f"{type(exc).__name__}: {exc}"[:500]))
            else:
                raise

    return ResumeResult(
        scheduled_cr_ids=tuple(scheduled),
        expired_cr_ids=tuple(expired),
        still_held=tuple(still_held),
        tenant_errors=tuple(errors),
        cleared_halt_cr_ids=tuple(cleared_halts),
        kept_halt_cr_ids=tuple(kept_halts),
    )


def _halt_belongs_to_scope(
    cr: CandidateCR,
    *,
    level: str,
    scope_id: str | None,
    client_id: str | None,
) -> bool:
    halt = cr.halted or {}
    if halt.get("level") == level and (halt.get("scope_id") or None) == scope_id:
        return True
    return _cr_matches_scope(cr, level=level, scope_id=scope_id, client_id=client_id)


def deactivate_kill_switch(
    store: KillSwitchStore,
    *,
    tenant_id: str,
    level: str,
    scope_id: str | None = None,
    actor: str,
    reason: str,
    client_id: str | None = None,
    platform_tenant_id: str | None = None,
    cr_repo: ChangeRequestRepository | None = None,
    resume: bool = False,
    tenants: Iterable[str] | None = None,
    policy_context: Mapping[str, Any] | PolicyInputProvider | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> DeactivateResult:
    """Deactivate an active kill switch, write audit ('kill_switch.deactivated' with actor as
    deactivated_by), and optionally run resume_held_crs when resume=True and cr_repo is given.
    RBAC (two-person K0, Admin+Approver K1...) belongs to D6/D13."""
    if not kill_switch_enabled(environ):
        raise KillSwitchDisabled()
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    norm_scope = _normalize_scope(level, scope_id)
    norm_client = _require_uuid("client_id", client_id, optional=True)
    actor_clean = (actor or "").strip()
    if not actor_clean:
        raise KillSwitchError("actor_required", "actor is required")
    reason_clean = (reason or "").strip()
    if not reason_clean:
        raise KillSwitchError("reason_required", "reason is required to deactivate a kill switch")

    if level == LEVEL_K0:
        platform = _resolve_platform_tenant(platform_tenant_id, environ)
        if not platform:
            raise KillSwitchError(
                "platform_tenant_required",
                f"K0 requires platform_tenant_id or {DEFAULT_TENANT_ENV}",
            )
        if tenant != platform:
            raise KillSwitchError(
                "k0_requires_platform_tenant",
                "K0 may only be deactivated on the platform tenant",
            )

    switch, was_active = store.deactivate_row(
        tenant,
        level=level,
        scope_id=norm_scope,
        client_id=norm_client,
    )
    if not was_active or switch is None:
        return DeactivateResult(switch=None, was_active=False, resume=None)

    record_audit(
        AuditEvent(
            action="kill_switch.deactivated",
            actor=actor_clean,
            object_ref=switch.id,
            tenant_id=tenant,
            before={"level": level, "scope_id": norm_scope, "active": True},
            after={
                "level": level,
                "scope_id": norm_scope,
                "active": False,
                "deactivated_by": actor_clean,
                "reason": reason_clean,
            },
        ),
        audit_sink,
    )

    resume_out: ResumeResult | None = None
    if resume and cr_repo is not None:
        resume_out = resume_held_crs(
            store,
            cr_repo,
            tenant_id=tenant,
            level=level,
            scope_id=norm_scope,
            actor=actor_clean,
            client_id=norm_client,
            platform_tenant_id=platform_tenant_id,
            tenants=tenants,
            policy_context=policy_context,
            now=now,
            environ=environ,
            audit_sink=audit_sink,
        )
    return DeactivateResult(switch=switch, was_active=True, resume=resume_out)


def should_stop_before_next_step(
    ctx: KillSwitchContext | Mapping[str, Any],
    *,
    store: KillSwitchStore | None = None,
    cr_repo: ChangeRequestRepository | None = None,
    cr_id: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> SagaStopDecision:
    """Proposal hook for Executor D7: call between atomic saga steps of an EXECUTING CR.
    Completes the current atomic call, stops before the next step, and recommends PARTIAL when
    incomplete steps remain."""
    live = evaluate_kill_switches(ctx, store=store, environ=environ)
    if live.blocked:
        return SagaStopDecision(
            stop=True,
            suggested_state="PARTIAL",
            level=live.level,
            reason_code=live.reason_code,
            detail=live.detail,
        )
    parsed = _coerce_context(ctx)
    if (
        kill_switch_enabled(environ)
        and store is not None
        and cr_id
        and parsed.tenant_id
        and _UUID.fullmatch(parsed.tenant_id)
    ):
        halted = store.is_cr_halted(cr_repo, tenant_id=parsed.tenant_id.lower(), cr_id=cr_id)
        if halted:
            return SagaStopDecision(
                stop=True,
                suggested_state="PARTIAL",
                level=str(halted.get("level")) if halted.get("level") else None,
                reason_code=E_KILL_SWITCH,
                detail={"latched": True, **dict(halted)},
            )
    return SagaStopDecision(stop=False, suggested_state=None, level=None, reason_code=None, detail={})


# ---------------------------------------------------------------------------
# In-memory store (unit tests)
# ---------------------------------------------------------------------------


@dataclass
class InMemoryKillSwitchStore:
    switches: list[KillSwitchRow] = field(default_factory=list)
    pins: list[ObjectPinRow] = field(default_factory=list)
    tenants: set[str] = field(default_factory=set)
    playbook_runs: dict[tuple[str, str], str] = field(default_factory=dict)  # (tenant, run_id) -> playbook_code
    recommendations: dict[tuple[str, str], str] = field(default_factory=dict)  # (tenant, rec_id) -> playbook_code
    halted_crs: dict[tuple[str, str], dict[str, Any]] = field(default_factory=dict)  # (tenant, cr_id) -> halt_info
    clock: Clock = utc_now
    allow_k0_db_write: bool = True

    def now(self) -> datetime:
        return as_utc("clock", self.clock())

    def add_pin(
        self,
        *,
        tenant_id: str,
        client_id: str,
        object_id: str,
        actor_id: str = "buyer-1",
        until_at: datetime | None = None,
    ) -> ObjectPinRow:
        pin = ObjectPinRow(
            id=str(uuid.uuid4()),
            tenant_id=tenant_id.lower(),
            client_id=client_id.lower(),
            object_id=object_id,
            actor_id=actor_id,
            until_at=as_utc("until_at", until_at) if until_at is not None else None,
            created_at=self.now(),
        )
        self.pins.append(pin)
        return pin

    def read_state(
        self,
        tenant_id: str,
        *,
        object_ids: Sequence[str],
        check_pins: bool,
    ) -> _TenantKillState:
        moment = self.now()
        t = tenant_id.lower()
        k0_active = any(row.level == LEVEL_K0 and row.active for row in self.switches)
        active_switches = tuple(
            (row.level, row.scope_id, row.id)
            for row in self.switches
            if row.tenant_id == t and row.active and row.level != LEVEL_K0
        )
        pinned: set[str] = set()
        if check_pins and object_ids:
            wanted = set(object_ids)
            for pin in self.pins:
                if (
                    pin.tenant_id == t
                    and pin.object_id in wanted
                    and (pin.until_at is None or pin.until_at > moment)
                ):
                    pinned.add(pin.object_id)
        return _TenantKillState(
            k0_active=k0_active,
            active_switches=active_switches,
            pinned_object_ids=frozenset(pinned),
        )

    def activate_row(
        self,
        tenant_id: str,
        *,
        level: str,
        scope_id: str | None,
        actor: str,
        reason: str,
        client_id: str | None = None,
    ) -> tuple[KillSwitchRow, bool]:
        if level == LEVEL_K0 and not self.allow_k0_db_write:
            raise KillSwitchError("meta_kill_switches_k0_platform_only")
        t = tenant_id.lower()
        self.tenants.add(t)
        key_scope = scope_id or ""
        for existing in self.switches:
            if existing.tenant_id == t and existing.level == level and (existing.scope_id or "") == key_scope and existing.active:
                return existing, True
        moment = self.now()
        row = KillSwitchRow(
            id=str(uuid.uuid4()),
            tenant_id=t,
            level=level,
            scope_id=scope_id,
            active=True,
            reason=reason,
            actor=actor,
            activated_at=moment,
            deactivated_at=None,
            created_at=moment,
        )
        self.switches.append(row)
        if level == LEVEL_K5 and client_id and scope_id:
            has_pin = any(
                p.tenant_id == t
                and p.client_id == client_id.lower()
                and p.object_id == scope_id
                and (p.until_at is None or p.until_at > moment)
                for p in self.pins
            )
            if not has_pin:
                self.add_pin(tenant_id=t, client_id=client_id, object_id=scope_id, actor_id=actor)
        return row, False

    def deactivate_row(
        self,
        tenant_id: str,
        *,
        level: str,
        scope_id: str | None,
        client_id: str | None = None,
    ) -> tuple[KillSwitchRow | None, bool]:
        if level == LEVEL_K0 and not self.allow_k0_db_write:
            raise KillSwitchError("meta_kill_switches_k0_platform_only")
        t = tenant_id.lower()
        key_scope = scope_id or ""
        moment = self.now()
        for idx, existing in enumerate(self.switches):
            if existing.tenant_id == t and existing.level == level and (existing.scope_id or "") == key_scope and existing.active:
                updated = KillSwitchRow(
                    id=existing.id,
                    tenant_id=existing.tenant_id,
                    level=existing.level,
                    scope_id=existing.scope_id,
                    active=False,
                    reason=existing.reason,
                    actor=existing.actor,
                    activated_at=existing.activated_at,
                    deactivated_at=moment,
                    created_at=existing.created_at,
                )
                self.switches[idx] = updated
                if level == LEVEL_K5 and scope_id:
                    self._expire_pins(t, scope_id, client_id, moment)
                return updated, True
        return None, False

    def _expire_pins(self, tenant_id: str, object_id: str, client_id: str | None, moment: datetime) -> None:
        for idx, pin in enumerate(self.pins):
            if (
                pin.tenant_id == tenant_id
                and pin.object_id == object_id
                and (client_id is None or pin.client_id == client_id.lower())
                and (pin.until_at is None or pin.until_at > moment)
            ):
                self.pins[idx] = ObjectPinRow(
                    id=pin.id,
                    tenant_id=pin.tenant_id,
                    client_id=pin.client_id,
                    object_id=pin.object_id,
                    actor_id=pin.actor_id,
                    until_at=moment,
                    created_at=pin.created_at,
                )

    def active_tenants(self, cr_repo: ChangeRequestRepository | None = None) -> list[str]:
        found = set(self.tenants)
        if isinstance(cr_repo, InMemoryChangeRequestRepository):
            found.update(t for (t, _) in cr_repo.store.rows)
        return sorted(found)

    def list_crs_in_states(
        self,
        cr_repo: ChangeRequestRepository,
        tenant_id: str,
        states: Sequence[str],
    ) -> list[CandidateCR]:
        if not isinstance(cr_repo, InMemoryChangeRequestRepository):
            raise TypeError("InMemoryKillSwitchStore expects InMemoryChangeRequestRepository")
        wanted = set(states)
        t = tenant_id.lower()
        out: list[CandidateCR] = []
        for (row_tenant, cr_id), row in cr_repo.store.rows.items():
            if row_tenant != t or row.get("status") not in wanted:
                continue
            item_ids = tuple(
                str(i["object_id"])
                for i in cr_repo.store.items
                if i["tenant_id"] == t and i["cr_id"] == cr_id
            )
            diff = row.get("diff")
            playbook = row.get("playbook_code")
            if not playbook and row.get("playbook_run_id"):
                playbook = self.playbook_runs.get((t, str(row["playbook_run_id"])))
            if not playbook and row.get("recommendation_id"):
                playbook = self.recommendations.get((t, str(row["recommendation_id"])))
            if not playbook and isinstance(diff, Mapping):
                playbook = diff.get("playbook_code")
            meta_resp = row.get("meta_response")
            halted = (
                meta_resp.get("kill_switch_halt")
                if isinstance(meta_resp, Mapping) and isinstance(meta_resp.get("kill_switch_halt"), Mapping)
                else self.halted_crs.get((t, cr_id))
            )
            out.append(
                CandidateCR(
                    id=str(cr_id),
                    tenant_id=t,
                    client_id=str(row["client_id"]),
                    status=str(row["status"]),
                    source=row.get("source"),
                    action=row.get("action"),
                    ad_account_id=row.get("external_account_id"),
                    object_level=row.get("object_level"),
                    external_object_id=row.get("external_object_id"),
                    external_campaign_id=row.get("external_campaign_id"),
                    object_ids=item_ids,
                    playbook_code=str(playbook) if playbook else None,
                    currency=row.get("currency"),
                    diff=diff,
                    halted=halted,
                )
            )
        return out

    def flag_executing_cr(
        self,
        cr_repo: ChangeRequestRepository,
        *,
        tenant_id: str,
        cr_id: str,
        halt_info: Mapping[str, Any],
    ) -> bool:
        if not isinstance(cr_repo, InMemoryChangeRequestRepository):
            raise TypeError("InMemoryKillSwitchStore expects InMemoryChangeRequestRepository")
        t = tenant_id.lower()
        row = cr_repo.store.rows.get((t, cr_id))
        if row is None or row.get("status") != "EXECUTING":
            return False
        info = dict(halt_info)
        self.halted_crs[(t, cr_id)] = info
        meta = dict(row.get("meta_response") or {}) if isinstance(row.get("meta_response"), Mapping) else {}
        meta["kill_switch_halt"] = info
        row["meta_response"] = meta
        return True

    def latest_on_hold_entry(
        self,
        cr_repo: ChangeRequestRepository,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> tuple[datetime, str] | None:
        if not isinstance(cr_repo, InMemoryChangeRequestRepository):
            raise TypeError("InMemoryKillSwitchStore expects InMemoryChangeRequestRepository")
        wid = workflow_id_for(cr_id)
        t = tenant_id.lower()
        matches = [
            (idx, s)
            for idx, s in enumerate(cr_repo.store.workflow.steps)
            if s.tenant_id == t and s.workflow_id == wid and s.to_state == "ON_HOLD"
        ]
        if not matches:
            return None
        idx, step = matches[-1]
        return step.at, f"s{idx}"

    def is_cr_halted(
        self,
        cr_repo: ChangeRequestRepository | None,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> Mapping[str, Any] | None:
        t = tenant_id.lower()
        if (t, cr_id) in self.halted_crs:
            return self.halted_crs[(t, cr_id)]
        if isinstance(cr_repo, InMemoryChangeRequestRepository):
            row = cr_repo.store.rows.get((t, cr_id))
            meta = row.get("meta_response") if row else None
            if isinstance(meta, Mapping) and isinstance(meta.get("kill_switch_halt"), Mapping):
                return meta["kill_switch_halt"]
        return None

    def clear_cr_halt(
        self,
        cr_repo: ChangeRequestRepository | None,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> bool:
        t = tenant_id.lower()
        cleared = self.halted_crs.pop((t, cr_id), None) is not None
        if isinstance(cr_repo, InMemoryChangeRequestRepository):
            row = cr_repo.store.rows.get((t, cr_id))
            meta = row.get("meta_response") if row else None
            if isinstance(meta, Mapping) and "kill_switch_halt" in meta:
                row["meta_response"] = {k: v for k, v in meta.items() if k != "kill_switch_halt"}
                cleared = True
        return cleared


# ---------------------------------------------------------------------------
# Postgres store (strict tenant RLS, ptt_meta_k0_active() for K0 reads, never BYPASSRLS)
# ---------------------------------------------------------------------------

K0_ACTIVE_SQL = "SELECT public.ptt_meta_k0_active()"

ACTIVE_SWITCHES_SQL = """
SELECT level, scope_id, id::text
FROM meta_kill_switches
WHERE tenant_id = %(tenant_id)s AND active AND level IN ('K1', 'K2', 'K3', 'K4', 'K5')
ORDER BY created_at, id
"""

ACTIVE_PINS_SQL = """
SELECT DISTINCT object_id
FROM meta_object_pins
WHERE tenant_id = %(tenant_id)s
  AND object_id = ANY(%(object_ids)s)
  AND (until_at IS NULL OR until_at > %(now)s)
"""

ACTIVATE_SWITCH_SQL = """
INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
VALUES (%(id)s, %(tenant_id)s, %(level)s, %(scope_id)s, TRUE, %(reason)s, %(actor)s, %(now)s)
ON CONFLICT (tenant_id, level, COALESCE(scope_id, '')) WHERE active DO NOTHING
RETURNING id::text, tenant_id::text, level, scope_id, active, reason, actor, activated_at, deactivated_at, created_at
"""

FIND_ACTIVE_SWITCH_SQL = """
SELECT id::text, tenant_id::text, level, scope_id, active, reason, actor, activated_at, deactivated_at, created_at
FROM meta_kill_switches
WHERE tenant_id = %(tenant_id)s
  AND level = %(level)s
  AND COALESCE(scope_id, '') = COALESCE(%(scope_id)s, '')
  AND active
LIMIT 1
"""

DEACTIVATE_SWITCH_SQL = """
UPDATE meta_kill_switches
SET active = FALSE, deactivated_at = %(now)s
WHERE tenant_id = %(tenant_id)s
  AND level = %(level)s
  AND COALESCE(scope_id, '') = COALESCE(%(scope_id)s, '')
  AND active
RETURNING id::text, tenant_id::text, level, scope_id, active, reason, actor, activated_at, deactivated_at, created_at
"""

ENSURE_PIN_CHECK_SQL = """
SELECT 1 FROM meta_object_pins
WHERE tenant_id = %(tenant_id)s AND client_id = %(client_id)s AND object_id = %(object_id)s
  AND (until_at IS NULL OR until_at > %(now)s)
LIMIT 1
"""

INSERT_PIN_SQL = """
INSERT INTO meta_object_pins (id, tenant_id, client_id, object_id, actor_id, until_at, created_at)
VALUES (%(id)s, %(tenant_id)s, %(client_id)s, %(object_id)s, %(actor_id)s, NULL, %(now)s)
"""

EXPIRE_PINS_SQL = """
UPDATE meta_object_pins
SET until_at = %(now)s
WHERE tenant_id = %(tenant_id)s
  AND object_id = %(object_id)s
  AND (%(client_id)s::uuid IS NULL OR client_id = %(client_id)s::uuid)
  AND (until_at IS NULL OR until_at > %(now)s)
"""

LIST_CRS_IN_STATES_SQL = """
SELECT c.id::text, c.tenant_id::text, c.client_id::text, c.status, c.source, c.action,
       c.external_account_id, c.object_level, c.external_object_id, c.external_campaign_id,
       c.currency, c.diff, c.meta_response,
       COALESCE(pr.playbook_code, mr.playbook_code, c.diff->>'playbook_code') AS playbook_code,
       ARRAY(
           SELECT i.object_id FROM change_request_items i
           WHERE i.tenant_id = c.tenant_id AND i.cr_id = c.id
           ORDER BY i.object_id
       ) AS item_object_ids
FROM campaign_write_requests c
LEFT JOIN meta_playbook_runs pr ON pr.tenant_id = c.tenant_id AND pr.id = c.playbook_run_id
LEFT JOIN meta_recommendations mr ON mr.tenant_id = c.tenant_id AND mr.id = c.recommendation_id
WHERE c.tenant_id = %(tenant_id)s
  AND c.status = ANY(%(states)s)
ORDER BY c.created_at, c.id
"""

FLAG_EXECUTING_CR_SQL = """
UPDATE campaign_write_requests
SET meta_response = COALESCE(meta_response, '{}'::jsonb) || jsonb_build_object('kill_switch_halt', %(halt)s::jsonb),
    updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s AND status = 'EXECUTING'
RETURNING id::text
"""

CR_HALT_MARKER_SQL = """
SELECT meta_response->'kill_switch_halt'
FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
"""

CLEAR_CR_HALT_SQL = """
UPDATE campaign_write_requests
SET meta_response = meta_response - 'kill_switch_halt',
    updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s AND meta_response ? 'kill_switch_halt'
RETURNING id::text
"""

K0_FUNCTION_OWNER_SQL = """
SELECT r.rolname, r.rolsuper, r.rolbypassrls
FROM pg_proc p
JOIN pg_roles r ON r.oid = p.proowner
WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'ptt_meta_k0_active'
"""


def verify_k0_function_owner(conn: Any) -> K0FunctionOwnerCheck:
    """Report whether public.ptt_meta_k0_active() can see K0 rows of every tenant.

    meta_kill_switches uses FORCE ROW LEVEL SECURITY, which also binds a table owner that is not a
    superuser, so the SECURITY DEFINER function only works when its owner has rolsuper or
    rolbypassrls. Read-only: never changes ownership or grants."""
    with conn.cursor() as cur:
        cur.execute(K0_FUNCTION_OWNER_SQL)
        rows = cur.fetchall()
    if not rows:
        return K0FunctionOwnerCheck(False, None, False, False, "function_missing")
    if len(rows) > 1:
        return K0FunctionOwnerCheck(False, None, False, False, "function_overloaded")
    owner, rolsuper, rolbypassrls = rows[0]
    ok = bool(rolsuper) or bool(rolbypassrls)
    return K0FunctionOwnerCheck(
        ok=ok,
        owner=str(owner),
        rolsuper=bool(rolsuper),
        rolbypassrls=bool(rolbypassrls),
        reason=None if ok else "owner_bound_by_force_rls",
    )

LATEST_ON_HOLD_STEP_SQL = """
SELECT created_at, id::text
FROM meta_workflow_steps
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s AND to_state = 'ON_HOLD'
ORDER BY created_at DESC, id DESC
LIMIT 1
"""


def _switch_from_tuple(row: Sequence[Any]) -> KillSwitchRow:
    return KillSwitchRow(
        id=str(row[0]),
        tenant_id=str(row[1]),
        level=str(row[2]),
        scope_id=row[3],
        active=bool(row[4]),
        reason=row[5],
        actor=row[6],
        activated_at=row[7],
        deactivated_at=row[8],
        created_at=row[9],
    )


class PostgresKillSwitchStore:
    """Postgres-backed KillSwitchStore under strict tenant RLS.

    `connect` is the application role connection (NOSUPERUSER, NOBYPASSRLS).
    `k0_connect` (optional, defaults to `connect`) is used only to INSERT/UPDATE the K0 row on the
    platform tenant so the DB trigger `ptt_meta_kill_switches_guard_k0` can distinguish platform
    administration from regular tenant sessions; iterating tenants to hold/resume CRs still uses
    `connect` one tenant transaction at a time.
    """

    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        k0_connect: Callable[[], Any] | None = None,
        clock: Clock = utc_now,
    ) -> None:
        self._connect = connect
        self._k0_connect = k0_connect or connect
        self._clock = clock

    def now(self) -> datetime:
        return as_utc("clock", self._clock())

    def read_state(
        self,
        tenant_id: str,
        *,
        object_ids: Sequence[str],
        check_pins: bool,
    ) -> _TenantKillState:
        moment = self.now()
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(K0_ACTIVE_SQL)
            k0_row = cur.fetchone()
            if k0_row and bool(k0_row[0]):
                return _TenantKillState(k0_active=True, active_switches=(), pinned_object_ids=frozenset())
            cur.execute(ACTIVE_SWITCHES_SQL, {"tenant_id": tenant_id})
            switches = tuple((str(r[0]), r[1], str(r[2])) for r in cur.fetchall())
            pinned: frozenset[str] = frozenset()
            if check_pins and object_ids:
                cur.execute(
                    ACTIVE_PINS_SQL,
                    {"tenant_id": tenant_id, "object_ids": list(object_ids), "now": moment},
                )
                pinned = frozenset(str(r[0]) for r in cur.fetchall())
        return _TenantKillState(k0_active=False, active_switches=switches, pinned_object_ids=pinned)

    def activate_row(
        self,
        tenant_id: str,
        *,
        level: str,
        scope_id: str | None,
        actor: str,
        reason: str,
        client_id: str | None = None,
    ) -> tuple[KillSwitchRow, bool]:
        conn_fn = self._k0_connect if level == LEVEL_K0 else self._connect
        moment = self.now()
        params = {
            "id": str(uuid.uuid4()),
            "tenant_id": tenant_id,
            "level": level,
            "scope_id": scope_id,
            "reason": reason,
            "actor": actor,
            "now": moment,
        }
        with tenant_transaction(conn_fn, tenant_id) as cur:
            cur.execute(ACTIVATE_SWITCH_SQL, params)
            inserted = cur.fetchone()
            if inserted is None:
                cur.execute(FIND_ACTIVE_SWITCH_SQL, params)
                existing = cur.fetchone()
                if existing is None:
                    raise KillSwitchError("activate_conflict", "active switch disappeared after conflict")
                return _switch_from_tuple(existing), True
            if level == LEVEL_K5 and client_id and scope_id:
                cur.execute(
                    ENSURE_PIN_CHECK_SQL,
                    {"tenant_id": tenant_id, "client_id": client_id, "object_id": scope_id, "now": moment},
                )
                if cur.fetchone() is None:
                    cur.execute(
                        INSERT_PIN_SQL,
                        {
                            "id": str(uuid.uuid4()),
                            "tenant_id": tenant_id,
                            "client_id": client_id,
                            "object_id": scope_id,
                            "actor_id": actor,
                            "now": moment,
                        },
                    )
            return _switch_from_tuple(inserted), False

    def deactivate_row(
        self,
        tenant_id: str,
        *,
        level: str,
        scope_id: str | None,
        client_id: str | None = None,
    ) -> tuple[KillSwitchRow | None, bool]:
        conn_fn = self._k0_connect if level == LEVEL_K0 else self._connect
        moment = self.now()
        with tenant_transaction(conn_fn, tenant_id) as cur:
            cur.execute(
                DEACTIVATE_SWITCH_SQL,
                {"tenant_id": tenant_id, "level": level, "scope_id": scope_id, "now": moment},
            )
            updated = cur.fetchone()
            if updated is None:
                return None, False
            if level == LEVEL_K5 and scope_id:
                cur.execute(
                    EXPIRE_PINS_SQL,
                    {"tenant_id": tenant_id, "object_id": scope_id, "client_id": client_id, "now": moment},
                )
            return _switch_from_tuple(updated), True

    def active_tenants(self, cr_repo: ChangeRequestRepository | None = None) -> list[str]:
        del cr_repo
        return list_active_tenants(self._connect)

    def list_crs_in_states(
        self,
        cr_repo: ChangeRequestRepository,
        tenant_id: str,
        states: Sequence[str],
    ) -> list[CandidateCR]:
        del cr_repo
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(LIST_CRS_IN_STATES_SQL, {"tenant_id": tenant_id, "states": list(states)})
            rows = cur.fetchall()
        out: list[CandidateCR] = []
        for r in rows:
            meta_resp = r[12]
            halted = (
                meta_resp.get("kill_switch_halt")
                if isinstance(meta_resp, Mapping) and isinstance(meta_resp.get("kill_switch_halt"), Mapping)
                else None
            )
            out.append(
                CandidateCR(
                    id=str(r[0]),
                    tenant_id=str(r[1]),
                    client_id=str(r[2]),
                    status=str(r[3]),
                    source=r[4],
                    action=r[5],
                    ad_account_id=r[6],
                    object_level=r[7],
                    external_object_id=r[8],
                    external_campaign_id=r[9],
                    currency=r[10],
                    diff=r[11],
                    halted=halted,
                    playbook_code=r[13],
                    object_ids=tuple(str(x) for x in (r[14] or ())),
                )
            )
        return out

    def flag_executing_cr(
        self,
        cr_repo: ChangeRequestRepository,
        *,
        tenant_id: str,
        cr_id: str,
        halt_info: Mapping[str, Any],
    ) -> bool:
        del cr_repo
        payload = json.dumps(dict(halt_info), sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(FLAG_EXECUTING_CR_SQL, {"tenant_id": tenant_id, "cr_id": cr_id, "halt": payload})
            return cur.fetchone() is not None

    def latest_on_hold_entry(
        self,
        cr_repo: ChangeRequestRepository,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> tuple[datetime, str] | None:
        del cr_repo
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(
                LATEST_ON_HOLD_STEP_SQL,
                {"tenant_id": tenant_id, "workflow_id": workflow_id_for(cr_id)},
            )
            row = cur.fetchone()
        if row is None:
            return None
        return row[0], str(row[1])

    def is_cr_halted(
        self,
        cr_repo: ChangeRequestRepository | None,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> Mapping[str, Any] | None:
        del cr_repo
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(CR_HALT_MARKER_SQL, {"tenant_id": tenant_id, "cr_id": cr_id})
            row = cur.fetchone()
        if not row or not isinstance(row[0], Mapping):
            return None
        return row[0]

    def clear_cr_halt(
        self,
        cr_repo: ChangeRequestRepository | None,
        *,
        tenant_id: str,
        cr_id: str,
    ) -> bool:
        del cr_repo
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(CLEAR_CR_HALT_SQL, {"tenant_id": tenant_id, "cr_id": cr_id})
            return cur.fetchone() is not None
