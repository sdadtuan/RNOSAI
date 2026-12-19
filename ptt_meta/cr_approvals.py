"""GĐ3 D6: ChangeRequest approval behind PTT_META_AGENT_CR_APPROVAL_ENABLED (default OFF).

Who may sign is decided by the role_code a tenant assigned in tenant_role_assignments (spec v2.6 D6,
FR-8.3), read from the database for the acting user. Roles passed by a caller are never trusted.
One person signs one step; the creator of a CR never signs it.

Every state-changing call runs in one tenant transaction that locks the CR row (SELECT ... FOR UPDATE),
re-checks policy at the approve stage with the server clock and the CR's account_timezone, writes
change_request_approvals append-only, and moves PENDING_APPROVAL to APPROVED -> SCHEDULED (-> ON_HOLD),
REJECTED, CANCELLED or EXPIRED. There is no background worker: expire_overdue_approvals is called by whoever
schedules it (D7).

Nothing here writes to Meta, calls an LLM or opens a network connection.
The TypeScript twin of the role matrix is services/ptt-crm-api/src/meta-intelligence/meta-cr-approval.util.ts.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from itertools import permutations
from typing import Any, Iterable, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.change_requests import (
    ChangeRequest,
    ChangeRequestError,
    _InMemoryUnit,
    _json_value,
    _jsonb,
    _require_uuid,
    canonical_json,
    cr_core_enabled,
    transition_in_unit,
    workflow_id_for,
)
from ptt_meta.workflow_port import APPROVAL_SLA, approval_deadline, utc_now

FLAG = "PTT_META_AGENT_CR_APPROVAL_ENABLED"

ROLE_ADMIN = "admin_tenant"
ROLE_APPROVER = "approver"
ROLE_MEDIA_BUYER = "media_buyer"
APPROVAL_ROLES = (ROLE_MEDIA_BUYER, ROLE_APPROVER, ROLE_ADMIN)

_ANY_SIGNER = (ROLE_MEDIA_BUYER, ROLE_APPROVER, ROLE_ADMIN)
# One tuple per signature step; each step lists the role_codes that may sign it, in preference order.
# R2 media buyer is FR-8.3; approver and admin_tenant also signing R2, and R0/R1 behaving like R2 when a
# person is asked, are proposals.
APPROVAL_STEPS_BY_RISK: Mapping[str, tuple[tuple[str, ...], ...]] = {
    "R0": (_ANY_SIGNER,),
    "R1": (_ANY_SIGNER,),
    "R2": (_ANY_SIGNER,),
    "R3": ((ROLE_MEDIA_BUYER,), (ROLE_APPROVER,)),
    "R4": ((ROLE_APPROVER,), (ROLE_ADMIN,)),
}
_RISK_RANK = {"R0": 0, "R1": 1, "R2": 2, "R3": 3, "R4": 4}
# A CR whose risk is unknown is signed as R4 (proposal: fail-safe).
FAIL_SAFE_RISK = "R4"

SELF_APPROVAL_FORBIDDEN = "self_approval_forbidden"
DUPLICATE_APPROVAL = "duplicate_approval"
ROLE_NOT_ALLOWED = "role_not_allowed"


class CrApprovalError(ChangeRequestError):
    """Approval refusal with a stable code (see ERROR_CODES)."""


class CrApprovalDisabled(CrApprovalError):
    def __init__(self) -> None:
        super().__init__("cr_approval_disabled", f"PTT_META_AGENT_CR_CORE_ENABLED and {FLAG} must both be on")


def cr_approval_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def approval_risk(*levels: Any) -> str:
    """Highest known risk among the arguments; R4 when none is known."""
    known = [level for level in levels if level in _RISK_RANK]
    if not known:
        return FAIL_SAFE_RISK
    return max(known, key=_RISK_RANK.__getitem__)


def approval_steps(risk: Any) -> tuple[tuple[str, ...], ...]:
    return APPROVAL_STEPS_BY_RISK[risk if risk in APPROVAL_STEPS_BY_RISK else FAIL_SAFE_RISK]


def role_can_sign(risk: Any, roles: Iterable[str]) -> bool:
    """True when one of the roles fits some step of this risk (ignores steps already signed)."""
    held = set(roles)
    return any(role in held for step in approval_steps(risk) for role in step)


def filled_steps(risk: Any, signatures: Sequence[tuple[str, str]]) -> list[str | None]:
    """Approver id per step, from (approver_id, signed_role) in signing order. A signature fills the first
    open step that lists the role it was signed with; a signature whose role fits no open step counts for nothing."""
    steps = approval_steps(risk)
    filled: list[str | None] = [None] * len(steps)
    for approver_id, role in signatures:
        for index, step in enumerate(steps):
            if filled[index] is None and role in step:
                filled[index] = approver_id
                break
    return filled


def missing_steps(risk: Any, signatures: Sequence[tuple[str, str]]) -> list[tuple[str, ...]]:
    steps = approval_steps(risk)
    return [steps[i] for i, who in enumerate(filled_steps(risk, signatures)) if who is None]


def role_for_signer(risk: Any, roles: Iterable[str], signatures: Sequence[tuple[str, str]]) -> str | None:
    """Role the signer uses: the first open step, in step order, that one of their roles fits."""
    held = set(roles)
    steps = approval_steps(risk)
    for index, who in enumerate(filled_steps(risk, signatures)):
        if who is None:
            for role in steps[index]:
                if role in held:
                    return role
    return None


def check_signer(
    *,
    risk: Any,
    actor_id: str,
    submitted_by: str | None,
    actor_roles: Iterable[str],
    signatures: Sequence[tuple[str, str]],
) -> str:
    """Role the actor signs with, or CrApprovalError(self_approval_forbidden / duplicate_approval / role_not_allowed)."""
    actor = (actor_id or "").strip()
    if not actor:
        raise CrApprovalError(ROLE_NOT_ALLOWED, "actor_id is required")
    if submitted_by is not None and actor == str(submitted_by).strip():
        raise CrApprovalError(SELF_APPROVAL_FORBIDDEN, "the creator of a ChangeRequest does not sign it")
    if any(approver == actor for approver, _ in signatures):
        raise CrApprovalError(DUPLICATE_APPROVAL, "this person already signed this ChangeRequest")
    role = role_for_signer(risk, actor_roles, signatures)
    if role is None:
        raise CrApprovalError(ROLE_NOT_ALLOWED, f"no open {approval_risk(risk)} step accepts roles {sorted(set(actor_roles))}")
    return role


# Tenant roles from the database. tenant_role_assignments uses the legacy C4 policy: both GUCs are set
# (transaction-local) and tenant_id is filtered in SQL.

USER_ROLES_SQL = """
SELECT a.role_code FROM tenant_role_assignments a
JOIN tenant_role_templates t ON t.role_code = a.role_code
WHERE a.tenant_id = %(tenant_id)s AND a.user_ref = %(user_ref)s
ORDER BY a.role_code
"""
TENANT_ROLES_SQL = """
SELECT a.user_ref, a.role_code FROM tenant_role_assignments a
JOIN tenant_role_templates t ON t.role_code = a.role_code
WHERE a.tenant_id = %(tenant_id)s
ORDER BY a.user_ref, a.role_code
"""


def user_roles_cur(cur: Any, tenant_id: str, user_ref: str) -> list[str]:
    from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
    cur.execute(USER_ROLES_SQL, {"tenant_id": tenant_id, "user_ref": user_ref})
    return [str(row[0]) for row in cur.fetchall()]


def tenant_role_assignments_cur(cur: Any, tenant_id: str) -> list[tuple[str, str]]:
    from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
    cur.execute(TENANT_ROLES_SQL, {"tenant_id": tenant_id})
    return [(str(row[0]), str(row[1])) for row in cur.fetchall()]


def write_readiness(assignments: Iterable[tuple[str, str]]) -> dict[str, Any]:
    """FR-8.10 from (user_ref, role_code) rows: writing (GĐ3) and L2 need at least one admin_tenant and one approver."""
    rows = list(assignments)
    admins = sorted({user for user, role in rows if role == ROLE_ADMIN})
    has_admin = bool(admins)
    has_approver = any(role == ROLE_APPROVER for _, role in rows)
    missing = [role for role, present in ((ROLE_ADMIN, has_admin), (ROLE_APPROVER, has_approver)) if not present]
    return {
        "has_admin": has_admin,
        "has_approver": has_approver,
        "write_allowed": not missing,
        "missing_roles": missing,
        "admin_user_refs": admins,
    }


def tenant_write_readiness(cur: Any, tenant_id: str) -> dict[str, Any]:
    """FR-8.10 for one tenant. Not wired anywhere in D6: enabling writes (D13 settings) and raising autonomy to
    L2 (D10) are expected to refuse when write_allowed is False."""
    return write_readiness(tenant_role_assignments_cur(cur, tenant_id))


def approvers_available(
    assignments: Iterable[tuple[str, str]],
    *,
    risk: Any,
    submitted_by: str | None,
    signatures: Sequence[tuple[str, str]] = (),
    excluded: Iterable[str] = (),
) -> dict[str, Any]:
    """FR-8.10: can the open steps still be signed by distinct people who are not the creator and have not
    signed yet? When not, notify_admin_tenant is True with the admin user_refs to tell (delivery is D13).
    `excluded` names people who cannot sign again (a signature voided by an edit still occupies their row)."""
    rows = list(assignments)
    signed = {approver for approver, _ in signatures} | set(excluded)
    creator = (submitted_by or "").strip()
    open_steps = missing_steps(risk, signatures)
    roles_by_user: dict[str, set[str]] = {}
    for user, role in rows:
        if user != creator and user not in signed:
            roles_by_user.setdefault(user, set()).add(role)
    candidates = sorted(roles_by_user)
    available = not open_steps or any(
        all(any(role in roles_by_user[user] for role in step) for user, step in zip(people, open_steps))
        for people in permutations(candidates, len(open_steps))
    )
    return {
        "available": available,
        "notify_admin_tenant": not available,
        "admin_user_refs": write_readiness(rows)["admin_user_refs"],
        "missing_steps": [list(step) for step in open_steps],
    }


# Approval flows (part B).

PENDING = "PENDING_APPROVAL"
# Actor recorded on the EXPIRED step (proposal).
SLA_ACTOR = "system:approval_sla"
# Comment prefix of the signature written by Edit & Approve (proposal).
EDIT_COMMENT_PREFIX = "[edit&approve] "
EDIT_FIELDS = frozenset({"new_value", "diff", "items"})
# Spec 3.8: the agent does not recreate an identical CR for 24 hours after EXPIRED (MĐ, proposal value).
RECREATE_WINDOW = timedelta(hours=24)
# Time keys a caller may not supply: local time comes from the server clock and the CR's account_timezone.
SERVER_TIME_KEYS = frozenset({"local_time", "now", "account_timezone", "local_hour", "local_date", "timezone"})
# Context keys taken from the CR row, never from the caller.
_CR_CONTEXT_COLUMNS = (("tenant_id", "tenant_id"), ("client_id", "client_id"), ("source", "source"),
                       ("ad_account_id", "external_account_id"))

ERROR_CODES = (
    "cr_approval_disabled", "not_found", "status_conflict", SELF_APPROVAL_FORBIDDEN, DUPLICATE_APPROVAL,
    ROLE_NOT_ALLOWED, "reason_required", "approval_sla_expired", "approval_blocked_by_policy",
    "policy_live_required", "cancel_forbidden",
)


class PolicyLiveRequired(CrApprovalError):
    def __init__(self) -> None:
        super().__init__("policy_live_required", "approving re-checks policy: PTT_META_AGENT_POLICY_LIVE_ENABLED must be on")


class ApprovalBlockedByPolicy(CrApprovalError):
    """Raised after the transaction committed the approve-stage evaluation; no signature was written."""

    def __init__(self, decision_code: str, reason_codes: Sequence[str], evaluation_id: str) -> None:
        super().__init__("approval_blocked_by_policy", f"policy at approve: {decision_code}")
        self.decision_code = decision_code
        self.reason_codes = list(reason_codes)
        self.evaluation_id = evaluation_id


class ApprovalSlaExpired(CrApprovalError):
    """Raised after the transaction committed PENDING_APPROVAL -> EXPIRED; no signature was written."""

    def __init__(self, result: "ApprovalResult") -> None:
        super().__init__("approval_sla_expired", "the approval deadline has passed; the CR is EXPIRED")
        self.result = result


@dataclass(frozen=True)
class Signature:
    id: str
    approver_id: str
    role: str
    decision: str
    comment: str | None
    decided_at: Any


@dataclass(frozen=True)
class ApprovalResult:
    change_request: ChangeRequest
    states: tuple[str, ...]
    signatures: tuple[Signature, ...]  # approvals that count toward the current risk
    missing_steps: tuple[tuple[str, ...], ...]
    risk_level: str | None
    evaluation_id: str | None = None
    decision_code: str | None = None
    replayed: bool = False
    on_hold: bool = False
    deadline: Any = None
    approvers: Mapping[str, Any] | None = None  # FR-8.10 when steps are still open
    context_audit: Mapping[str, Any] | None = None


def _require_flags(environ: Mapping[str, str] | None, *, policy: bool) -> None:
    from ptt_meta.policy_params import policy_live_enabled

    if not cr_core_enabled(environ) or not cr_approval_enabled(environ):
        raise CrApprovalDisabled()
    if policy and not policy_live_enabled(environ):
        raise PolicyLiveRequired()


def server_now(now: datetime | None = None) -> datetime:
    """Server clock in UTC. `now` is injected by tests only and must be timezone-aware."""
    moment = utc_now() if now is None else now
    if not isinstance(moment, datetime) or moment.tzinfo is None:
        raise ValueError("now must be a timezone-aware datetime")
    return moment.astimezone(timezone.utc)


def server_policy_context(
    ctx_from_caller: Mapping[str, Any] | None,
    *,
    cr_row: Mapping[str, Any],
    now: datetime | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Policy context for the approve stage: the caller's time keys are dropped, account_timezone comes from the
    CR and now from the server clock, so local time is server now in the account timezone. A CR without a
    timezone stays without one (blackout then holds as E_BLACKOUT_TIME_UNKNOWN). Returns (ctx, audit)."""
    given = dict(ctx_from_caller or {})
    ctx = {key: value for key, value in given.items() if key not in SERVER_TIME_KEYS}
    audit: dict[str, Any] = {"dropped_keys": sorted(key for key in given if key in SERVER_TIME_KEYS)}
    cr_tz = cr_row.get("account_timezone") or None
    if "account_timezone" in given and given["account_timezone"] != cr_tz:
        audit["caller_account_timezone"] = given["account_timezone"]
    if cr_tz:
        ctx["account_timezone"] = cr_tz
    ctx["now"] = server_now(now)
    overridden = {}
    for key, column in _CR_CONTEXT_COLUMNS:
        value = cr_row.get(column)
        if value is None:
            continue
        if key in given and given[key] != value:
            overridden[key] = given[key]
        ctx[key] = value
    if overridden:
        audit["caller_values_replaced"] = overridden
    return ctx, audit


def sla_risk(risk: Any) -> str:
    """Risk whose SLA applies: R2/R3/R4 as is; R0/R1 waiting for a person use R2, unknown uses R4 (proposal)."""
    if risk in APPROVAL_SLA:
        return str(risk)
    return "R2" if risk in _RISK_RANK else FAIL_SAFE_RISK


def approval_sla_deadline(cr_row: Mapping[str, Any], entered_at: datetime | None) -> datetime | None:
    """expires_at when set, else the latest entry into PENDING_APPROVAL plus the SLA of the CR's risk."""
    if cr_row.get("expires_at") is not None:
        return cr_row["expires_at"]
    if entered_at is None:
        return None
    return approval_deadline(sla_risk(cr_row.get("risk_level")), entered_at)


def is_overdue(deadline: datetime | None, now: datetime) -> bool:
    """now == deadline counts as overdue."""
    return deadline is not None and now >= deadline


# Postgres side. campaign_write_requests and tenant_role_assignments use the legacy C4 policy (both GUCs,
# tenant filter in SQL); change_request_approvals and meta_workflow_steps use strict RLS on app.tenant_id.

_LOCK_COLUMNS = """id::text, tenant_id::text, client_id::text, status, submitted_by, risk_level, account_timezone,
       source, recommendation_id::text, object_level, external_object_id, external_account_id, action, new_value,
       diff, expires_at, meta_response, policy_version, external_campaign_id, old_value, precondition, currency"""
LOCK_CR_SQL = f"""SELECT {_LOCK_COLUMNS} FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s FOR UPDATE"""
APPROVALS_SQL = """
SELECT id::text, approver_id, role, decision, comment, decided_at FROM change_request_approvals
WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s
ORDER BY decided_at, created_at, id
"""
INSERT_APPROVAL_SQL = """
INSERT INTO change_request_approvals (id, tenant_id, cr_id, approver_id, role, decision, comment)
VALUES (%(id)s, %(tenant_id)s, %(cr_id)s, %(approver_id)s, %(role)s, %(decision)s, %(comment)s)
RETURNING id::text, approver_id, role, decision, comment, decided_at
"""
ENTERED_STATE_SQL = """
SELECT MAX(created_at) FROM meta_workflow_steps
WHERE tenant_id = %(tenant_id)s AND workflow_id = %(workflow_id)s AND to_state = %(state)s
"""
ITEMS_SQL = """
SELECT object_id FROM change_request_items WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s
ORDER BY created_at, id
"""
UPDATE_ITEM_SQL = """
UPDATE change_request_items SET new_value = %(new_value)s::jsonb
WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s AND object_id = %(object_id)s
"""
EDIT_CR_SQL = """
UPDATE campaign_write_requests
SET new_value = CASE WHEN %(set_new_value)s THEN %(new_value)s::jsonb ELSE new_value END,
    diff = CASE WHEN %(set_diff)s THEN %(diff)s::jsonb ELSE diff END,
    meta_response = jsonb_set(COALESCE(meta_response, '{}'::jsonb), '{cr_edits}',
                              COALESCE(meta_response -> 'cr_edits', '[]'::jsonb) || jsonb_build_array(%(edit)s::jsonb)),
    updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
RETURNING id
"""
SET_APPROVED_SQL = """
UPDATE campaign_write_requests SET approved_by = %(actor)s, approved_at = NOW(), updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
"""
PENDING_SQL = """
SELECT c.id::text AS id, c.risk_level, c.expires_at, MAX(s.created_at) AS entered_at
FROM campaign_write_requests c
LEFT JOIN meta_workflow_steps s
  ON s.tenant_id = c.tenant_id AND s.workflow_id = 'cr:' || c.id::text AND s.to_state = 'PENDING_APPROVAL'
WHERE c.tenant_id = %(tenant_id)s AND c.status = 'PENDING_APPROVAL'
GROUP BY c.id, c.risk_level, c.expires_at
"""
RECENT_EXPIRED_SQL = """
SELECT c.id::text AS id, c.new_value, MAX(s.created_at) AS expired_at
FROM campaign_write_requests c
JOIN meta_workflow_steps s
  ON s.tenant_id = c.tenant_id AND s.workflow_id = 'cr:' || c.id::text AND s.to_state = 'EXPIRED'
WHERE c.tenant_id = %(tenant_id)s AND c.status = 'EXPIRED' AND c.object_level = %(object_level)s
  AND c.external_object_id = %(object_id)s AND c.action = %(action)s
GROUP BY c.id, c.new_value
HAVING MAX(s.created_at) > %(since)s
"""


def _dict_rows(cur: Any) -> list[dict[str, Any]]:
    names = [column[0] for column in cur.description]
    return [dict(zip(names, row)) for row in cur.fetchall()]


class _PgOps:
    def __init__(self, unit: Any) -> None:
        self.cur = unit.cur
        self.tenant = unit.tenant

    def _legacy_rls(self) -> None:
        from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

        self.cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": self.tenant})

    def lock_cr(self, cr_id: str) -> dict[str, Any] | None:
        self._legacy_rls()
        self.cur.execute(LOCK_CR_SQL, {"tenant_id": self.tenant, "cr_id": cr_id})
        rows = _dict_rows(self.cur)
        return rows[0] if rows else None

    def approvals(self, cr_id: str) -> list[Signature]:
        self.cur.execute(APPROVALS_SQL, {"tenant_id": self.tenant, "cr_id": cr_id})
        return [Signature(**row) for row in _dict_rows(self.cur)]

    def insert_approval(self, row: Mapping[str, Any]) -> Signature:
        self.cur.execute(INSERT_APPROVAL_SQL, {**row, "tenant_id": self.tenant})
        return Signature(**_dict_rows(self.cur)[0])

    def roles(self, user_ref: str) -> list[str]:
        return user_roles_cur(self.cur, self.tenant, user_ref)

    def assignments(self) -> list[tuple[str, str]]:
        return tenant_role_assignments_cur(self.cur, self.tenant)

    def entered_at(self, cr_id: str, state: str = PENDING) -> datetime | None:
        self.cur.execute(ENTERED_STATE_SQL, {"tenant_id": self.tenant, "workflow_id": workflow_id_for(cr_id), "state": state})
        row = self.cur.fetchone()
        return row[0] if row else None

    def items(self, cr_id: str) -> list[str]:
        self.cur.execute(ITEMS_SQL, {"tenant_id": self.tenant, "cr_id": cr_id})
        return [str(row[0]) for row in self.cur.fetchall()]

    def apply_edit(self, cr_id: str, *, edits: Mapping[str, Any], items: Mapping[str, Any], marker: Mapping[str, Any]) -> None:
        for object_id, value in items.items():
            self.cur.execute(UPDATE_ITEM_SQL, {"tenant_id": self.tenant, "cr_id": cr_id, "object_id": object_id,
                                               "new_value": _jsonb(value)})
        self._legacy_rls()
        self.cur.execute(EDIT_CR_SQL, {
            "tenant_id": self.tenant, "cr_id": cr_id,
            "set_new_value": "new_value" in edits, "new_value": _jsonb(_json_value(edits.get("new_value"))),
            "set_diff": "diff" in edits, "diff": _jsonb(edits.get("diff")),
            "edit": canonical_json(marker),
        })
        if self.cur.fetchone() is None:
            raise CrApprovalError("not_found")

    def set_approved(self, cr_id: str, actor_id: str) -> None:
        self._legacy_rls()
        self.cur.execute(SET_APPROVED_SQL, {"tenant_id": self.tenant, "cr_id": cr_id, "actor": actor_id})

    def pending(self) -> list[dict[str, Any]]:
        self._legacy_rls()
        self.cur.execute(PENDING_SQL, {"tenant_id": self.tenant})
        return _dict_rows(self.cur)

    def recently_expired(self, *, object_level: str, object_id: str, action: str, since: datetime) -> list[dict[str, Any]]:
        self._legacy_rls()
        self.cur.execute(RECENT_EXPIRED_SQL, {"tenant_id": self.tenant, "object_level": object_level,
                                              "object_id": object_id, "action": action, "since": since})
        return _dict_rows(self.cur)


class _MemOps:
    """Same operations on InMemoryChangeRequestStore (unit tests). Row locking is a no-op in one process."""

    def __init__(self, unit: _InMemoryUnit) -> None:
        self.store = unit.store
        self.tenant = unit.tenant

    def lock_cr(self, cr_id: str) -> dict[str, Any] | None:
        row = self.store.rows.get((self.tenant, cr_id))
        return dict(row) if row else None

    def approvals(self, cr_id: str) -> list[Signature]:
        return [Signature(row["id"], row["approver_id"], row["role"], row["decision"], row.get("comment"), row["decided_at"])
                for row in self.store.approvals if row["tenant_id"] == self.tenant and row["cr_id"] == cr_id]

    def insert_approval(self, row: Mapping[str, Any]) -> Signature:
        if any(r["tenant_id"] == self.tenant and r["cr_id"] == row["cr_id"] and r["approver_id"] == row["approver_id"]
               for r in self.store.approvals):
            raise CrApprovalError(DUPLICATE_APPROVAL, "UNIQUE (tenant_id, cr_id, approver_id)")
        stored = {**row, "tenant_id": self.tenant, "decided_at": self.store.clock()}
        self.store.approvals.append(stored)
        return Signature(stored["id"], stored["approver_id"], stored["role"], stored["decision"], stored.get("comment"),
                         stored["decided_at"])

    def roles(self, user_ref: str) -> list[str]:
        return sorted({role for tenant, user, role in self.store.role_assignments if tenant == self.tenant and user == user_ref})

    def assignments(self) -> list[tuple[str, str]]:
        return sorted({(user, role) for tenant, user, role in self.store.role_assignments if tenant == self.tenant})

    def _step_times(self, cr_id: str, state: str) -> list[datetime]:
        workflow = workflow_id_for(cr_id)
        return [step.at for step in self.store.workflow.steps
                if step.tenant_id == self.tenant and step.workflow_id == workflow and step.to_state == state]

    def entered_at(self, cr_id: str, state: str = PENDING) -> datetime | None:
        times = self._step_times(cr_id, state)
        return max(times) if times else None

    def items(self, cr_id: str) -> list[str]:
        return [str(i["object_id"]) for i in self.store.items if i["tenant_id"] == self.tenant and i["cr_id"] == cr_id]

    def apply_edit(self, cr_id: str, *, edits: Mapping[str, Any], items: Mapping[str, Any], marker: Mapping[str, Any]) -> None:
        self.store.items = [
            {**i, "new_value": items[i["object_id"]]}
            if i["tenant_id"] == self.tenant and i["cr_id"] == cr_id and i["object_id"] in items else i
            for i in self.store.items
        ]
        row = self.store.rows[(self.tenant, cr_id)]
        if "new_value" in edits:
            row["new_value"] = _json_value(edits["new_value"])
        if "diff" in edits:
            row["diff"] = edits["diff"]
        meta = dict(row.get("meta_response") or {})
        meta["cr_edits"] = list(meta.get("cr_edits") or []) + [dict(marker)]
        row["meta_response"] = meta

    def set_approved(self, cr_id: str, actor_id: str) -> None:
        row = self.store.rows[(self.tenant, cr_id)]
        row["approved_by"] = actor_id
        row["approved_at"] = self.store.clock()

    def pending(self) -> list[dict[str, Any]]:
        return [{"id": cr, "risk_level": row.get("risk_level"), "expires_at": row.get("expires_at"),
                 "entered_at": self.entered_at(cr)}
                for (tenant, cr), row in self.store.rows.items() if tenant == self.tenant and row["status"] == PENDING]

    def recently_expired(self, *, object_level: str, object_id: str, action: str, since: datetime) -> list[dict[str, Any]]:
        out = []
        for (tenant, cr), row in self.store.rows.items():
            if (tenant, row["status"], row.get("object_level"), row.get("external_object_id"), row.get("action")) != (
                self.tenant, "EXPIRED", object_level, object_id, action
            ):
                continue
            times = self._step_times(cr, "EXPIRED")
            if times and max(times) > since:
                out.append({"id": cr, "new_value": row.get("new_value"), "expired_at": max(times)})
        return out


def _ops(unit: Any) -> Any:
    return _MemOps(unit) if isinstance(unit, _InMemoryUnit) else _PgOps(unit)


def _voided(cr_row: Mapping[str, Any]) -> set[str]:
    voided: set[str] = set()
    for edit in (cr_row.get("meta_response") or {}).get("cr_edits") or []:
        voided.update(str(i) for i in edit.get("void_approval_ids") or [])
    return voided


def _counted(cr_row: Mapping[str, Any], signatures: Sequence[Signature]) -> list[Signature]:
    """Approve signatures that still count: an Edit & Approve voids every approve signature written before it."""
    voided = _voided(cr_row)
    return [s for s in signatures if s.decision == "approve" and s.id not in voided]


def _pairs(signatures: Sequence[Signature]) -> list[tuple[str, str]]:
    return [(s.approver_id, s.role) for s in signatures]


def _locked(ops: Any, cr_id: str) -> dict[str, Any]:
    row = ops.lock_cr(cr_id)
    if row is None:
        raise CrApprovalError("not_found")
    return row


def _ids(tenant_id: str, cr_id: str) -> tuple[str, str]:
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    return tenant, cr


def _actor(actor_id: str | None) -> str:
    actor = (actor_id or "").strip()
    if not actor:
        raise CrApprovalError(ROLE_NOT_ALLOWED, "actor_id is required")
    return actor


def _expire_in_unit(unit: Any, cr_id: str) -> Any:
    return transition_in_unit(unit, cr_id=cr_id, from_state=PENDING, to_state="EXPIRED",
                              idempotency_key=f"sla:expire:{cr_id}", actor_id=SLA_ACTOR, reason="approval_sla_expired")


def _snapshot(unit: Any, ops: Any, cr_id: str, *, states: tuple[str, ...], risk: str | None,
              replayed: bool = False, **extra: Any) -> ApprovalResult:
    row = _locked(ops, cr_id)
    counted = _counted(row, ops.approvals(cr_id))
    effective = approval_risk(risk, row.get("risk_level"))
    open_steps = missing_steps(effective, _pairs(counted)) if row["status"] == PENDING else []
    cr = unit.find(cr_id)
    assert cr is not None
    return ApprovalResult(cr, states, tuple(counted), tuple(open_steps), row.get("risk_level"), replayed=replayed, **extra)


def _resolve_params(unit: Any, tenant: str, ctx: Mapping[str, Any], action: Mapping[str, Any],
                    environ: Mapping[str, str] | None) -> Any:
    from ptt_meta.policy_params import resolve_policy_params

    return resolve_policy_params(
        tenant_id=tenant, client_id=ctx.get("client_id"), ad_account_id=ctx.get("ad_account_id"),
        playbook_code=ctx.get("playbook_code") or action.get("playbook_code"),
        documents=list(unit.active_policies()), environ=environ,
    )


def _edit_items(ops: Any, cr_id: str, edits: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(edits, Mapping) or not edits:
        raise ChangeRequestError("edit_empty")
    unknown = sorted(set(edits) - EDIT_FIELDS)
    if unknown:
        raise ChangeRequestError("edit_field_unknown", f"only {sorted(EDIT_FIELDS)} can be edited, not {unknown}")
    object_ids = ops.items(cr_id)
    items = dict(edits.get("items") or {})
    if "new_value" in edits and not items:
        if len(object_ids) != 1:
            raise ChangeRequestError("edit_items_required", "a CR with several items names the items it edits")
        items[object_ids[0]] = edits["new_value"]
    stray = sorted(set(items) - set(object_ids))
    if stray:
        raise ChangeRequestError("edit_object_unknown", f"objects {stray} are not items of this CR")
    return items


def _policy_inputs(unit: Any, row: Mapping[str, Any], cr: str, *, action: Mapping[str, Any],
                   context: Mapping[str, Any] | None, params: Any, edits: Mapping[str, Any] | None,
                   stores: Mapping[str, Any] | None, environ: Mapping[str, str] | None, moment: datetime,
                   tenant: str) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], Any]:
    """(action, ctx, audit, params) for the approve stage. With the D7 flag on, everything is built on the server
    from the locked CR row and its items (plus the edit being applied); the caller's action and params are ignored
    and recorded in the audit. With the D7 flag off, the D6 behaviour is kept unchanged."""
    from ptt_meta import cr_server_inputs as server

    if not server.executor_enabled(environ):
        ctx, audit = server_policy_context(context, cr_row=row, now=moment)
        if environ is not None:
            ctx["environ"] = environ
        if params is None:
            params = _resolve_params(unit, tenant, ctx, action, environ)
        return dict(action), ctx, audit, params
    items = server.cr_items(unit, cr)
    built = server.build_policy_action(row, items, edits=edits)
    ctx, audit = server.build_policy_context(row, items, fresh_facts=context, stores=stores, now=moment, environ=environ)
    audit.update(server.caller_action_audit(action, built) or {})
    if params is not None:
        audit["caller_params_ignored"] = True
    return built, ctx, audit, server.server_params(unit, row, built, environ)


def _sign(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    action: Mapping[str, Any],
    comment: str | None,
    context: Mapping[str, Any] | None,
    params: Any,
    environ: Mapping[str, str] | None,
    now: datetime | None,
    edits: Mapping[str, Any] | None,
    stores: Mapping[str, Any] | None = None,
) -> ApprovalResult:
    from ptt_meta.meta_policy import evaluate_policy
    from ptt_meta.meta_policy_live import evaluation_row

    _require_flags(environ, policy=True)
    tenant, cr = _ids(tenant_id, cr_id)
    actor = _actor(actor_id)
    moment = server_now(now)
    after_commit: CrApprovalError | None = None
    with repo.unit(tenant) as unit:
        ops = _ops(unit)
        row = _locked(ops, cr)
        signatures = ops.approvals(cr)
        mine = [s for s in signatures if s.approver_id == actor]
        if mine:
            if mine[0].decision == "approve" and edits is None and mine[0].id not in _voided(row):
                return _snapshot(unit, ops, cr, states=(row["status"],), risk=row.get("risk_level"), replayed=True)
            raise CrApprovalError(DUPLICATE_APPROVAL, "this person already decided on this ChangeRequest")
        if row["status"] != PENDING:
            raise CrApprovalError("status_conflict", f"CR {cr} is {row['status']}, not {PENDING}")
        deadline = approval_sla_deadline(row, ops.entered_at(cr))
        if is_overdue(deadline, moment):
            _expire_in_unit(unit, cr)
            after_commit = ApprovalSlaExpired(_snapshot(unit, ops, cr, states=("EXPIRED",), risk=row.get("risk_level"),
                                                        deadline=deadline))
        else:
            if actor == str(row.get("submitted_by") or "").strip():
                raise CrApprovalError(SELF_APPROVAL_FORBIDDEN, "the creator of a ChangeRequest does not sign it")
            roles = ops.roles(actor)
            if not any(role in APPROVAL_ROLES for role in roles):
                raise CrApprovalError(ROLE_NOT_ALLOWED, f"roles {roles} never sign a ChangeRequest")
            items = _edit_items(ops, cr, edits) if edits is not None else {}
            policy_action, ctx, audit, params = _policy_inputs(unit, row, cr, action=action, context=context,
                                                               params=params, edits=edits, stores=stores,
                                                               environ=environ, moment=moment, tenant=tenant)
            result = evaluate_policy(policy_action, ctx, stage="approve", params=params, environ=environ, now=moment)
            evaluation_id = unit.record_policy_evaluation(
                evaluation_row(tenant_id=tenant, cr_id=cr, recommendation_id=row.get("recommendation_id"), result=result))
            known = [r for r in (row.get("risk_level"), result.get("risk_level")) if r in _RISK_RANK]
            stored_risk = approval_risk(*known) if known else None
            unit.attach_policy(cr, evaluation_id, stored_risk, result.get("policy_version"))
            decision_code = str(result["decision_code"])
            if result.get("approval_blocked"):
                after_commit = ApprovalBlockedByPolicy(decision_code, result.get("reason_codes") or [], evaluation_id)
            else:
                risk = approval_risk(row.get("risk_level"), result.get("risk_level"))
                counted = [] if edits is not None else _counted(row, signatures)
                role = check_signer(risk=risk, actor_id=actor, submitted_by=row.get("submitted_by"), actor_roles=roles,
                                    signatures=_pairs(counted))
                approval_id = str(uuid.uuid4())
                text = comment
                if edits is not None:
                    ops.apply_edit(cr, edits=edits, items=items, marker={
                        "by": actor, "approval_id": approval_id, "at": moment.isoformat(), "fields": sorted(edits),
                        "void_approval_ids": [s.id for s in signatures if s.decision == "approve"],
                        "previous": {"new_value": row.get("new_value"), "diff": row.get("diff")},
                    })
                    text = EDIT_COMMENT_PREFIX + (comment or "")
                ops.insert_approval({"id": approval_id, "cr_id": cr, "approver_id": actor, "role": role,
                                     "decision": "approve", "comment": text})
                pairs = _pairs(counted) + [(actor, role)]
                open_steps = missing_steps(risk, pairs)
                states: tuple[str, ...] = (PENDING,)
                approvers = None
                if open_steps:
                    approvers = approvers_available(ops.assignments(), risk=risk, submitted_by=row.get("submitted_by"),
                                                    signatures=pairs, excluded=[s.approver_id for s in signatures])
                else:
                    current = PENDING
                    states = ()
                    for target in result["cr_path"]:
                        transition_in_unit(unit, cr_id=cr, from_state=current, to_state=target,
                                           idempotency_key=f"approval:{cr}:{target.lower()}", actor_id=actor,
                                           reason=decision_code)
                        states += (target,)
                        current = target
                    ops.set_approved(cr, actor)
                return _snapshot(unit, ops, cr, states=states, risk=risk, evaluation_id=evaluation_id,
                                 decision_code=decision_code, on_hold=bool(result.get("on_hold")), deadline=deadline,
                                 approvers=approvers, context_audit=audit)
    assert after_commit is not None
    raise after_commit


def approve_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    action: Mapping[str, Any],
    comment: str | None = None,
    context: Mapping[str, Any] | None = None,
    params: Any = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    stores: Mapping[str, Any] | None = None,
) -> ApprovalResult:
    """Sign a PENDING_APPROVAL CR. One transaction: lock the row, check the SLA (overdue -> EXPIRED, committed,
    then ApprovalSlaExpired), check the signer, re-check policy at the approve stage on the server clock and
    record the evaluation (DENY -> no signature, committed, then ApprovalBlockedByPolicy), write the signature,
    and when every step is signed move APPROVED -> SCHEDULED (-> ON_HOLD). The signature count follows the higher
    of the stored and re-checked risk. A second call by the same signer returns the stored outcome (replayed).
    `context` carries fresh server data only. With PTT_META_AGENT_EXECUTOR_ENABLED on (D7) the policy action and
    params are built on the server from the CR (cr_server_inputs) and `action` / `params` are ignored (recorded in
    context_audit); `stores` are the kill switch / breaker / write gate stores the server attaches."""
    return _sign(repo, tenant_id=tenant_id, cr_id=cr_id, actor_id=actor_id, action=action, comment=comment,
                 context=context, params=params, environ=environ, now=now, edits=None, stores=stores)


def edit_and_approve_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    edits: Mapping[str, Any],
    action: Mapping[str, Any],
    comment: str | None = None,
    context: Mapping[str, Any] | None = None,
    params: Any = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    stores: Mapping[str, Any] | None = None,
) -> ApprovalResult:
    """Edit & Approve (FR-8.4): policy is re-checked on the edited `action`; a DENY keeps the CR unchanged. On
    success the edit (new_value / diff / item values) is applied in place, every earlier approve signature is
    voided (listed in meta_response.cr_edits, proposal), and the editor's signature is the first that counts.
    The objects of a CR cannot change; only their target values."""
    return _sign(repo, tenant_id=tenant_id, cr_id=cr_id, actor_id=actor_id, action=action, comment=comment,
                 context=context, params=params, environ=environ, now=now, edits=edits, stores=stores)


def reject_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    reason: str,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
) -> ApprovalResult:
    """Reject with a mandatory reason: a 'reject' row, PENDING_APPROVAL -> REJECTED, object locks released.
    Anyone whose role fits a step of the CR's risk may reject, except its creator (who cancels instead)."""
    _require_flags(environ, policy=False)
    text = (reason or "").strip()
    if not text:
        raise CrApprovalError("reason_required", "a rejection needs a reason")
    tenant, cr = _ids(tenant_id, cr_id)
    actor = _actor(actor_id)
    moment = server_now(now)
    after_commit: CrApprovalError | None = None
    with repo.unit(tenant) as unit:
        ops = _ops(unit)
        row = _locked(ops, cr)
        mine = [s for s in ops.approvals(cr) if s.approver_id == actor]
        if mine:
            if mine[0].decision == "reject":
                return _snapshot(unit, ops, cr, states=(row["status"],), risk=row.get("risk_level"), replayed=True)
            raise CrApprovalError(DUPLICATE_APPROVAL, "this person already decided on this ChangeRequest")
        if row["status"] != PENDING:
            raise CrApprovalError("status_conflict", f"CR {cr} is {row['status']}, not {PENDING}")
        deadline = approval_sla_deadline(row, ops.entered_at(cr))
        if is_overdue(deadline, moment):
            _expire_in_unit(unit, cr)
            after_commit = ApprovalSlaExpired(_snapshot(unit, ops, cr, states=("EXPIRED",), risk=row.get("risk_level"),
                                                        deadline=deadline))
        else:
            if actor == str(row.get("submitted_by") or "").strip():
                raise CrApprovalError(SELF_APPROVAL_FORBIDDEN, "the creator cancels a ChangeRequest instead of rejecting it")
            risk = approval_risk(row.get("risk_level"))
            roles = ops.roles(actor)
            role = next((r for step in approval_steps(risk) for r in step if r in roles), None)
            if role is None:
                raise CrApprovalError(ROLE_NOT_ALLOWED, f"no {risk} step accepts roles {roles}")
            ops.insert_approval({"id": str(uuid.uuid4()), "cr_id": cr, "approver_id": actor, "role": role,
                                 "decision": "reject", "comment": text})
            transition_in_unit(unit, cr_id=cr, from_state=PENDING, to_state="REJECTED",
                               idempotency_key=f"approval:{cr}:rejected", actor_id=actor, reason=text)
            return _snapshot(unit, ops, cr, states=("REJECTED",), risk=risk, deadline=deadline)
    assert after_commit is not None
    raise after_commit


def cancel_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    reason: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> ApprovalResult:
    """The creator or an admin_tenant withdraws a PENDING_APPROVAL CR: PENDING_APPROVAL -> CANCELLED, locks
    released, a workflow step only (no approvals row)."""
    _require_flags(environ, policy=False)
    tenant, cr = _ids(tenant_id, cr_id)
    actor = _actor(actor_id)
    key = f"approval:{cr}:cancelled"
    with repo.unit(tenant) as unit:
        ops = _ops(unit)
        row = _locked(ops, cr)
        if unit.find_step(workflow_id_for(cr), key) is not None:
            return _snapshot(unit, ops, cr, states=(row["status"],), risk=row.get("risk_level"), replayed=True)
        if actor != str(row.get("submitted_by") or "").strip() and ROLE_ADMIN not in ops.roles(actor):
            raise CrApprovalError("cancel_forbidden", "only the creator or an admin_tenant cancels a ChangeRequest")
        if row["status"] != PENDING:
            raise CrApprovalError("status_conflict", f"CR {cr} is {row['status']}, not {PENDING}")
        transition_in_unit(unit, cr_id=cr, from_state=PENDING, to_state="CANCELLED", idempotency_key=key,
                           actor_id=actor, reason=(reason or "").strip() or "cancelled")
        return _snapshot(unit, ops, cr, states=("CANCELLED",), risk=row.get("risk_level"))


def expire_overdue_approvals(
    repo: Any,
    *,
    tenant_id: str,
    now: datetime | None = None,
    limit: int = 100,
    environ: Mapping[str, str] | None = None,
) -> list[ApprovalResult]:
    """PENDING_APPROVAL CRs past their deadline -> EXPIRED (key sla:expire:<cr_id>), locks released, oldest
    deadline first, one transaction per CR. Running it again expires nothing new. Not scheduled by anything in D6."""
    _require_flags(environ, policy=False)
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    moment = server_now(now)
    with repo.unit(tenant) as unit:
        candidates = _ops(unit).pending()
    due = sorted(
        (deadline, str(c["id"])) for c in candidates
        for deadline in [approval_sla_deadline(c, c.get("entered_at"))] if is_overdue(deadline, moment)
    )[: max(0, limit)]
    out: list[ApprovalResult] = []
    for deadline, cr in due:
        with repo.unit(tenant) as unit:
            ops = _ops(unit)
            row = ops.lock_cr(cr)
            if row is None or row["status"] != PENDING:
                continue
            current = approval_sla_deadline(row, ops.entered_at(cr))
            if not is_overdue(current, moment):
                continue
            _expire_in_unit(unit, cr)
            out.append(_snapshot(unit, ops, cr, states=("EXPIRED",), risk=row.get("risk_level"), deadline=current))
    return out


def recently_expired_identical(
    repo: Any,
    *,
    tenant_id: str,
    object_level: str,
    object_id: str,
    action: str,
    new_value: Any = None,
    compare_value: bool = True,
    conditions_clearly_worse: bool = False,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Spec 3.8: an identical CR (same tenant, object, action and, when compare_value, target value) that EXPIRED
    within RECREATE_WINDOW blocks the agent from recreating it, unless the trigger is clearly worse (the caller
    decides and passes conditions_clearly_worse). Read only; create_change_request does not call it in D6."""
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    since = server_now(now) - RECREATE_WINDOW
    with repo.unit(tenant) as unit:
        rows = _ops(unit).recently_expired(object_level=object_level, object_id=object_id, action=action, since=since)
    wanted = canonical_json(_json_value(new_value))
    matches = sorted(str(r["id"]) for r in rows if not compare_value or canonical_json(r.get("new_value")) == wanted)
    return {"blocked": bool(matches) and not conditions_clearly_worse, "cr_ids": matches,
            "overridden": bool(matches) and conditions_clearly_worse}
