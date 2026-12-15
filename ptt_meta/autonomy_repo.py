"""Read and write autonomy rows through the tenant session.

The SQL filters tenant_id from the session, and the connection also sets the
RLS guard. A failed read is unknown for pins and L0 for the autonomy level.
"""
from __future__ import annotations

from typing import Any
from uuid import uuid4

from ptt_meta.autonomy import PinState
from ptt_meta.tenant_scope import apply_connection_scope, current_tenant_id, tenant_context


def load_pins(conn: Any, *, client_id: str | None) -> PinState:
    tenant = current_tenant_id()
    if not tenant or not client_id:
        return PinState("unknown", frozenset(), "pin_state_unknown")
    try:
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT object_id
                FROM meta_object_pins
                WHERE tenant_id = %s::uuid
                  AND client_id = %s::uuid
                  AND (until_at IS NULL OR until_at > NOW())
                """,
                (tenant, client_id),
            )
            found = frozenset(str(row[0]) for row in cur.fetchall())
        return PinState("known", found, None)
    except Exception:
        return PinState("unknown", frozenset(), "pin_state_unknown")


def load_level(conn: Any, *, client_id: str, ad_account_id: str) -> str:
    tenant = current_tenant_id()
    if not tenant or not client_id:
        return "L0"
    try:
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT level
                FROM meta_autonomy_settings
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND ad_account_id = %s
                ORDER BY created_at DESC
                LIMIT 1
                """,
                (tenant, client_id, ad_account_id),
            )
            row = cur.fetchone()
        if not row or row[0] not in {"L0", "L1"}:
            return "L0"
        return str(row[0])
    except Exception:
        return "L0"


def insert_pin(conn: Any, *, client_id: str, object_id: str, actor_id: str) -> bool:
    tenant = current_tenant_id()
    if not tenant or not client_id:
        return False
    with tenant_context(tenant):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_object_pins (id, tenant_id, client_id, object_id, actor_id)
                VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s)
                """,
                (str(uuid4()), tenant, client_id, object_id, actor_id),
            )
    return True
