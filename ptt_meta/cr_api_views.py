"""Read models for the GĐ3 D13 API. One unit (memory or Postgres, legacy RLS GUCs set) per call.

Columns are listed one by one: no credential_ref, no token, no encrypted blob. meta_response goes through
cr_server_inputs.scrub and only its public keys are returned.
"""
from __future__ import annotations

import re
from dataclasses import asdict, is_dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any, Iterable, Mapping, Sequence

from ptt_meta.change_requests import _InMemoryUnit
from ptt_meta.cr_server_inputs import legacy_rls, scrub

LIST_COLUMNS = ("id", "client_id", "status", "risk_level", "source", "action", "change_type", "object_level",
                "external_object_id", "external_account_id", "old_value", "new_value", "currency", "execute_after",
                "expires_at", "undo_until", "executed_at", "verification_status", "parent_cr_id", "autonomy_level",
                "submitted_by", "created_at", "updated_at")
DETAIL_COLUMNS = LIST_COLUMNS + ("diff", "account_timezone", "execution_error", "policy_version", "meta_response")
META_RESPONSE_KEYS = ("rollback", "autonomy", "kill_switch_halt", "execution", "verification", "cr_edits")
PORTAL_STATES = ("SUCCESS", "PARTIAL", "MONITORING", "VERIFIED", "ROLLED_BACK")
PORTAL_COLUMNS = ("id", "status", "source", "action", "object_level", "old_value", "new_value", "currency",
                  "executed_at", "parent_cr_id")
GD3_AUDIT_PREFIXES = ("gd3_api.", "change_request", "cr.", "approval", "kill_switch", "breaker", "circuit_breaker", "autonomy",
                      "playbook", "token_vault", "gateway.", "rollback", "executor", "policy")
DECRYPT_ACTIONS = ("token_vault.decrypt", "gateway.decrypt")
CURSOR_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T[0-9:.+\-Z]+)\|([0-9a-fA-F-]{36})$")
DEFAULT_LIMIT = 50
MAX_LIMIT = 200


def jsonable(value: Any) -> Any:
    if is_dataclass(value) and not isinstance(value, type):
        return jsonable(asdict(value))
    if isinstance(value, datetime):
        return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, Mapping):
        return {str(k): jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        items = [jsonable(v) for v in value]
        return sorted(items, key=str) if isinstance(value, (set, frozenset)) else items
    return value


def _memory(unit: Any) -> bool:
    return isinstance(unit, _InMemoryUnit)


def _dict_rows(cur: Any) -> list[dict[str, Any]]:
    names = [c[0] for c in cur.description]
    return [dict(zip(names, row)) for row in cur.fetchall()]


def _pick(row: Mapping[str, Any], columns: Sequence[str]) -> dict[str, Any]:
    out = {c: row.get(c) for c in columns}
    if "meta_response" in out:
        raw = scrub(out["meta_response"] or {})
        out["meta_response"] = {k: raw[k] for k in META_RESPONSE_KEYS if isinstance(raw, Mapping) and k in raw}
    return jsonable(out)


def _sql_columns(columns: Sequence[str]) -> str:
    casts = {"id", "client_id", "parent_cr_id"}
    return ", ".join(f"{c}::text AS {c}" if c in casts else c for c in columns)


def parse_cursor(raw: str | None) -> tuple[datetime, str] | None:
    if not raw:
        return None
    m = CURSOR_RE.fullmatch(raw.strip())
    if not m:
        raise ValueError("cursor_invalid")
    stamp = datetime.fromisoformat(m.group(1).replace("Z", "+00:00"))
    return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)), m.group(2).lower()


def _cursor_of(row: Mapping[str, Any]) -> str:
    stamp = row["created_at"]
    if isinstance(stamp, str):
        stamp = datetime.fromisoformat(stamp)
    stamp = stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
    return f"{stamp.astimezone(timezone.utc).isoformat()}|{row['id']}"


def list_crs(unit: Any, *, filters: Mapping[str, Any], client_ids: Iterable[str] | None, cursor: str | None,
             limit: int, columns: Sequence[str] = LIST_COLUMNS, states: Sequence[str] | None = None
             ) -> dict[str, Any]:
    """Newest first, keyset on (created_at, id). client_ids None = whole tenant."""
    after = parse_cursor(cursor)
    scope = None if client_ids is None else sorted(set(client_ids))
    if scope is not None and not scope:
        return {"rows": [], "next_cursor": None}
    if _memory(unit):
        rows = [dict(r) for (t, _), r in unit.store.rows.items() if t == unit.tenant]
        for key in ("status", "client_id", "risk_level", "source", "external_account_id"):
            if filters.get(key):
                rows = [r for r in rows if str(r.get(key) or "") == str(filters[key])]
        if scope is not None:
            rows = [r for r in rows if str(r.get("client_id")) in scope]
        if states:
            rows = [r for r in rows if r.get("status") in states]
        for r in rows:
            r.setdefault("created_at", datetime(1970, 1, 1, tzinfo=timezone.utc))
        rows.sort(key=lambda r: (_cursor_of(r).split("|")[0], str(r["id"])), reverse=True)
        if after is not None:
            mark = (after[0].astimezone(timezone.utc).isoformat(), after[1])
            rows = [r for r in rows if (_cursor_of(r).split("|")[0], str(r["id"])) < mark]
        page = rows[: limit + 1]
    else:
        legacy_rls(unit.cur, unit.tenant)
        where = ["tenant_id = %(tenant_id)s"]
        params: dict[str, Any] = {"tenant_id": unit.tenant, "limit": limit + 1}
        for key in ("status", "risk_level", "source", "external_account_id"):
            if filters.get(key):
                where.append(f"{key} = %({key})s")
                params[key] = filters[key]
        if filters.get("client_id"):
            where.append("client_id = %(client_id)s::uuid")
            params["client_id"] = filters["client_id"]
        if scope is not None:
            where.append("client_id = ANY(%(scope)s::uuid[])")
            params["scope"] = scope
        if states:
            where.append("status = ANY(%(states)s)")
            params["states"] = list(states)
        if after is not None:
            where.append("(created_at, id) < (%(after_at)s, %(after_id)s::uuid)")
            params.update(after_at=after[0], after_id=after[1])
        keyset = tuple(columns) + tuple(c for c in ("created_at", "id") if c not in columns)
        unit.cur.execute(
            f"SELECT {_sql_columns(keyset)} FROM campaign_write_requests WHERE {' AND '.join(where)} "
            "ORDER BY created_at DESC, id DESC LIMIT %(limit)s", params)
        page = _dict_rows(unit.cur)
    more = len(page) > limit
    page = page[:limit]
    return {"rows": [_pick(r, columns) for r in page], "next_cursor": _cursor_of(page[-1]) if more and page else None}


def cr_row(unit: Any, cr_id: str, columns: Sequence[str] = DETAIL_COLUMNS) -> dict[str, Any] | None:
    if _memory(unit):
        row = unit.store.rows.get((unit.tenant, cr_id))
        return dict(row) if row else None
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(f"SELECT {_sql_columns(columns)} FROM campaign_write_requests "
                     "WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s::uuid", {"tenant_id": unit.tenant, "cr_id": cr_id})
    rows = _dict_rows(unit.cur)
    return rows[0] if rows else None


def cr_detail(unit: Any, row: Mapping[str, Any], *, now: datetime) -> dict[str, Any]:
    from ptt_meta.cr_approvals import _counted, _ops, _pairs, approvers_available, missing_steps
    from ptt_meta.cr_server_inputs import cr_items

    cr_id = str(row["id"])
    ops = _ops(unit)
    signatures = ops.approvals(cr_id)
    items = [{"id": i.get("id"), "object_id": i.get("object_id"), "old_value": i.get("old_value"),
              "new_value": i.get("new_value"), "status": i.get("status")} for i in cr_items(unit, cr_id)]
    pairs = _pairs(_counted(row, signatures))
    detail = _pick(row, DETAIL_COLUMNS)
    undo_until = row.get("undo_until")
    if isinstance(undo_until, str):
        undo_until = datetime.fromisoformat(undo_until)
    pending = row.get("status") == "PENDING_APPROVAL"
    detail.update({
        "items": jsonable(items),
        "signatures": [jsonable({"approver_id": s.approver_id, "role": s.role, "decision": s.decision,
                                 "comment": s.comment, "decided_at": s.decided_at}) for s in signatures],
        "missing_steps": [list(s) for s in missing_steps(row.get("risk_level"), pairs)] if pending else [],
        "approvers": jsonable(approvers_available(ops.assignments(), risk=row.get("risk_level"),
                                                  submitted_by=row.get("submitted_by"), signatures=pairs))
        if pending else None,
        "undo_open": bool(undo_until and undo_until > now),
        "rollback_waits_for_person": bool(row.get("source") == "rollback" and pending),
    })
    return detail


def kill_switch_rows(unit: Any, store: Any = None) -> list[dict[str, Any]]:
    if _memory(unit) or not hasattr(unit, "cur"):
        rows = [s for s in getattr(store, "switches", []) if s.tenant_id == unit.tenant and s.active and s.level != "K0"]
        return [jsonable({"level": s.level, "scope_id": s.scope_id, "reason": s.reason, "actor": s.actor,
                          "activated_at": s.activated_at}) for s in rows]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute("""SELECT level, scope_id, reason, actor, activated_at FROM meta_kill_switches
                        WHERE tenant_id = %(tenant_id)s AND active AND level <> 'K0' ORDER BY level, created_at, id""",
                     {"tenant_id": unit.tenant})
    return jsonable(_dict_rows(unit.cur))


def k0_row_active(unit: Any) -> bool:
    if _memory(unit):
        return False
    from ptt_meta.kill_switches import K0_ACTIVE_SQL

    unit.cur.execute(K0_ACTIVE_SQL)
    row = unit.cur.fetchone()
    return bool(row and row[0])


def audit_rows(unit: Any, *, action: str | Sequence[str] | None, object_ref: str | None, before_seq: int | None,
               limit: int, prefixes: Sequence[str] = GD3_AUDIT_PREFIXES) -> dict[str, Any]:
    if _memory(unit):
        return {"rows": [], "next_cursor": None}
    legacy_rls(unit.cur, unit.tenant)
    where = ["tenant_id = %(tenant_id)s", "action LIKE ANY(%(prefixes)s)"]
    params: dict[str, Any] = {"tenant_id": unit.tenant, "limit": limit + 1, "prefixes": [p + "%" for p in prefixes]}
    if action:
        where.append("action = ANY(%(actions)s)")
        params["actions"] = [action] if isinstance(action, str) else list(action)
    if object_ref:
        where.append("object_ref = %(object_ref)s")
        params["object_ref"] = object_ref
    if before_seq is not None:
        where.append("seq < %(before)s")
        params["before"] = before_seq
    unit.cur.execute(f"""SELECT seq, actor, action, object_ref, before_state, after_state, request_id, created_at
                         FROM meta_agent_audit_log WHERE {' AND '.join(where)} ORDER BY seq DESC LIMIT %(limit)s""",
                     params)
    rows = _dict_rows(unit.cur)
    more = len(rows) > limit
    rows = rows[:limit]
    return {"rows": jsonable([{**r, "before_state": scrub(r["before_state"]), "after_state": scrub(r["after_state"])}
                              for r in rows]),
            "next_cursor": str(rows[-1]["seq"]) if more and rows else None}


def token_rows(unit: Any, client_ids: Iterable[str] | None) -> list[dict[str, Any]]:
    """Write-token metadata only: never credential_ref, access_token_encrypted or meta."""
    from ptt_meta.token_vault import classify_token_scopes

    if _memory(unit):
        return []
    legacy_rls(unit.cur, unit.tenant)
    params: dict[str, Any] = {"tenant_id": unit.tenant}
    scope = ""
    if client_ids is not None:
        scope = " AND client_id = ANY(%(scope)s::uuid[])"
        params["scope"] = sorted(set(client_ids))
    unit.cur.execute(f"""SELECT client_id::text AS client_id, external_account_id, display_name, status, token_scopes,
                                token_status, token_expires_at, last_token_refresh_at,
                                (access_token_encrypted IS NOT NULL) AS has_encrypted_token
                         FROM client_channel_accounts
                         WHERE tenant_id = %(tenant_id)s AND channel = 'meta'{scope}
                         ORDER BY client_id, external_account_id""", params)
    out = []
    for r in _dict_rows(unit.cur):
        scopes = list(r.get("token_scopes") or [])
        out.append({**r, "token_scopes": scopes, "scope_class": classify_token_scopes(scopes)})
    return jsonable(out)
