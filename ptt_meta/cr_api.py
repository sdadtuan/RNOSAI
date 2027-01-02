"""GĐ3 D13 internal API: the D2-D10 functions behind one signed entry point. Only Nest calls it.

- Identity (tenant, actor, kind, client, client scope, request id) comes from headers signed with
  PTT_META_GD3_API_SIGNING_KEY (cr_api_signature.py). Nothing else from the request is trusted.
- Order per request: route -> GĐ3 flags (off: 404 *_disabled, no database) -> kind -> body / query validation
  (unknown fields such as actor, tenant_id, role, autonomy_level or grant: 400) -> tenant roles read from
  tenant_role_assignments -> client scope -> the D2-D10 function. Signing rules stay in those functions (role_code,
  creator never signs, two people for L1 -> L2).
- Every event recorded during the request carries the request id (audit_stub.audit_request); the audit chain is the
  B4 one (audit_log.PgAuditSink when PTT_META_AGENT_AUDIT_LOG_ENABLED is on).
- Notifications go to notification_outbox after the business transaction (gd3_notify); a failure there is logged
  and never changes the answer.
- The API never runs the executor, never writes to Meta and never returns a token, a blob or credential_ref.

Start-up runs no DDL. Port PTT_META_GD3_API_PORT (default 5056, proposal), loopback unless PTT_META_GD3_API_HOST
names a private address.
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Mapping, Sequence

from ptt_meta.audit_stub import audit_request
from ptt_meta.change_requests import ChangeRequestError
from ptt_meta.cr_api_signature import TENANT_WIDE_SCOPE
from ptt_meta.cr_api_views import DEFAULT_LIMIT, MAX_LIMIT, PORTAL_COLUMNS, PORTAL_STATES, jsonable
from ptt_meta.gd3_notify import MemoryOutbox, Notice, emit, notice_for_cr

FLAGS = {
    "cr_core": "PTT_META_AGENT_CR_CORE_ENABLED",
    "approval": "PTT_META_AGENT_CR_APPROVAL_ENABLED",
    "executor": "PTT_META_AGENT_EXECUTOR_ENABLED",
    "rollback": "PTT_META_AGENT_ROLLBACK_ENABLED",
    "kill": "PTT_META_AGENT_KILL_SWITCH_ENABLED",
    "breakers": "PTT_META_AGENT_BREAKERS_ENABLED",
    "policy": "PTT_META_AGENT_POLICY_LIVE_ENABLED",
    "l2": "PTT_META_AGENT_L2_AUTO_ENABLED",
    "l3": "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED",
    "token": "PTT_META_AGENT_TOKEN_ROTATION_ENABLED",
    "portal": "PTT_META_AGENT_PORTAL_SUMMARY_ENABLED",
    "draft": "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED",
    "experiments": "PTT_META_AGENT_EXPERIMENTS_ENABLED",
    "audiences": "PTT_META_AGENT_AUDIENCES_ENABLED",
    "bandit": "PTT_META_AGENT_BANDIT_ENABLED",
}
DISABLED = {
    "cr_core": "gd3_cr_disabled",
    "approval": "gd3_approval_disabled",
    "executor": "gd3_executor_disabled",
    "rollback": "gd3_rollback_disabled",
    "kill": "gd3_kill_switch_disabled",
    "breakers": "gd3_breakers_disabled",
    "policy": "gd3_policy_disabled",
    "l2": "gd3_l2_disabled",
    "l3": "gd3_l3_disabled",
    "token": "gd3_token_disabled",
    "portal": "portal_summary_disabled",
    "draft": "gd3_draft_campaigns_disabled",
    "experiments": "gd3_experiments_disabled",
    "audiences": "gd3_audiences_disabled",
    "bandit": "gd3_bandit_disabled",
}
# Who may call a route (tenant_role_assignments.role_code). Proposal; the D6/D10 functions keep the final say.
VIEW = frozenset({"admin_tenant", "approver", "media_buyer", "account_manager"})
DECIDE = frozenset({"admin_tenant", "approver", "media_buyer"})
PROMOTE = frozenset({"admin_tenant", "approver"})
ADMIN = frozenset({"admin_tenant"})
# D12 A1: the account manager has no CAP (cr_api_facts.caps_for_roles), so a draft it asks for could only end
# REJECTED_BY_POLICY; it is refused at the route instead. creative.upload only checks a file and keeps it.
DRAFT_CREATE = DECIDE
CREATIVE_UPLOAD = frozenset({"admin_tenant", "approver", "media_buyer", "account_manager"})  # D11 proposal
KILL_ACTIVATE = {"K1": PROMOTE, "K2": DECIDE, "K3": DECIDE, "K4": DECIDE, "K5": DECIDE}
KILL_DEACTIVATE = {"K1": ADMIN, "K2": PROMOTE, "K3": PROMOTE, "K4": PROMOTE, "K5": PROMOTE}

UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
AD_ACCOUNT_RE = re.compile(r"^[A-Za-z0-9_]{1,64}$")
PLAYBOOK_RE = re.compile(r"^PB-\d{2}$")
CODE_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
STATUS_RE = re.compile(r"^[A-Z_]{2,32}$")
BREAKER_RE = re.compile(r"^CB-\d{2}$")
SCOPE_ID_RE = re.compile(r"^[A-Za-z0-9_.:\-]{1,128}$")
ACTION_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}(\.[a-z0-9_]{1,64}){0,4}$")
TEXT_MAX = 1000
CANCELLABLE_BY_EXECUTOR = ("SCHEDULED", "QUEUED", "ON_HOLD")

FORBIDDEN_CODES = {"forbidden", "admin_required", "approver_required", "admin_or_approver_required", "role_not_allowed", "self_approval_forbidden",
                   "duplicate_approval", "cancel_forbidden", "rollback_forbidden", "same_person", "second_person_required",
                   "k0_requires_platform_tenant", "not_signer"}
CONFLICT_CODES = {"status_conflict", "pending_missing", "gate_failed", "approval_sla_expired", "nothing_to_roll_back",
                  "already_active", "not_active", "l3_playbook_not_allowed", "lock_conflict"}


class ApiError(Exception):
    def __init__(self, status: int, code: str, **extra: Any) -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.extra = extra


@dataclass(frozen=True)
class Identity:
    tenant: str
    actor: str
    kind: str
    request_id: str
    client: str = ""
    client_scope: Any = TENANT_WIDE_SCOPE

    @classmethod
    def from_signed(cls, signed: Mapping[str, Any]) -> "Identity":
        return cls(tenant=str(signed["tenant"]), actor=str(signed["actor"]), kind=str(signed["kind"]),
                   request_id=str(signed["request_id"]), client=str(signed.get("client") or ""),
                   client_scope=signed.get("client_scope", frozenset()))


@dataclass
class Deps:
    """What the handlers use. Production builds Postgres ones (build_deps); tests pass memory ones."""
    repo: Any
    environ: Mapping[str, str]
    kill_store: Any = None
    breaker_store: Any = None
    connect: Callable[[], Any] | None = None
    write_gate: Any = None  # D4 WriteQuotaGate for the policy quota check; None holds the CR (fail closed)
    # D8 reader for rollback; None answers 503. A reader with for_tenant (S2-1 DbStubReader) is bound per request.
    reader: Any = None
    facts: Callable[[Mapping[str, Any]], Mapping[str, Any] | None] | None = None  # server-side fresh facts
    # D11 A1: facts built from the signed identity and the tenant's database (cr_api_facts); `facts` wins when set.
    server_facts: Callable[["Call", Mapping[str, Any]], Mapping[str, Any] | None] | None = None
    clock: Callable[[], datetime] | None = None
    draft_data: Any = None  # D11: MemoryDraftData in tests; PgDraftData(connect) otherwise
    audience_source: Any = None  # D12: MemoryListSource in tests; FileListSource(environ) otherwise
    bandit_inputs: Any = None  # D12: (unit, adsets, now) -> inputs in tests; meta_entities / daily_performance otherwise
    outbox: MemoryOutbox | None = None
    notices: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class Call:
    deps: Deps
    who: Identity
    roles: frozenset[str]
    params: dict[str, str]
    query: Mapping[str, str]
    body: dict[str, Any]

    @property
    def now(self) -> datetime:
        from ptt_meta.cr_approvals import server_now

        return server_now(self.deps.clock() if self.deps.clock else None)

    @property
    def tenant_wide(self) -> bool:
        return self.who.client_scope == TENANT_WIDE_SCOPE

    def scope_ids(self) -> list[str] | None:
        if self.who.kind == "client":
            return [self.who.client]
        return None if self.tenant_wide else sorted(self.who.client_scope)

    def require_client(self, client_id: str) -> str:
        if not UUID_RE.fullmatch(client_id or ""):
            raise ApiError(400, "client_id_invalid")
        client = client_id.lower()
        if self.who.kind == "client":
            if client != self.who.client.lower():
                raise ApiError(404, "not_found")
        elif not self.tenant_wide and client not in {c.lower() for c in self.who.client_scope}:
            raise ApiError(403, "client_scope_denied")
        return client


@dataclass(frozen=True)
class Route:
    method: str
    pattern: re.Pattern[str]
    name: str
    flags: tuple[str, ...]
    roles: frozenset[str]
    handler: Callable[[Call], dict[str, Any]]
    body: frozenset[str] = frozenset()
    query: frozenset[str] = frozenset()
    kind: str = "staff"


# --- validation helpers ---------------------------------------------------------------------------------------------


def _text(c: Call, key: str, *, required: bool = False, code: str | None = None) -> str | None:
    raw = c.body.get(key)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if required:
            raise ApiError(400, code or f"{key}_required")
        return None
    if not isinstance(raw, str) or len(raw) > TEXT_MAX:
        raise ApiError(400, f"{key}_invalid")
    return raw.strip()


def _match_re(value: Any, pattern: re.Pattern[str], code: str, *, required: bool = True) -> str | None:
    if value is None or value == "":
        if required:
            raise ApiError(400, code)
        return None
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ApiError(400, code)
    return value


def _limit(c: Call) -> int:
    raw = c.query.get("limit")
    if raw is None or raw == "":
        return DEFAULT_LIMIT
    if not raw.isdigit() or not 1 <= int(raw) <= MAX_LIMIT:
        raise ApiError(400, "limit_invalid")
    return int(raw)


def _evidence(detail: Any) -> dict[str, Any]:
    """A fact needs evidence: a non-empty object with at least one non-empty value (decision 7 after D10)."""
    if not isinstance(detail, dict) or not detail:
        raise ApiError(400, "evidence_required")
    if not any(v not in (None, "", [], {}) and not (isinstance(v, str) and not v.strip()) for v in detail.values()):
        raise ApiError(400, "evidence_required")
    if len(json.dumps(detail, default=str)) > 4000:
        raise ApiError(400, "evidence_too_large")
    return detail


def _result(out: Mapping[str, Any]) -> dict[str, Any]:
    """Autonomy functions answer {'ok': False, 'error': code} instead of raising."""
    if out.get("ok") is False:
        code = str(out.get("error") or "error")
        if code == "gd2_level_closed":
            raise ApiError(404, "gd3_l2_disabled")
        status = 403 if code in FORBIDDEN_CODES or code.endswith("_forbidden") else 409
        raise ApiError(status, code, **{k: jsonable(v) for k, v in out.items() if k not in ("ok", "error")})
    return {k: jsonable(v) for k, v in out.items() if k != "ok"}


def _notify(c: Call, notice: Notice | None) -> None:
    if notice is None:
        return
    out = emit(notice, connect=c.deps.connect, memory=c.deps.outbox, environ=c.deps.environ)
    c.deps.notices.append({"event": notice.event, **out})


# --- change requests ------------------------------------------------------------------------------------------------


def _load_cr(c: Call, unit: Any) -> dict[str, Any]:
    from ptt_meta.cr_api_views import cr_row

    cr_id = c.params["cr_id"]
    if not UUID_RE.fullmatch(cr_id):
        raise ApiError(400, "cr_id_invalid")
    row = cr_row(unit, cr_id.lower())
    if row is None:
        raise ApiError(404, "not_found")
    client = str(row.get("client_id") or "").lower()
    if c.who.kind == "client" and client != c.who.client.lower():
        raise ApiError(404, "not_found")
    if c.who.kind == "staff" and not c.tenant_wide and client not in {x.lower() for x in c.who.client_scope}:
        raise ApiError(403, "client_scope_denied")
    return row


def _cr(c: Call) -> dict[str, Any]:
    with c.deps.repo.unit(c.who.tenant) as unit:
        return _load_cr(c, unit)


def _facts(c: Call, row: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """Never reads c.body or c.query: identity comes from the signed headers, the rest from the database."""
    if c.deps.facts:
        return c.deps.facts(row)
    if c.deps.server_facts:
        return c.deps.server_facts(c, row)
    return None


def _stores(c: Call) -> dict[str, Any]:
    """Kill switch and breaker stores for the policy check; without them the check holds the CR (fail closed)."""
    found = {"kill_switch_store": c.deps.kill_store, "breaker_store": c.deps.breaker_store,
             "write_gate": c.deps.write_gate}
    return {k: v for k, v in found.items() if v is not None}


def cr_list(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_api_views import list_crs

    filters: dict[str, Any] = {}
    if c.query.get("status"):
        filters["status"] = _match_re(c.query["status"], STATUS_RE, "status_invalid")
    if c.query.get("risk_level"):
        filters["risk_level"] = _match_re(c.query["risk_level"], re.compile(r"^R[0-4]$"), "risk_level_invalid")
    if c.query.get("source"):
        filters["source"] = _match_re(c.query["source"], CODE_RE, "source_invalid")
    if c.query.get("ad_account_id"):
        filters["external_account_id"] = _match_re(c.query["ad_account_id"], AD_ACCOUNT_RE, "ad_account_id_invalid")
    if c.query.get("client_id"):
        filters["client_id"] = c.require_client(c.query["client_id"])
    try:
        with c.deps.repo.unit(c.who.tenant) as unit:
            return list_crs(unit, filters=filters, client_ids=c.scope_ids(), cursor=c.query.get("cursor"),
                            limit=_limit(c))
    except ValueError as exc:
        if str(exc) == "cursor_invalid":
            raise ApiError(400, "cursor_invalid") from exc
        raise


def cr_get(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_api_views import cr_detail

    with c.deps.repo.unit(c.who.tenant) as unit:
        row = _load_cr(c, unit)
        return {"change_request": cr_detail(unit, row, now=c.now)}


def _approval_answer(c: Call, result: Any) -> dict[str, Any]:
    cr = result.change_request
    status = result.states[-1] if result.states else cr.status
    _notify(c, notice_for_cr(c.who.tenant, cr.id, status))
    approvers = dict(result.approvers or {})
    if approvers.get("notify_admin_tenant"):
        refs = tuple(f"user:{r}" for r in approvers.get("admin_user_refs") or ()) or ("ops",)
        _notify(c, Notice(c.who.tenant, "signers_missing", cr.id, status, recipients=refs))
    return {"cr_id": cr.id, "status": status, "states": list(result.states), "risk_level": result.risk_level,
            "missing_steps": [list(s) for s in result.missing_steps], "decision_code": result.decision_code,
            "on_hold": result.on_hold, "replayed": result.replayed, "approvers": jsonable(approvers) or None}


def cr_approve(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_approvals import approve_change_request

    row = _cr(c)
    result = approve_change_request(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]), actor_id=c.who.actor,
                                    action={}, comment=_text(c, "comment"), context=_facts(c, row),
                                    environ=c.deps.environ, now=c.now, stores=_stores(c))
    return _approval_answer(c, result)


def cr_edit_approve(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_approvals import EDIT_FIELDS, edit_and_approve_change_request

    edits = c.body.get("edits")
    if not isinstance(edits, dict) or not edits:
        raise ApiError(400, "edits_required")
    unknown = sorted(set(edits) - EDIT_FIELDS)
    if unknown:
        raise ApiError(400, "unknown_fields", fields=unknown)
    row = _cr(c)
    result = edit_and_approve_change_request(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]),
                                             actor_id=c.who.actor, edits=edits, action={}, comment=_text(c, "comment"),
                                             context=_facts(c, row), environ=c.deps.environ, now=c.now,
                                             stores=_stores(c))
    return _approval_answer(c, result)


def cr_reject(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_approvals import reject_change_request

    reason = _text(c, "reason", required=True, code="reason_required")
    row = _cr(c)
    result = reject_change_request(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]), actor_id=c.who.actor,
                                   reason=reason or "", environ=c.deps.environ, now=c.now)
    return _approval_answer(c, result)


def cr_cancel(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_approvals import cancel_change_request
    from ptt_meta.executor import cancel_scheduled_change_request

    reason = _text(c, "reason")
    row = _cr(c)
    status = row.get("status")
    if status == "PENDING_APPROVAL":
        result = cancel_change_request(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]), actor_id=c.who.actor,
                                       reason=reason, environ=c.deps.environ)
        return {"cr_id": result.change_request.id, "status": result.states[-1] if result.states else "CANCELLED"}
    if status in CANCELLABLE_BY_EXECUTOR:
        if not _on(FLAGS["executor"], c.deps.environ):
            raise ApiError(404, DISABLED["executor"])
        out = cancel_scheduled_change_request(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]),
                                              actor_id=c.who.actor, reason=reason, environ=c.deps.environ)
        return {"cr_id": out.cr_id, "status": out.status, "outcome": out.outcome}
    raise ApiError(409, "status_conflict", cr_status=status)


def _rollback(c: Call, row: Mapping[str, Any], reason: str | None) -> dict[str, Any]:
    from ptt_meta.cr_rollback import request_rollback

    if c.deps.reader is None:
        raise ApiError(503, "reader_unavailable")
    bind = getattr(c.deps.reader, "for_tenant", None)
    reader = bind(c.who.tenant) if callable(bind) else c.deps.reader
    out = request_rollback(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]), actor_id=c.who.actor,
                           reason=reason, trigger="manual", reader=reader, fresh_facts=_facts(c, row),
                           stores=_stores(c), environ=c.deps.environ, now=c.now)
    return {"cr_id": out.parent_cr_id, "rollback_cr_id": out.rollback_cr_id, "rollback_status": out.status,
            "outcome": out.outcome, "reason": out.reason,
            "rollback_waits_for_person": out.status == "PENDING_APPROVAL"}


def cr_rollback(c: Call) -> dict[str, Any]:
    return _rollback(c, _cr(c), _text(c, "reason"))


def cr_undo(c: Call) -> dict[str, Any]:
    row = _cr(c)
    until = row.get("undo_until")
    if isinstance(until, str):
        until = datetime.fromisoformat(until)
    if until is None:
        raise ApiError(409, "undo_not_available")
    if until <= c.now:
        raise ApiError(409, "undo_window_closed", undo_until=jsonable(until))
    return _rollback(c, row, _text(c, "reason") or "undo")


def cr_policy_check(c: Call) -> dict[str, Any]:
    """S2-1: the create-stage policy check of the DRAFT that Nest drafts when a recommendation is accepted. A CR that
    is no longer DRAFT answers its current status as a replay, so Nest may call again safely."""
    from ptt_meta.cr_server_inputs import run_policy_check_server

    row = _cr(c)
    if row.get("status") == "DRAFT":
        try:
            result = run_policy_check_server(c.deps.repo, tenant_id=c.who.tenant, cr_id=str(row["id"]),
                                             fresh_facts=_facts(c, row), stores=_stores(c), actor_id=c.who.actor,
                                             environ=c.deps.environ, now=c.now)
        except ChangeRequestError as exc:
            if getattr(exc, "code", None) != "status_conflict":
                raise
            row = _cr(c)
        else:
            status = result.states[-1] if result.states else result.change_request.status
            return {"cr_id": result.change_request.id, "status": status, "decision_code": result.decision_code,
                    "replayed": result.replayed}
    return {"cr_id": str(row["id"]), "status": row.get("status"), "decision_code": None, "replayed": True}


# --- policy and autonomy --------------------------------------------------------------------------------------------


def _account(c: Call) -> str:
    return _match_re(c.params.get("ad_account_id"), AD_ACCOUNT_RE, "ad_account_id_invalid") or ""


def _client_from(c: Call, source: Mapping[str, Any]) -> str:
    value = source.get("client_id")
    if not isinstance(value, str) or not value:
        raise ApiError(400, "client_id_invalid")
    return c.require_client(value)


def policy_effective(c: Call) -> dict[str, Any]:
    from ptt_meta.policy_params import resolve_policy_params

    client = _client_from(c, c.query) if c.query.get("client_id") else None
    account = _match_re(c.query.get("ad_account_id"), AD_ACCOUNT_RE, "ad_account_id_invalid", required=False)
    playbook = _match_re(c.query.get("playbook_code"), PLAYBOOK_RE, "playbook_code_invalid", required=False)
    if client is None and not c.tenant_wide:
        raise ApiError(400, "client_id_invalid")
    with c.deps.repo.unit(c.who.tenant) as unit:
        docs = list(unit.active_policies())
    resolved = resolve_policy_params(tenant_id=c.who.tenant, client_id=client, ad_account_id=account,
                                     playbook_code=playbook, documents=docs, environ=c.deps.environ)
    return {"values": jsonable(dict(resolved.values)), "sources": jsonable(dict(resolved.sources)),
            "policy_version": resolved.policy_version, "cap_violations": jsonable(resolved.cap_violations),
            "editable": False}


def l2_gate(c: Call) -> dict[str, Any]:
    from ptt_meta.l2_gate import evaluate_l2_gate

    client = _client_from(c, c.query)
    action = _match_re(c.query.get("action_type"), CODE_RE, "action_type_invalid")
    result = evaluate_l2_gate(c.deps.repo, c.who.tenant, client, _account(c), action or "", now=c.now,
                              environ=c.deps.environ)
    return {"passed": result.passed, "conditions": [x.as_dict() for x in result.conditions]}


def l3_gate(c: Call) -> dict[str, Any]:
    from ptt_meta.l3_gate import evaluate_l3_gate

    client = _client_from(c, c.query)
    playbook = _match_re(c.query.get("playbook_code"), PLAYBOOK_RE, "playbook_code_invalid")
    result = evaluate_l3_gate(c.deps.repo, c.who.tenant, client, _account(c), playbook or "", now=c.now,
                              breaker_store=c.deps.breaker_store, environ=c.deps.environ)
    return {"passed": result.passed, "conditions": jsonable([x.as_dict() for x in result.conditions])}


def ledger(c: Call) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import ledger_records

    client = _client_from(c, c.query)
    with c.deps.repo.unit(c.who.tenant) as unit:
        records = ledger_records(unit, client, _account(c))
    return {"records": jsonable(records)}


def promotion_request(c: Call) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import request_promotion

    client = _client_from(c, c.body)
    action = _match_re(c.body.get("action_type"), CODE_RE, "action_type_invalid")
    return _result(request_promotion(c.deps.repo, tenant_id=c.who.tenant, client_id=client, ad_account_id=_account(c),
                                     action_type=action or "", actor_id=c.who.actor, now=c.now, environ=c.deps.environ))


def promotion_confirm(c: Call) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import confirm_promotion

    client = _client_from(c, c.body)
    pending = _match_re(c.params.get("pending_id"), UUID_RE, "pending_id_invalid")
    return _result(confirm_promotion(c.deps.repo, tenant_id=c.who.tenant, client_id=client, ad_account_id=_account(c),
                                     pending_id=pending or "", actor_id=c.who.actor, now=c.now, environ=c.deps.environ))


def promote_l3(c: Call) -> dict[str, Any]:
    from ptt_meta.l3_gate import promote_playbook_l3

    client = _client_from(c, c.body)
    playbook = _match_re(c.body.get("playbook_code"), PLAYBOOK_RE, "playbook_code_invalid")
    out = promote_playbook_l3(c.deps.repo, tenant_id=c.who.tenant, client_id=client, ad_account_id=_account(c),
                              playbook_code=playbook or "", actor_id=c.who.actor, breaker_store=c.deps.breaker_store,
                              now=c.now, environ=c.deps.environ)
    if out.get("ok") is False and out.get("error") == "gd2_level_closed":
        raise ApiError(404, "gd3_l3_disabled")
    return _result(out)


def fact(c: Call) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import record_fact
    from ptt_meta.l2_gate import FACT_KILL_ROLLBACK_TEST, FACT_TEST_ACCOUNT_TRIAL

    client = _client_from(c, c.body)
    name = c.body.get("name")
    if name not in (FACT_KILL_ROLLBACK_TEST, FACT_TEST_ACCOUNT_TRIAL):
        raise ApiError(400, "fact_name_unknown")
    if not isinstance(c.body.get("passed"), bool):
        raise ApiError(400, "passed_required")
    detail = _evidence(c.body.get("detail"))
    playbook = _match_re(c.body.get("playbook_code"), PLAYBOOK_RE, "playbook_code_invalid", required=False)
    return _result(record_fact(c.deps.repo, tenant_id=c.who.tenant, client_id=client, ad_account_id=_account(c),
                               name=name, passed=c.body["passed"], actor_id=c.who.actor, detail=detail,
                               playbook_code=playbook, now=c.now, environ=c.deps.environ))


def demote_route(c: Call) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import demote

    client = _client_from(c, c.body)
    reason = _text(c, "reason", required=True, code="reason_required")
    level = c.body.get("level", "L1")
    if level not in ("L0", "L1"):
        raise ApiError(400, "level_invalid")
    action = _match_re(c.body.get("action_type"), CODE_RE, "action_type_invalid", required=False)
    playbook = _match_re(c.body.get("playbook_code"), PLAYBOOK_RE, "playbook_code_invalid", required=False)
    out = _result(demote(c.deps.repo, tenant_id=c.who.tenant, client_id=client, ad_account_id=_account(c),
                         actor_id=c.who.actor, reason=reason or "", level=level, action_type=action,
                         playbook_code=playbook, now=c.now))
    _notify(c, Notice(c.who.tenant, "autonomy_demoted", f"{_account(c)}:{out.get('record_id') or c.who.request_id}"))
    return out


def lift_freeze_route(c: Call) -> dict[str, Any]:
    from ptt_meta.playbook_l3 import lift_freeze

    client = _client_from(c, c.body)
    reason = _text(c, "reason", required=True, code="reason_required")
    return _result(lift_freeze(c.deps.repo, tenant_id=c.who.tenant, client_id=client, ad_account_id=_account(c),
                               actor_id=c.who.actor, reason=reason or "", now=c.now))


# --- kill switches and breakers -------------------------------------------------------------------------------------


def kill_list(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_api_views import k0_row_active, kill_switch_rows
    from ptt_meta.kill_switches import k0_env_engaged

    with c.deps.repo.unit(c.who.tenant) as unit:
        rows = kill_switch_rows(unit, c.deps.kill_store)
        k0 = k0_env_engaged(c.deps.environ) or k0_row_active(unit)
    scope = c.scope_ids()
    if scope is not None:
        rows = [r for r in rows if r["level"] != "K2" or str(r.get("scope_id") or "").lower() in scope]
    return {"k0": {"engaged": k0}, "switches": rows, "levels": ["K1", "K2", "K3", "K4", "K5"]}


def _kill_input(c: Call, table: Mapping[str, frozenset[str]]) -> tuple[str, str | None, str | None, str]:
    level = c.body.get("level")
    if level == "K0":
        raise ApiError(403, "k0_not_via_api")
    if level not in table:
        raise ApiError(400, "level_invalid")
    if not (c.roles & table[level]):
        raise ApiError(403, "role_forbidden")
    scope_id = _match_re(c.body.get("scope_id"), SCOPE_ID_RE, "scope_id_invalid", required=False)
    client = c.require_client(c.body["client_id"]) if c.body.get("client_id") else None
    if level == "K2" and scope_id:
        client = c.require_client(scope_id)
    if not c.tenant_wide and level != "K1" and client is None:
        raise ApiError(400, "client_id_invalid")
    reason = _text(c, "reason", required=True, code="reason_required")
    return level, scope_id, client, reason or ""


def kill_activate(c: Call) -> dict[str, Any]:
    from ptt_meta.kill_switches import activate_kill_switch

    level, scope_id, client, reason = _kill_input(c, KILL_ACTIVATE)
    out = activate_kill_switch(c.deps.kill_store, tenant_id=c.who.tenant, level=level, scope_id=scope_id,
                               actor=c.who.actor, reason=reason, cr_repo=c.deps.repo, client_id=client,
                               environ=c.deps.environ)
    return {"level": level, "scope_id": out.switch.scope_id, "already_active": out.already_active,
            "held_cr_ids": list(out.held_cr_ids), "flagged_executing_cr_ids": list(out.flagged_executing_cr_ids)}


def kill_deactivate(c: Call) -> dict[str, Any]:
    from ptt_meta.kill_switches import deactivate_kill_switch

    level, scope_id, client, reason = _kill_input(c, KILL_DEACTIVATE)
    out = deactivate_kill_switch(c.deps.kill_store, tenant_id=c.who.tenant, level=level, scope_id=scope_id,
                                 actor=c.who.actor, reason=reason, client_id=client, environ=c.deps.environ)
    return {"level": level, "result": jsonable(out)}


def breakers_list(c: Call) -> dict[str, Any]:
    from ptt_meta.circuit_breakers import BREAKER_CATALOG

    rows = c.deps.breaker_store.list_breakers(c.who.tenant, include_closed=True)
    catalog = [{"code": s.code, "name": s.name, "scopes": list(s.scopes), "admin_only": s.admin_only,
                "close_rule": s.close_rule} for s in BREAKER_CATALOG.values()]
    return {"breakers": jsonable([{"code": r.breaker_code, "scope": r.scope, "scope_id": r.scope_id, "state": r.state,
                                   "opened_at": r.opened_at, "reason": r.reason, "updated_at": r.updated_at}
                                  for r in rows]), "catalog": catalog}


def breaker_reset(c: Call) -> dict[str, Any]:
    from ptt_meta.circuit_breakers import manual_reset

    code = _match_re(c.body.get("code"), BREAKER_RE, "code_invalid")
    scope = c.body.get("scope")
    if scope is not None and scope not in ("tenant", "ad_account", "object"):
        raise ApiError(400, "scope_invalid")
    scope_id = _match_re(c.body.get("scope_id"), SCOPE_ID_RE, "scope_id_invalid", required=False)
    signals = c.body.get("signals")
    if signals is not None and (not isinstance(signals, dict) or set(signals) - {"account_status"}):
        raise ApiError(400, "signals_invalid")
    reason = _text(c, "reason", required=True, code="reason_required")
    role = "admin" if "admin_tenant" in c.roles else "approver"
    row = manual_reset(c.deps.breaker_store, tenant_id=c.who.tenant, code=code or "", actor=c.who.actor,
                       reason=reason or "", actor_role=role, scope=scope, scope_id=scope_id, signals=signals,
                       environ=c.deps.environ)
    return {"code": row.breaker_code, "state": row.state, "scope": row.scope, "scope_id": row.scope_id}


# --- audit and tokens -----------------------------------------------------------------------------------------------


def _audit_page(c: Call, action: str | Sequence[str] | None) -> dict[str, Any]:
    from ptt_meta.cr_api_views import audit_rows

    cursor = c.query.get("cursor")
    if cursor and not cursor.isdigit():
        raise ApiError(400, "cursor_invalid")
    object_ref = c.query.get("object_ref")
    if object_ref and not SCOPE_ID_RE.fullmatch(object_ref):
        raise ApiError(400, "object_ref_invalid")
    with c.deps.repo.unit(c.who.tenant) as unit:
        return audit_rows(unit, action=action, object_ref=object_ref, before_seq=int(cursor) if cursor else None,
                          limit=_limit(c))


def audit(c: Call) -> dict[str, Any]:
    action = _match_re(c.query.get("action"), ACTION_RE, "action_invalid", required=False)
    return _audit_page(c, action)


def decrypt_log(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_api_views import DECRYPT_ACTIONS

    return _audit_page(c, DECRYPT_ACTIONS)


def tokens(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_api_views import token_rows

    with c.deps.repo.unit(c.who.tenant) as unit:
        return {"accounts": token_rows(unit, c.scope_ids())}


def full_access(c: Call) -> dict[str, Any]:
    from ptt_meta.full_access_counter import full_access_progress

    if c.deps.connect is None:
        raise ApiError(503, "database_unavailable")
    conn = c.deps.connect()
    try:
        total = full_access_progress(conn, c.who.tenant, now=c.now)
        per = full_access_progress(conn, c.who.tenant, now=c.now, by_ad_account=True)
    finally:
        conn.close()
    return {"total": jsonable(total), "by_ad_account": jsonable(per)}


# --- portal ---------------------------------------------------------------------------------------------------------


def portal_changes(c: Call) -> dict[str, Any]:
    from ptt_meta.cr_api_views import list_crs

    try:
        with c.deps.repo.unit(c.who.tenant) as unit:
            return list_crs(unit, filters={}, client_ids=[c.who.client.lower()], cursor=c.query.get("cursor"),
                            limit=_limit(c), columns=PORTAL_COLUMNS, states=PORTAL_STATES)
    except ValueError as exc:
        raise ApiError(400, "cursor_invalid") from exc


# --- D11 draft campaigns (always PAUSED) -----------------------------------------------------------------------------

DRAFT_ERRORS = {"draft_status_not_paused": 400, "draft_invalid": 400, "ad_account_not_in_client": 404,
                "creative_not_found": 404, "creative_not_approved": 409, "E_PREFLIGHT_BLOCK": 409,
                "idempotency_conflict": 409, "draft_budget_over_cap": 409, "draft_budget_currency_mismatch": 409}


def _draft_data(c: Call) -> Any:
    from ptt_meta.draft_campaigns import PgDraftData, data_for

    if c.deps.draft_data is not None:
        return c.deps.draft_data
    if c.deps.connect is not None:
        return PgDraftData(c.deps.connect)
    return data_for(c.deps.repo)


def _draft_create(c: Call, *, preflight_only: bool) -> dict[str, Any]:
    from ptt_meta.draft_campaigns import DraftError, create_draft_request, refuse_status

    c.require_client(str(c.body.get("client_id") or ""))
    refused = refuse_status(c.body, tenant_id=c.who.tenant, actor=c.who.actor, request_id=c.who.request_id,
                            prefix="gd3_api.draft")
    if refused is None:
        try:
            refused = create_draft_request(
                c.deps.repo, _draft_data(c), tenant_id=c.who.tenant, actor=c.who.actor, spec=c.body,
                request_id=c.who.request_id, facts=lambda row, _items: _facts(c, row) or {}, stores=_stores(c),
                preflight_only=preflight_only, environ=c.deps.environ, now=c.now)
        except DraftError as exc:
            raise ApiError(_error_status(exc.code), exc.code) from None
    out = refused.body()
    if not refused.ok:
        code = str(out.pop("error"))
        out.pop("ok", None)
        raise ApiError(DRAFT_ERRORS.get(code, _error_status(code)), code, **jsonable(out))
    out.pop("ok", None)
    return jsonable(out)


def draft_create(c: Call) -> dict[str, Any]:
    return _draft_create(c, preflight_only=False)


def draft_preflight(c: Call) -> dict[str, Any]:
    return _draft_create(c, preflight_only=True)


def draft_get(c: Call) -> dict[str, Any]:
    from ptt_meta.draft_campaigns import get_draft

    cr_id = c.params["cr_id"]
    if not UUID_RE.fullmatch(cr_id):
        raise ApiError(400, "cr_id_invalid")
    found = get_draft(c.deps.repo, tenant_id=c.who.tenant, cr_id=cr_id.lower())
    if found is None:
        raise ApiError(404, "not_found")
    client = str(found.get("client_id") or "").lower()
    if not c.tenant_wide and client not in {x.lower() for x in c.who.client_scope}:
        raise ApiError(403, "client_scope_denied")
    return {"draft": jsonable(found), "cr_id": found["id"], "status": found["status"]}


def creative_upload(c: Call) -> dict[str, Any]:
    """Checks the approved creative and its file (tenant, root, magic bytes, size, sha256). The upload to Meta runs
    only in the executor through the draft gateway; this API never writes to Meta."""
    from ptt_meta.draft_campaigns import DraftError, validate_creative_upload

    client = c.require_client(str(c.body.get("client_id") or ""))
    try:
        out = validate_creative_upload(c.deps.repo, _draft_data(c), tenant_id=c.who.tenant, client_id=client,
                                       creative_submission_id=str(c.body.get("creative_submission_id") or ""),
                                       environ=c.deps.environ)
    except DraftError as exc:
        raise ApiError(DRAFT_ERRORS.get(exc.code, 400 if exc.code.startswith("creative_") else 409), exc.code) from None
    return {**out, "status": "checked"}


# --- D12 experiments / audiences / creative bandit (proposals and CRs only; no transport here) -----------------------

D12_ERRORS = {"experiment_invalid": 400, "experiment_data_invalid": 400, "experiment_params_unset": 409,
              "experiment_underpowered": 409, "experiment_status_conflict": 409, "experiment_objects_conflict": 409,
              "reason_required": 400, "audience_invalid": 400, "audience_list_invalid": 400,
              "audience_consent_missing": 409, "audience_lookalike_sac_restricted": 409,
              "audience_source_not_found": 404, "audience_source_missing": 404, "audience_list_too_large": 400,
              "audience_list_format_invalid": 400, "audience_path_invalid": 400, "audience_path_outside_root": 400,
              "audience_list_root_missing": 503, "ad_account_not_in_client": 404, "idempotency_conflict": 409,
              "reference_required": 400, "bandit_invalid": 400, "bandit_seed_required": 400,
              "bandit_algorithm_unsupported": 409, "bandit_inputs_unavailable": 503, "ledger_unreadable": 503}


def _d12_error(exc: Exception) -> ApiError:
    code = str(getattr(exc, "code", "") or "error")
    extra = {k: jsonable(v) for k, v in (getattr(exc, "extra", None) or {}).items()}
    return ApiError(D12_ERRORS.get(code, _error_status(code)), code, **extra)


def _scoped(c: Call, found: Mapping[str, Any] | None) -> Mapping[str, Any]:
    """Tenant B (or an unknown id) gets 404; a client outside the signed scope gets 403."""
    if found is None:
        raise ApiError(404, "not_found")
    client = str(found.get("client_id") or "").lower()
    if not c.tenant_wide and client not in {x.lower() for x in c.who.client_scope}:
        raise ApiError(403, "client_scope_denied")
    return found


def _account_of_client(c: Call, unit: Any, client: str, account: Any) -> str:
    if not isinstance(account, str) or not AD_ACCOUNT_RE.fullmatch(account):
        raise ApiError(400, "ad_account_id_invalid")
    if _draft_data(c).account(unit, client, account) is None:
        raise ApiError(404, "ad_account_not_in_client")
    return account


def _resolved(unit: Any, c: Call, client: str, account: str) -> Any:
    from ptt_meta.policy_params import resolve_policy_params

    return resolve_policy_params(tenant_id=c.who.tenant, client_id=client, ad_account_id=account, playbook_code=None,
                                 documents=list(unit.active_policies()), environ=c.deps.environ)


def _id_param(c: Call, name: str) -> str:
    value = c.params[name]
    if not SCOPE_ID_RE.fullmatch(value):
        raise ApiError(400, f"{name}_invalid")
    return value


def experiment_create(c: Call) -> dict[str, Any]:
    from ptt_meta.experiments import ExperimentError, design_experiment

    client = c.require_client(str(c.body.get("client_id") or ""))
    try:
        with c.deps.repo.unit(c.who.tenant) as unit:
            account = _account_of_client(c, unit, client, c.body.get("ad_account_id"))
            exp = design_experiment(unit, spec={**c.body, "client_id": client}, actor=c.who.actor,
                                    params=_resolved(unit, c, client, account), now=c.now, environ=c.deps.environ,
                                    request_id=c.who.request_id)
    except ExperimentError as exc:
        raise _d12_error(exc) from None
    return {"experiment": jsonable(exp), "experiment_id": exp["id"], "status": exp["status"]}


def _experiment_metrics(unit: Any, state: Mapping[str, Any]) -> Any:
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.experiments import RUNNING, _iso, arm_metrics_pg

    started = _iso(state.get("started_at"))
    if state.get("status") != RUNNING or started is None or isinstance(unit, _InMemoryUnit):
        return None
    return arm_metrics_pg(unit.cur, unit.tenant, [a["adset_id"] for a in state.get("arms") or []], started)


def experiment_transition(c: Call, *, start: bool) -> dict[str, Any]:
    from ptt_meta.experiments import ExperimentError, get_experiment, start_experiment, stop_experiment

    exp_id = _id_param(c, "experiment_id")
    try:
        with c.deps.repo.unit(c.who.tenant) as unit:
            state = _scoped(c, get_experiment(unit, exp_id))
            if start:
                out = start_experiment(unit, exp_id, actor=c.who.actor, now=c.now, environ=c.deps.environ,
                                       request_id=c.who.request_id)
            else:
                out = stop_experiment(unit, exp_id, actor=c.who.actor, reason=str(c.body.get("reason") or ""),
                                      now=c.now, metrics=_experiment_metrics(unit, state), environ=c.deps.environ,
                                      request_id=c.who.request_id)
    except ExperimentError as exc:
        raise _d12_error(exc) from None
    return {"experiment": jsonable(out), "experiment_id": exp_id, "status": out["status"]}


def experiment_start(c: Call) -> dict[str, Any]:
    return experiment_transition(c, start=True)


def experiment_stop(c: Call) -> dict[str, Any]:
    return experiment_transition(c, start=False)


def experiment_get(c: Call) -> dict[str, Any]:
    from ptt_meta.experiments import get_experiment

    exp_id = _id_param(c, "experiment_id")
    with c.deps.repo.unit(c.who.tenant) as unit:
        found = _scoped(c, get_experiment(unit, exp_id))
    return {"experiment": jsonable(found), "experiment_id": exp_id, "status": found["status"]}


def experiment_list(c: Call) -> dict[str, Any]:
    from ptt_meta.experiments import list_experiments

    with c.deps.repo.unit(c.who.tenant) as unit:
        found = list_experiments(unit, client_ids=c.scope_ids())
    return {"items": jsonable(sorted(found, key=lambda e: str(e.get("created_at"))))}


def _audience_source(c: Call) -> Any:
    from ptt_meta.audiences import FileListSource

    return c.deps.audience_source if c.deps.audience_source is not None else FileListSource(c.deps.environ)


def _audience_request(c: Call, spec: Mapping[str, Any], refresh_of: str | None) -> dict[str, Any]:
    from ptt_meta.audiences import AudienceError, create_audience_request

    try:
        out = create_audience_request(c.deps.repo, _draft_data(c), tenant_id=c.who.tenant, actor=c.who.actor,
                                      spec=spec, source=_audience_source(c), refresh_of=refresh_of,
                                      request_id=c.who.request_id, facts=lambda row, _items: _facts(c, row) or {},
                                      stores=_stores(c), environ=c.deps.environ, now=c.now)
    except AudienceError as exc:
        raise _d12_error(exc) from None
    return jsonable(out)


def audience_create(c: Call) -> dict[str, Any]:
    client = c.require_client(str(c.body.get("client_id") or ""))
    return _audience_request(c, {**c.body, "client_id": client}, None)


def audience_refresh(c: Call) -> dict[str, Any]:
    from ptt_meta.audiences import get_audience

    audience_id = _id_param(c, "audience_id")
    with c.deps.repo.unit(c.who.tenant) as unit:
        _scoped(c, get_audience(unit, audience_id))
    return _audience_request(c, dict(c.body), audience_id)


def _audience_view(found: Mapping[str, Any]) -> dict[str, Any]:
    return {k: jsonable(v) for k, v in found.items()}


def audience_get(c: Call) -> dict[str, Any]:
    from ptt_meta.audiences import get_audience

    audience_id = _id_param(c, "audience_id")
    with c.deps.repo.unit(c.who.tenant) as unit:
        found = _scoped(c, get_audience(unit, audience_id))
    return {"audience": _audience_view(found), "audience_id": audience_id}


def audience_list(c: Call) -> dict[str, Any]:
    from ptt_meta.audiences import list_audiences

    with c.deps.repo.unit(c.who.tenant) as unit:
        found = list_audiences(unit, client_ids=c.scope_ids())
    return {"items": [_audience_view(a) for a in sorted(found, key=lambda a: str(a.get("requested_at")))]}


def audience_consent(c: Call) -> dict[str, Any]:
    from ptt_meta.audiences import AudienceError, record_consent

    client = c.require_client(str(c.body.get("client_id") or ""))
    try:
        with c.deps.repo.unit(c.who.tenant) as unit:
            account = _account_of_client(c, unit, client, c.body.get("ad_account_id"))
            out = record_consent(unit, client_id=client, ad_account_id=account,
                                 reference=c.body.get("reference"), actor=c.who.actor, now=c.now,  # type: ignore[arg-type]
                                 environ=c.deps.environ, request_id=c.who.request_id)
    except AudienceError as exc:
        raise _d12_error(exc) from None
    return jsonable(out)


def _bandit_inputs(c: Call) -> Any:
    from ptt_meta.creative_bandit import load_inputs_pg

    if c.deps.bandit_inputs is not None:
        return c.deps.bandit_inputs
    if c.deps.connect is not None:
        return lambda unit, adsets, now: load_inputs_pg(unit.cur, unit.tenant, adsets, now)
    raise ApiError(503, "bandit_inputs_unavailable")


def bandit_run(c: Call) -> dict[str, Any]:
    from ptt_meta.creative_bandit import BanditError, run_bandit

    client = c.require_client(str(c.body.get("client_id") or ""))
    try:
        out = run_bandit(c.deps.repo, _draft_data(c), tenant_id=c.who.tenant, actor=c.who.actor,
                         spec={**c.body, "client_id": client}, inputs=_bandit_inputs(c), request_id=c.who.request_id,
                         facts=lambda row, _items: _facts(c, row) or {}, stores=_stores(c), environ=c.deps.environ,
                         now=c.now)
    except BanditError as exc:
        raise _d12_error(exc) from None
    return jsonable(out)


def bandit_get(c: Call) -> dict[str, Any]:
    from ptt_meta.creative_bandit import get_run

    run_id = _id_param(c, "run_id")
    with c.deps.repo.unit(c.who.tenant) as unit:
        found = _scoped(c, get_run(unit, run_id))
    return {"run": jsonable(found), "run_id": run_id}


# --- route table ----------------------------------------------------------------------------------------------------

_ID = r"(?P<cr_id>[^/]+)"
_ACC = r"(?P<ad_account_id>[^/]+)"
CR_QUERY = frozenset({"status", "client_id", "risk_level", "source", "ad_account_id", "cursor", "limit"})
# The draft spec fields; "status" is accepted only so a non-PAUSED value is refused and audited (never applied).
DRAFT_BODY = frozenset({
    "idempotency_key", "client_id", "external_account_id", "template_id", "campaign_name", "adset_name", "ad_name",
    "daily_budget", "creative_submission_id", "countries", "age_min", "age_max", "landing_url", "primary_text",
    "headline", "keywords", "landing_probe", "status",
})
_EXP = r"(?P<experiment_id>[^/]+)"
_AUD = r"(?P<audience_id>[^/]+)"
_RUN = r"(?P<run_id>[^/]+)"
EXPERIMENT_BODY = frozenset({"client_id", "ad_account_id", "campaign_id", "hypothesis", "variable", "primary_metric",
                             "arms", "baseline_rate", "expected_daily_traffic_per_arm", "duration_days"})
AUDIENCE_BODY = frozenset({"idempotency_key", "client_id", "ad_account_id", "type", "name", "rule", "lookalike",
                           "source_ref", "consent_id"})
BANDIT_BODY = frozenset({"idempotency_key", "client_id", "ad_account_id", "seed", "adsets"})
ROUTES: tuple[Route, ...] = (
    Route("GET", re.compile(r"^/change-requests$"), "cr.list", ("cr_core",), VIEW, cr_list, query=CR_QUERY),
    Route("GET", re.compile(rf"^/change-requests/{_ID}$"), "cr.detail", ("cr_core",), VIEW, cr_get),
    Route("POST", re.compile(rf"^/change-requests/{_ID}/approve$"), "cr.approve", ("cr_core", "approval"), DECIDE,
          cr_approve, body=frozenset({"comment"})),
    Route("POST", re.compile(rf"^/change-requests/{_ID}/edit-approve$"), "cr.edit_approve", ("cr_core", "approval"),
          DECIDE, cr_edit_approve, body=frozenset({"edits", "comment"})),
    Route("POST", re.compile(rf"^/change-requests/{_ID}/reject$"), "cr.reject", ("cr_core", "approval"), DECIDE,
          cr_reject, body=frozenset({"reason"})),
    Route("POST", re.compile(rf"^/change-requests/{_ID}/cancel$"), "cr.cancel", ("cr_core",), VIEW, cr_cancel,
          body=frozenset({"reason"})),
    Route("POST", re.compile(rf"^/change-requests/{_ID}/rollback$"), "cr.rollback", ("cr_core", "rollback"), DECIDE,
          cr_rollback, body=frozenset({"reason"})),
    Route("POST", re.compile(rf"^/change-requests/{_ID}/undo$"), "cr.undo", ("cr_core", "rollback"), DECIDE, cr_undo,
          body=frozenset({"reason"})),
    # S2-1: server to server only (Nest recommendations), not in the public meta-gd3-routes.ts list.
    Route("POST", re.compile(rf"^/change-requests/{_ID}/policy-check$"), "cr.policy_check", ("cr_core", "executor"),
          PROMOTE, cr_policy_check),
    Route("GET", re.compile(r"^/policy/effective$"), "policy.effective", ("policy",), VIEW, policy_effective,
          query=frozenset({"client_id", "ad_account_id", "playbook_code"})),
    Route("GET", re.compile(rf"^/autonomy/accounts/{_ACC}/l2-gate$"), "autonomy.l2_gate", ("l2",), VIEW, l2_gate,
          query=frozenset({"client_id", "action_type"})),
    Route("GET", re.compile(rf"^/autonomy/accounts/{_ACC}/l3-gate$"), "autonomy.l3_gate", ("l3",), VIEW, l3_gate,
          query=frozenset({"client_id", "playbook_code"})),
    Route("GET", re.compile(rf"^/autonomy/accounts/{_ACC}/ledger$"), "autonomy.ledger", ("l2",), VIEW, ledger,
          query=frozenset({"client_id"})),
    Route("POST", re.compile(rf"^/autonomy/accounts/{_ACC}/promotions$"), "autonomy.request", ("l2",), PROMOTE,
          promotion_request, body=frozenset({"client_id", "action_type"})),
    Route("POST", re.compile(rf"^/autonomy/accounts/{_ACC}/promotions/(?P<pending_id>[^/]+)/confirm$"),
          "autonomy.confirm", ("l2",), PROMOTE, promotion_confirm, body=frozenset({"client_id"})),
    Route("POST", re.compile(rf"^/autonomy/accounts/{_ACC}/l3$"), "autonomy.promote_l3", ("l3",), PROMOTE, promote_l3,
          body=frozenset({"client_id", "playbook_code"})),
    Route("POST", re.compile(rf"^/autonomy/accounts/{_ACC}/facts$"), "autonomy.fact", ("l2",), ADMIN, fact,
          body=frozenset({"client_id", "name", "passed", "detail", "playbook_code"})),
    Route("POST", re.compile(rf"^/autonomy/accounts/{_ACC}/demote$"), "autonomy.demote", ("l2",), DECIDE, demote_route,
          body=frozenset({"client_id", "reason", "level", "action_type", "playbook_code"})),
    Route("POST", re.compile(rf"^/autonomy/accounts/{_ACC}/lift-freeze$"), "autonomy.lift_freeze", ("l3",), PROMOTE,
          lift_freeze_route, body=frozenset({"client_id", "reason"})),
    Route("GET", re.compile(r"^/kill-switches$"), "kill.list", ("kill",), VIEW, kill_list),
    Route("POST", re.compile(r"^/kill-switches/activate$"), "kill.activate", ("kill",), DECIDE, kill_activate,
          body=frozenset({"level", "scope_id", "client_id", "reason"})),
    Route("POST", re.compile(r"^/kill-switches/deactivate$"), "kill.deactivate", ("kill",), PROMOTE, kill_deactivate,
          body=frozenset({"level", "scope_id", "client_id", "reason"})),
    Route("GET", re.compile(r"^/breakers$"), "breakers.list", ("breakers",), VIEW, breakers_list),
    Route("POST", re.compile(r"^/breakers/reset$"), "breakers.reset", ("breakers",), PROMOTE, breaker_reset,
          body=frozenset({"code", "scope", "scope_id", "reason", "signals"})),
    Route("GET", re.compile(r"^/audit$"), "audit.list", ("cr_core",), PROMOTE, audit,
          query=frozenset({"action", "object_ref", "cursor", "limit"})),
    Route("GET", re.compile(r"^/tokens/decrypt-log$"), "token.decrypt_log", ("token",), PROMOTE, decrypt_log,
          query=frozenset({"object_ref", "cursor", "limit"})),
    Route("GET", re.compile(r"^/tokens$"), "token.metadata", ("token",), PROMOTE, tokens),
    Route("GET", re.compile(r"^/tokens/full-access$"), "token.full_access", ("token",), PROMOTE, full_access),
    Route("GET", re.compile(r"^/portal/changes$"), "portal.changes", ("portal", "cr_core"), frozenset(), portal_changes,
          query=frozenset({"cursor", "limit"}), kind="client"),
    Route("POST", re.compile(r"^/draft-campaigns$"), "draft.create", ("draft", "cr_core"), DRAFT_CREATE, draft_create,
          body=DRAFT_BODY),
    Route("POST", re.compile(r"^/draft-campaigns/preflight$"), "draft.preflight", ("draft", "cr_core"), DRAFT_CREATE,
          draft_preflight, body=DRAFT_BODY),
    Route("GET", re.compile(rf"^/draft-campaigns/{_ID}$"), "draft.detail", ("draft", "cr_core"), VIEW, draft_get),
    Route("POST", re.compile(r"^/creatives/upload$"), "creative.upload", ("draft",), CREATIVE_UPLOAD, creative_upload,
          body=frozenset({"client_id", "creative_submission_id"})),
    Route("POST", re.compile(r"^/experiments$"), "experiment.create", ("experiments",), DECIDE, experiment_create,
          body=EXPERIMENT_BODY),
    Route("POST", re.compile(rf"^/experiments/{_EXP}/start$"), "experiment.start", ("experiments",), DECIDE,
          experiment_start),
    Route("POST", re.compile(rf"^/experiments/{_EXP}/stop$"), "experiment.stop", ("experiments",), DECIDE,
          experiment_stop, body=frozenset({"reason"})),
    Route("GET", re.compile(rf"^/experiments/{_EXP}$"), "experiment.detail", ("experiments",), VIEW, experiment_get),
    Route("GET", re.compile(r"^/experiments$"), "experiment.list", ("experiments",), VIEW, experiment_list),
    Route("POST", re.compile(r"^/audiences/consents$"), "audience.consent", ("audiences",), ADMIN, audience_consent,
          body=frozenset({"client_id", "ad_account_id", "reference"})),
    Route("POST", re.compile(r"^/audiences$"), "audience.create", ("audiences", "cr_core"), DECIDE, audience_create,
          body=AUDIENCE_BODY),
    Route("POST", re.compile(rf"^/audiences/{_AUD}/refresh$"), "audience.refresh", ("audiences", "cr_core"), DECIDE,
          audience_refresh, body=frozenset({"idempotency_key", "source_ref", "consent_id"})),
    Route("GET", re.compile(rf"^/audiences/{_AUD}$"), "audience.detail", ("audiences",), VIEW, audience_get),
    Route("GET", re.compile(r"^/audiences$"), "audience.list", ("audiences",), VIEW, audience_list),
    Route("POST", re.compile(r"^/bandit/runs$"), "bandit.run", ("bandit", "cr_core"), DECIDE, bandit_run,
          body=BANDIT_BODY),
    Route("GET", re.compile(rf"^/bandit/runs/{_RUN}$"), "bandit.detail", ("bandit",), VIEW, bandit_get),
)


def _on(name: str, environ: Mapping[str, str]) -> bool:
    from ptt_meta.feature_flag_runtime import current_flag_reader

    # Without a reader, keep the original env-only check so existing API tests do not change.
    if current_flag_reader() is None:
        return str(environ.get(name, "0")).strip().lower() in {"1", "true", "yes", "on"}
    from ptt_meta.agent_flags import (
        CONTENT_CATALOG,
        CATALOG,
        GD3_REAL_WRITE,
        GD3_STUB_RUNTIME,
        GD3_WORKER,
        GD4_CATALOG,
        content_flag_enabled,
        flag_enabled,
        gd4_flag_enabled,
    )
    from ptt_meta.feature_flag_runtime import effective_flag_runtime

    if name in {flag.name for flag in CATALOG}:
        return flag_enabled(name, environ)
    if name in {flag.name for flag in CONTENT_CATALOG}:
        return content_flag_enabled(name, environ)
    if name in {flag.name for flag in GD4_CATALOG}:
        return gd4_flag_enabled(name, environ)
    from ptt_meta.agent_flags import CONTENT_LLM_LIVE

    from ptt_meta.agent_flags import LLM_PROVIDER_FLAGS

    if name in {GD3_STUB_RUNTIME, GD3_WORKER, GD3_REAL_WRITE, CONTENT_LLM_LIVE} or name in LLM_PROVIDER_FLAGS:
        return effective_flag_runtime(name, environ).enabled
    # Names outside the Python catalogs, including PTT_META_AGENT_PORTAL_SUMMARY_ENABLED,
    # keep the original truthy check when the env is set. Unset env may read the DB.
    raw = environ.get(name)
    if raw is not None and str(raw).strip() != "":
        return str(raw).strip().lower() in {"1", "true", "yes", "on"}
    return effective_flag_runtime(name, environ).enabled


def _match(method: str, path: str) -> tuple[Route | None, dict[str, str], bool]:
    known = False
    for route in ROUTES:
        m = route.pattern.fullmatch(path)
        if m:
            known = True
            if route.method == method:
                return route, m.groupdict(), True
    return None, {}, known


def _roles(deps: Deps, who: Identity) -> frozenset[str]:
    from ptt_meta.cr_approvals import _ops

    with deps.repo.unit(who.tenant) as unit:
        return frozenset(_ops(unit).roles(who.actor))


def _error_status(code: str) -> int:
    if code.endswith("_disabled") or code == "policy_live_required":
        return 404
    if code == "not_found":
        return 404
    if code in FORBIDDEN_CODES or code.endswith("_forbidden"):
        return 403
    if code in CONFLICT_CODES or code.endswith("_conflict") or code.startswith("approval_blocked"):
        return 409
    if code.endswith("_required") or code.endswith("_invalid") or code.endswith("_unknown") or code.startswith("edit_"):
        return 400
    return 409


def _exception_answer(exc: Exception) -> tuple[int, dict[str, Any]]:
    from ptt_meta.circuit_breakers import BreakerError
    from ptt_meta.kill_switches import KillSwitchError

    if isinstance(exc, ApiError):
        return exc.status, {"error": exc.code, **exc.extra}
    if isinstance(exc, (ChangeRequestError, KillSwitchError, BreakerError)):
        code = str(getattr(exc, "code", "") or "error")
        body: dict[str, Any] = {"error": code}
        for key in ("decision_code", "reason_codes", "evaluation_id"):
            if hasattr(exc, key):
                body[key] = jsonable(getattr(exc, key))
        return _error_status(code), body
    if isinstance(exc, ValueError):
        return 400, {"error": "input_invalid"}
    raise exc


def _bind_request_flags(deps: Deps, who: Identity) -> Any:
    """Install a DB flag reader for this request when any Meta flag is unset. Env locks stay env-only."""
    from ptt_meta.feature_flag_runtime import env_decision, install_flag_reader, pg_flag_reader, set_runtime_tenant

    if deps.connect is None or not who.tenant:
        return None
    from ptt_meta.agent_flags import CATALOG, CONTENT_CATALOG, GD4_CATALOG

    from ptt_meta.agent_flags import CONTENT_LLM_LIVE

    watched = [flag.name for flag in CATALOG] + [flag.name for flag in CONTENT_CATALOG] + [flag.name for flag in GD4_CATALOG]
    watched.append(CONTENT_LLM_LIVE)
    from ptt_meta.agent_flags import LLM_PROVIDER_FLAGS

    watched.extend(LLM_PROVIDER_FLAGS)
    watched.extend(FLAGS.values())
    if not any(env_decision(deps.environ.get(name)) == "unset" for name in watched):
        return None
    try:
        conn = deps.connect()
    except Exception:
        return None
    install_flag_reader(pg_flag_reader(conn))
    set_runtime_tenant(str(who.tenant))
    return conn


def _unbind_request_flags(conn: Any) -> None:
    from ptt_meta.feature_flag_runtime import install_flag_reader, set_runtime_tenant

    set_runtime_tenant(None)
    install_flag_reader(None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


def dispatch(deps: Deps, who: Identity, method: str, path: str, query: Mapping[str, str],
             body: bytes, *, model_slots_full: bool = False) -> tuple[int, dict[str, Any]]:
    """One request. Returns (HTTP status, JSON body). Never touches the database while a route flag is off."""
    bound = _bind_request_flags(deps, who)
    try:
        if model_slots_full:
            from ptt_meta.content_generation_api import dispatch_content

            return dispatch_content(deps, who, method, path, query, body, model_slots_full=True)
        return _dispatch_routes(deps, who, method, path, query, body)
    finally:
        if bound is not None:
            _unbind_request_flags(bound)


def _dispatch_routes(deps: Deps, who: Identity, method: str, path: str, query: Mapping[str, str],
                     body: bytes) -> tuple[int, dict[str, Any]]:
    if path.startswith("/content-generation"):
        from ptt_meta.content_generation_api import dispatch_content

        return dispatch_content(deps, who, method, path, query, body)
    if path.startswith("/content-compliance"):
        from ptt_meta.content_compliance_api import dispatch_compliance

        return dispatch_compliance(deps, who, method, path, query, body)
    if path.startswith("/content-assets"):
        from ptt_meta.content_assets_api import dispatch_assets

        return dispatch_assets(deps, who, method, path, query, body)
    if path.startswith("/content-approvals"):
        from ptt_meta.content_approval_api import dispatch_approvals

        return dispatch_approvals(deps, who, method, path, query, body)
    if path.startswith("/content-channels"):
        from ptt_meta.content_channels_api import dispatch_channels

        return dispatch_channels(deps, who, method, path, query, body)
    if path.startswith("/content-publish"):
        from ptt_meta.content_publish_api import dispatch_publish

        return dispatch_publish(deps, who, method, path, query, body)
    if path.startswith("/content-safety"):
        from ptt_meta.content_safety_api import dispatch_safety

        return dispatch_safety(deps, who, method, path, query, body)
    if path.startswith("/content-insights"):
        from ptt_meta.content_insights_api import dispatch_insights

        return dispatch_insights(deps, who, method, path, query, body)
    if path.startswith("/content-ca1-auto"):
        from ptt_meta.content_ca1_auto_api import dispatch_ca1_auto

        return dispatch_ca1_auto(deps, who, method, path, query, body)
    route, params, known = _match(method.upper(), path)
    if route is None:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    for flag in route.flags:
        if not _on(FLAGS[flag], deps.environ):
            return 404, {"error": DISABLED[flag]}
    if who.kind != route.kind:
        return 404, {"error": "not_found"}
    if not UUID_RE.fullmatch(who.tenant):
        return 403, {"error": "tenant_invalid"}
    if who.kind == "client" and not UUID_RE.fullmatch(who.client):
        return 403, {"error": "client_id_required"}
    unknown_query = sorted(set(query) - route.query)
    if unknown_query:
        return 400, {"error": "unknown_fields", "fields": unknown_query}
    payload: dict[str, Any] = {}
    if method.upper() == "POST":
        try:
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return 400, {"error": "body_invalid"}
        if not isinstance(payload, dict):
            return 400, {"error": "body_invalid"}
        unknown = sorted(set(payload) - route.body)
        if unknown:
            return 400, {"error": "unknown_fields", "fields": unknown}
    with audit_request(who.request_id):
        try:
            roles = _roles(deps, who) if who.kind == "staff" else frozenset()
            if route.roles and not (roles & route.roles):
                return 403, {"error": "role_forbidden"}
            call = Call(deps=deps, who=who, roles=roles, params=params, query=query, body=payload)
            out = route.handler(call)
            if route.method == "POST":
                _audit_write(route, who, params, out)
        except Exception as exc:  # noqa: BLE001 - mapped to an HTTP answer or re-raised
            return _exception_answer(exc)
    if who.kind == "staff":
        return 200, {"ok": True, **out, "access": {"roles": sorted(roles)}}
    return 200, {"ok": True, **out}


AUDIT_KEYS = ("cr_id", "status", "rollback_cr_id", "rollback_status", "outcome", "level", "scope_id", "code", "state",
              "record_id", "pending_id", "already_active", "experiment_id", "audience_id", "run_id", "consent_id",
              "risk_level", "row_count", "seed")


def _audit_write(route: Route, who: Identity, params: Mapping[str, str], out: Mapping[str, Any]) -> None:
    """One gd3_api.* event per successful write, on the B4 chain, with the request id (set by audit_request)."""
    from ptt_meta.audit_stub import AuditEvent, record_audit

    ref = (params.get("cr_id") or params.get("ad_account_id") or params.get("experiment_id") or params.get("audience_id")
           or out.get("experiment_id") or out.get("audience_id") or out.get("run_id") or out.get("consent_id")
           or route.name)
    record_audit(AuditEvent(action=f"gd3_api.{route.name}", actor=who.actor, object_ref=str(ref), tenant_id=who.tenant,
                            after={k: jsonable(out[k]) for k in AUDIT_KEYS if k in out}))


# --- Flask app (internal, server to server) -------------------------------------------------------------------------

HOST_MESSAGE = "PTT_META_GD3_API_HOST must be a loopback or private address."
DEFAULT_WINDOW_SECONDS = 60
PREFIX = "/api/v1/meta-gd3"
# Each running generation holds at most three connections (flags, lock and ledger, one transaction) and the app role is limited to 10 on production.
MAX_PARALLEL_GENERATIONS = 2


class _Lanes:
    """Lets model calls run beside everything else in a threaded server.

    Other routes still run one at a time, as under the single-threaded server. Model calls beyond the free slots
    are refused at once, so waiting callers cannot take every server thread.
    """

    def __init__(self, slots: int = MAX_PARALLEL_GENERATIONS) -> None:
        self._serial = threading.Lock()
        self._slots = threading.BoundedSemaphore(slots)

    def run(self, deps: Deps, who: Identity, method: str, path: str, query: Mapping[str, str],
            body: bytes) -> tuple[int, dict[str, Any]]:
        if path.startswith("/content-generation/items/"):
            from ptt_meta.content_generation_api import calls_model

            if calls_model(method, path):
                if not self._slots.acquire(blocking=False):
                    with self._serial:
                        return dispatch(deps, who, method, path, query, body, model_slots_full=True)
                try:
                    return dispatch(deps, who, method, path, query, body)
                finally:
                    self._slots.release()
        with self._serial:
            return dispatch(deps, who, method, path, query, body)


def database_url() -> str:
    """Production: PTT_META_GD3_API_DATABASE_URL (proposal), else DATABASE_URL. Test mode: only
    PTT_META_TENANT_TEST_DATABASE_URL, checked to be a throwaway test database."""
    from ptt_meta.studio_test_db import assert_test_database_url

    if test_mode():
        url = (os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL") or "").strip()
        if not url:
            raise RuntimeError("Chế độ test cần PTT_META_TENANT_TEST_DATABASE_URL.")
        assert_test_database_url(url)
        return url
    url = (os.environ.get("PTT_META_GD3_API_DATABASE_URL") or os.environ.get("DATABASE_URL") or "").strip()
    if not url:
        raise RuntimeError("Thiếu PTT_META_GD3_API_DATABASE_URL (hoặc DATABASE_URL).")
    return url


def build_deps(environ: Mapping[str, str] | None = None) -> Deps:
    """Postgres stores on the application role and the server-side facts provider (D11 A1). Without the S2-1 runtime
    stub (cr_api_runtime) there is no reader and no write gate: rollback answers 503 and, with the write gateway flag
    on, the quota check holds an approved CR. With it: a WriteQuotaGate on MetaWriteMock and DbStubReader. In S2-3
    real-write mode: the gate on GraphWriteTransport and GraphReader (cr_api_runtime.runtime_mode)."""
    import psycopg2

    from ptt_meta.change_requests import PostgresChangeRequestRepository
    from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
    from ptt_meta.cr_api_facts import cr_api_facts
    from ptt_meta.cr_api_runtime import runtime_deps
    from ptt_meta.kill_switches import PostgresKillSwitchStore

    url = database_url()

    def connect() -> Any:
        return psycopg2.connect(url)

    repo = PostgresChangeRequestRepository(connect)
    env = dict(os.environ if environ is None else environ)
    kill_store = PostgresKillSwitchStore(connect)
    breaker_store = PostgresCircuitBreakerStore(connect)
    return Deps(repo=repo, environ=env, kill_store=kill_store, breaker_store=breaker_store, connect=connect,
                server_facts=cr_api_facts,
                **runtime_deps(env, repo=repo, kill_store=kill_store, breaker_store=breaker_store))


def _window() -> int:
    raw = (os.environ.get("PTT_META_GD3_API_MAX_SKEW_SECONDS") or "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else DEFAULT_WINDOW_SECONDS


def create_app(deps_factory: Callable[[], Deps] | None = None) -> Any:
    """No CORS. Every /api/v1/meta-gd3 route needs a valid signature; the flags are checked per request."""
    from flask import Flask, g, jsonify, request

    from ptt_meta.cr_api_signature import KEY_ENV, ReplayGuard, SignatureError, verify

    app = Flask(__name__)
    replay = ReplayGuard()
    state: dict[str, Deps] = {}
    build_lock = threading.Lock()
    lanes = _Lanes()

    def deps() -> Deps:
        with build_lock:
            if "deps" not in state:
                state["deps"] = (deps_factory or build_deps)()
            return state["deps"]

    @app.before_request
    def require_signature():
        if not request.path.startswith(PREFIX + "/"):
            return None
        try:
            g.gd3_identity = verify(os.environ.get(KEY_ENV), request.method,
                                    request.full_path.rstrip("?") if request.query_string else request.path,
                                    request.get_data(cache=True), request.headers, _window(), replay)
        except SignatureError as exc:
            return jsonify({"error": exc.code}), 401
        return None

    @app.route("/health")
    def health():
        return jsonify({"ok": True, "service": "gd3-api"})

    @app.route(PREFIX + "/<path:rest>", methods=["GET", "POST"])
    def entry(rest: str):
        who = Identity.from_signed(g.gd3_identity)
        query = {k: v for k, v in request.args.items()}
        status, body = lanes.run(deps(), who, request.method, "/" + rest, query, request.get_data(cache=True))
        response = jsonify(body)
        response.status_code = status
        response.headers["X-Request-Id"] = who.request_id
        response.headers["Cache-Control"] = "no-store"
        return response

    return app


def listen_host() -> str:
    host = (os.environ.get("PTT_META_GD3_API_HOST") or "127.0.0.1").strip()
    try:
        address = ipaddress.ip_address(host)
    except ValueError as exc:
        raise SystemExit(HOST_MESSAGE) from exc
    if address.is_unspecified or address.is_link_local or not (address.is_loopback or address.is_private):
        raise SystemExit(HOST_MESSAGE)
    return host


def wsgi_app() -> Any:
    """Entry point for gunicorn (deploy/ptt-meta-cr-api.service). One worker process: the replay guard is in memory."""
    listen_host()
    return create_app()


def main() -> None:  # pragma: no cover - process entry
    port = int(os.environ.get("PTT_META_GD3_API_PORT") or "5056")
    create_app().run(host=listen_host(), port=port, threaded=False)


def new_request_id() -> str:
    return str(uuid.uuid4())


if __name__ == "__main__":  # pragma: no cover
    main()
