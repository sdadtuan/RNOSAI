"""Tenant scope for Meta tables (T0.9, FR-T.2, AC-15).

The session setting app.meta_tenant_rls is 'on' only when
PTT_META_AGENT_TENANT_RLS_ENABLED is on. RLS policies treat any other value
as pass-through. app.tenant_id comes from this process context, not from a
request parameter.

Table owners bypass RLS unless FORCE ROW LEVEL SECURITY is set. The B3
migration forces it. Superusers still bypass RLS; the app role must not be a
superuser.
"""
from __future__ import annotations

import re
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterator

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit

TENANT_RLS_FLAG = "PTT_META_AGENT_TENANT_RLS_ENABLED"
_tenant_id: ContextVar[str | None] = ContextVar("ptt_meta_tenant_id", default=None)


class TenantScopeDenied(Exception):
    def __init__(self) -> None:
        super().__init__("tenant_scope_denied")
        self.code = "tenant_scope_denied"


def tenant_rls_enabled() -> bool:
    return flag_enabled(TENANT_RLS_FLAG)


def current_tenant_id() -> str | None:
    value = _tenant_id.get()
    if value is None:
        return None
    text = value.strip()
    return text or None


@contextmanager
def tenant_context(tenant_id: str) -> Iterator[None]:
    token = _tenant_id.set(tenant_id.strip())
    try:
        yield
    finally:
        _tenant_id.reset(token)


def apply_connection_scope(conn: Any) -> None:
    """Session GUCs. is_local false so a later commit on this connection keeps them."""
    enabled = "on" if tenant_rls_enabled() else "off"
    tenant = current_tenant_id() or ""
    with conn.cursor() as cur:
        cur.execute("SELECT set_config('app.meta_tenant_rls', %s, false)", (enabled,))
        cur.execute("SELECT set_config('app.tenant_id', %s, false)", (tenant,))


def app_tenant_predicate(column: str) -> tuple[str, list[Any]]:
    """Application-layer filter. Empty when the flag is off, so old SQL stays the same."""
    if not tenant_rls_enabled():
        return "", []
    tenant = current_tenant_id()
    if not tenant:
        return " AND FALSE", []
    return f" AND {column} = %s::uuid", [tenant]


_TAIL_WORDS = ("GROUP BY", "ORDER BY", "HAVING", "LIMIT", "RETURNING", "ON CONFLICT", "FOR UPDATE")


def _depth0_index(sql: str, words: tuple[str, ...]) -> int | None:
    """Index of the first depth-0 keyword, or None."""
    depth = 0
    in_single = False
    i = 0
    upper = sql.upper()
    length = len(sql)
    while i < length:
        ch = sql[i]
        if ch == "'" and not in_single:
            in_single = True
            i += 1
            continue
        if in_single:
            if ch == "'" and i + 1 < length and sql[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0:
            for word in words:
                if upper.startswith(word, i):
                    before = sql[i - 1] if i else " "
                    after_i = i + len(word)
                    after = sql[after_i] if after_i < length else " "
                    if not before.isalnum() and before != "_" and not after.isalnum() and after != "_":
                        return i
        i += 1
    return None


def bind_tenant(sql: str, params: Any, columns: list[str]) -> tuple[str, list[Any]]:
    """Add tenant predicates. Flag off returns the original SQL and parameters."""
    bound = list(params or [])
    if not tenant_rls_enabled():
        return sql, bound
    pieces: list[str] = []
    for column in columns:
        text, extra = app_tenant_predicate(column)
        if text:
            pieces.append(text)
            bound.extend(extra)
    if not pieces:
        return sql, bound
    addition = "".join(pieces)
    insert_at = _depth0_index(sql, _TAIL_WORDS)
    head = sql if insert_at is None else sql[:insert_at]
    if _depth0_index(head, ("WHERE",)) is None:
        addition = " WHERE TRUE" + addition
    placeholder_count = len(re.findall(r"%\([^)]+\)s|(?<!%)%s", head))
    extras = bound[len(list(params or [])) :]
    head_params = list(params or [])
    merged = head_params[:placeholder_count] + extras + head_params[placeholder_count:]
    if insert_at is None:
        return sql.rstrip() + addition, merged
    return sql[:insert_at] + addition + " " + sql[insert_at:], merged


def tenant_insert_sql() -> tuple[str, str, list[Any]]:
    """Extra INSERT column. Empty when the flag is off, so old INSERT text stays valid."""
    if not tenant_rls_enabled():
        return "", "", []
    tenant = current_tenant_id()
    if not tenant:
        raise TenantScopeDenied()
    return ", tenant_id", ", %s::uuid", [tenant]


@contextmanager
def job_tenant_scope(payload: Any) -> Iterator[None]:
    """Set the job's tenant from its payload, else the configured platform tenant."""
    data = payload if isinstance(payload, dict) else {}
    explicit = str(data.get("tenant_id") or "").strip()
    import os

    fallback = os.environ.get("PTT_META_AGENT_DEFAULT_TENANT_ID", "").strip()
    tenant = explicit or (fallback if tenant_rls_enabled() else "")
    if tenant:
        with tenant_context(tenant):
            yield
        return
    yield


def job_list_meta_alert_ids(cursor: Any) -> list[str]:
    clause, params = app_tenant_predicate("tenant_id")
    cursor.execute(
        f"SELECT id::text FROM meta_alerts WHERE channel = 'meta'{clause}",
        params,
    )
    return [str(row[0]) for row in cursor.fetchall()]


def job_insert_meta_alert(cursor: Any, *, alert_id: str, tenant_id: str) -> None:
    if tenant_rls_enabled():
        current = current_tenant_id()
        if not current or current != tenant_id:
            record_audit(
                AuditEvent(
                    action="tenant_scope.deny_write",
                    actor="meta_tenant_job",
                    object_ref="meta_alerts",
                    after={"error": "tenant_scope_denied"},
                )
            )
            raise TenantScopeDenied()
    cursor.execute(
        """
        INSERT INTO meta_alerts (id, channel, tenant_id)
        VALUES (%s::uuid, 'meta', %s::uuid)
        """,
        (alert_id, tenant_id),
    )
