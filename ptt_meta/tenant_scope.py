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
