"""GĐ3 D10: the server-side autonomy grant the live Policy Engine reads (no imports, no I/O, no model).

Only autonomy_promotion.resolve_grant builds it, from the promotion ledger read inside the CR transaction. A caller's
context never carries it: change_requests.run_policy_check drops it and cr_server_inputs lists it in
FORBIDDEN_FACT_KEYS, so a caller's autonomy_level can only ever lower the level.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

GRANT_CTX_KEY = "_autonomy_grant"
LEVELS = ("L0", "L1", "L2", "L3")
RANK = {level: n for n, level in enumerate(LEVELS)}


@dataclass(frozen=True)
class AutonomyGrant:
    tenant_id: str
    client_id: str | None
    ad_account_id: str | None
    action_type: str
    level: str
    playbook_code: str | None = None
    record_id: str | None = None
    reasons: tuple[str, ...] = ()

    def as_dict(self) -> dict[str, Any]:
        return {"level": self.level, "action_type": self.action_type, "playbook_code": self.playbook_code,
                "record_id": self.record_id, "reasons": list(self.reasons)}


def lower(left: str, right: str) -> str:
    if left not in RANK or right not in RANK:
        return "L0"
    return left if RANK[left] <= RANK[right] else right


def granted_level(ctx: Mapping[str, Any], action: Mapping[str, Any]) -> str:
    """Level the grant in ctx allows for this action: L1 when there is none or it was built for another tenant,
    ad account or action type."""
    grant = ctx.get(GRANT_CTX_KEY)
    if not isinstance(grant, AutonomyGrant) or grant.level not in RANK:
        return "L1"
    if grant.tenant_id != str(ctx.get("tenant_id") or ""):
        return "L1"
    if (grant.ad_account_id or "") != str(ctx.get("ad_account_id") or ""):
        return "L1"
    if grant.action_type != str(action.get("code") or ""):
        return "L1"
    return grant.level
