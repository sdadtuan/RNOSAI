"""GĐ3 D6: ChangeRequest approval behind PTT_META_AGENT_CR_APPROVAL_ENABLED (default OFF).

Who may sign is decided by the role_code a tenant assigned in tenant_role_assignments (spec v2.6 D6,
FR-8.3), read from the database for the acting user. Roles passed by a caller are never trusted.
One person signs one step; the creator of a CR never signs it.

Nothing here writes to Meta, calls an LLM or opens a network connection.
The TypeScript twin of the role matrix is services/ptt-crm-api/src/meta-intelligence/meta-cr-approval.util.ts.
"""
from __future__ import annotations

from itertools import permutations
from typing import Any, Iterable, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.change_requests import ChangeRequestError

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
) -> dict[str, Any]:
    """FR-8.10: can the open steps still be signed by distinct people who are not the creator and have not
    signed yet? When not, notify_admin_tenant is True with the admin user_refs to tell (delivery is D13)."""
    rows = list(assignments)
    signed = {approver for approver, _ in signatures}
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
