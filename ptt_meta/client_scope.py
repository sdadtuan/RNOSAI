"""Client scope for Meta agent reads: the session tenant first, then the assignment.

staff_user_clients has no tenant_id (docs/specs/2026-08-07-postgresql-ddl-staff-user-clients.sql).
A row there only says who looks after a client. It does not prove the client
belongs to the tenant of the session. Every check here joins clients.tenant_id
to the session tenant. If staff_users carries a tenant_id column, the staff user
must match the session tenant as well.

Any doubt denies: no connection, a value that is not a uuid, a missing table or
column, or a database error. Nothing here writes.
"""
from __future__ import annotations

from typing import Any
from uuid import UUID

from ptt_meta.tenant_scope import apply_connection_scope, tenant_context


def _uuid(value: Any) -> str | None:
    try:
        return str(UUID(str(value).strip()))
    except (ValueError, AttributeError):
        return None


def _has_table(cur: Any, name: str) -> bool:
    cur.execute("SELECT to_regclass(%s)", (f"public.{name}",))
    return cur.fetchone()[0] is not None


def _has_column(cur: Any, table: str, column: str) -> bool:
    cur.execute(
        """
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = %s AND column_name = %s
        """,
        (table, column),
    )
    return cur.fetchone() is not None


def _fail_closed(conn: Any) -> bool:
    """A failed statement would poison an open transaction. Clear it, then deny."""
    try:
        conn.rollback()
    except Exception:
        pass
    return False


def client_in_tenant(conn: Any | None, tenant_id: str, client_id: str) -> bool:
    """True only when clients.tenant_id equals the session tenant."""
    tenant = _uuid(tenant_id)
    client = _uuid(client_id)
    if conn is None or tenant is None or client is None:
        return False
    try:
        with tenant_context(tenant):
            apply_connection_scope(conn)
        with conn.cursor() as cur:
            if not _has_table(cur, "clients") or not _has_column(cur, "clients", "tenant_id"):
                return False
            cur.execute(
                "SELECT 1 FROM clients WHERE id = %s::uuid AND tenant_id = %s::uuid",
                (client, tenant),
            )
            return cur.fetchone() is not None
    except Exception:
        return _fail_closed(conn)


def staff_assigned(conn: Any | None, tenant_id: str, actor_id: str, client_id: str) -> bool:
    """True only for an assignment row whose client is in the session tenant."""
    tenant = _uuid(tenant_id)
    actor = _uuid(actor_id)
    client = _uuid(client_id)
    if conn is None or tenant is None or actor is None or client is None:
        return False
    try:
        with tenant_context(tenant):
            apply_connection_scope(conn)
        with conn.cursor() as cur:
            if not _has_table(cur, "staff_user_clients"):
                return False
            if not _has_table(cur, "clients") or not _has_column(cur, "clients", "tenant_id"):
                return False
            staff_tenant = _has_table(cur, "staff_users") and _has_column(cur, "staff_users", "tenant_id")
            sql = """
                SELECT 1
                FROM staff_user_clients suc
                JOIN clients c ON c.id = suc.client_id
            """
            params: list[Any] = []
            if staff_tenant:
                sql += " JOIN staff_users su ON su.id = suc.user_id"
            sql += " WHERE suc.user_id = %s::uuid AND suc.client_id = %s::uuid AND c.tenant_id = %s::uuid"
            params += [actor, client, tenant]
            if staff_tenant:
                sql += " AND su.tenant_id = %s::uuid"
                params.append(tenant)
            cur.execute(sql, tuple(params))
            return cur.fetchone() is not None
    except Exception:
        return _fail_closed(conn)
