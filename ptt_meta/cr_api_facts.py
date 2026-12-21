"""GĐ3 D11 A1: server-side facts for the cr_api approve / edit-approve / rollback policy check (report D14 §5.3).

Every value comes from the signed identity or from the database of the caller's tenant, read in its own tenant
transaction at request time; nothing comes from the request body, the query or a header:
- caps: from the signer's roles in tenant_role_assignments (DECIDE roles -> meta_agent_rec:decide). Caps sent by
  Nest, if any, are never read.
- in_client_scope: the signed client scope (computed by Nest from the database) is tenant-wide or holds the CR's
  client; case-insensitive; a missing client or an empty scope is False.
- data_age_minutes: minutes since the newest meta_entity_snapshots row of the CR's client and ad account (same rule
  as agent_loop.materialize_inputs), on the server clock; no snapshot -> None (the policy then fails closed for
  agent / playbook CRs with E_STALE_DATA).
Other approve-stage facts (learning, cooldown, pins, 24h history) have no server source here yet and stay absent so
the policy keeps failing closed on them.
No LLM, no network.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Iterable, Mapping

from ptt_meta.cr_api_signature import TENANT_WIDE_SCOPE

DECIDE_CAP = "meta_agent_rec:decide"
DECIDE_ROLES = frozenset({"admin_tenant", "approver", "media_buyer"})

NEWEST_SNAPSHOT_SQL = """
SELECT MAX(captured_at) FROM meta_entity_snapshots
WHERE tenant_id = %(tenant_id)s::uuid
  AND COALESCE(body->>'client_id', '') = %(client_id)s
  AND COALESCE(body->>'ad_account_id', '') = %(ad_account_id)s
  AND captured_at <= %(now)s
"""


def caps_for_roles(roles: Iterable[str]) -> list[str]:
    return [DECIDE_CAP] if set(roles) & DECIDE_ROLES else []


def in_client_scope(client_scope: Any, client_id: Any) -> bool:
    client = str(client_id or "").strip().lower()
    if not client:
        return False
    if client_scope == TENANT_WIDE_SCOPE:
        return True
    if not client_scope or isinstance(client_scope, str):
        return False
    return client in {str(c).strip().lower() for c in client_scope}


def newest_snapshot_age(unit: Any, row: Mapping[str, Any], now: datetime) -> float | None:
    """Minutes since the newest snapshot of the CR's client and ad account; None without one (or on memory units)."""
    cur = getattr(unit, "cur", None)
    client = str(row.get("client_id") or "")
    account = str(row.get("external_account_id") or "")
    if cur is None or not client or not account:
        return None
    cur.execute(NEWEST_SNAPSHOT_SQL, {"tenant_id": unit.tenant, "client_id": client, "ad_account_id": account,
                                      "now": now})
    found = cur.fetchone()
    stamp = found[0] if found else None
    if not isinstance(stamp, datetime):
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return max(0.0, (now - stamp).total_seconds() / 60)


def server_facts(unit: Any, row: Mapping[str, Any], *, actor: str, client_scope: Any, now: datetime) -> dict[str, Any]:
    """Facts for one CR and one signer, read inside `unit` (a tenant transaction of the caller's tenant)."""
    from ptt_meta.cr_approvals import _ops

    roles = _ops(unit).roles(actor)
    out = {
        "caps": caps_for_roles(roles),
        "in_client_scope": in_client_scope(client_scope, row.get("client_id")),
        "data_age_minutes": newest_snapshot_age(unit, row, now),
    }
    if str(row.get("action") or "") == "create_draft":
        from ptt_meta.draft_campaigns import stored_preflight

        out["preflight"] = stored_preflight(row)
    return out


def cr_api_facts(call: Any, row: Mapping[str, Any]) -> dict[str, Any]:
    """Deps.server_facts for cr_api: identity from the signed headers (call.who), everything else from the DB."""
    who = call.who
    with call.deps.repo.unit(who.tenant) as unit:
        return server_facts(unit, row, actor=who.actor, client_scope=who.client_scope, now=call.now)
