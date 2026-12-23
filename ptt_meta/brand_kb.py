"""Brand kit and knowledge base rows. No content generation and no Meta calls."""
from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

from ptt_meta.agent_flags import flag_enabled

BRAND_KB_FLAG = "PTT_META_AGENT_BRAND_KB_ENABLED"
APPROVE_CAP = "kb_source:approve"
DRAFT = "nháp"
APPROVED = "đã duyệt"
EXPIRED = "hết hạn"
REVOKED = "thu hồi"


def brand_kb_enabled() -> bool:
    return flag_enabled(BRAND_KB_FLAG)


def _id() -> str:
    return str(uuid.uuid4())


def create_brand_kit(conn: Any, *, tenant_id: str, client_id: str, voice: str, version: int = 1) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO brand_kits (id, tenant_id, client_id, version, voice)
            VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s)
            """,
            (row_id, tenant_id, client_id, version, voice),
        )
    return row_id


def create_source(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    title: str,
    file_ref: str,
    provided_by: str,
    valid_from: date,
    valid_to: date,
) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO kb_sources (
                id, tenant_id, client_id, title, file_ref, provided_by,
                valid_from, valid_to, status
            ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s)
            """,
            (row_id, tenant_id, client_id, title, file_ref, provided_by, valid_from, valid_to, DRAFT),
        )
    return row_id


def add_claim(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    source_id: str,
    claim_type: str,
    text: str,
    valid_from: date,
    valid_to: date,
    value_num: float | None = None,
    unit: str | None = None,
    currency: str | None = None,
) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO kb_claims (
                id, tenant_id, client_id, kb_source_id, claim_type, text,
                value_num, unit, currency, valid_from, valid_to
            ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s)
            """,
            (row_id, tenant_id, client_id, source_id, claim_type, text, value_num, unit, currency, valid_from, valid_to),
        )
    return row_id


def portal_list_sources(conn: Any, *, tenant_id: str, client_id: str | None) -> dict[str, Any]:
    """Portal sessions must name their client. An empty client does not see the tenant."""
    if not client_id:
        return {"ok": False, "error": "client_id_required", "titles": []}
    with conn.cursor() as cur:
        cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
        cur.execute("SELECT set_config('app.tenant_id', %s, false)", (tenant_id,))
        cur.execute("SELECT set_config('app.client_id', %s, false)", (client_id,))
        cur.execute("SELECT title FROM kb_sources ORDER BY title")
        titles = [str(row[0]) for row in cur.fetchall()]
    return {"ok": True, "titles": titles}


def portal_approve_source(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str | None,
    source_id: str,
    approver_id: str,
    caps: list[str],
) -> dict[str, Any]:
    if not client_id:
        return {"ok": False, "error": "client_id_required"}
    with conn.cursor() as cur:
        cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
        cur.execute("SELECT set_config('app.tenant_id', %s, false)", (tenant_id,))
        cur.execute("SELECT set_config('app.client_id', %s, false)", (client_id,))
        cur.execute("SELECT client_id::text, provided_by FROM kb_sources WHERE id = %s::uuid", (source_id,))
        row = cur.fetchone()
    if not row:
        return {"ok": False, "error": "not_found"}
    if str(row[0]) != client_id:
        return {"ok": False, "error": "client_scope_denied"}
    return approve_source(
        conn,
        source_id=source_id,
        approver_id=approver_id,
        caps=caps,
        session_tenant=tenant_id,
        resource_tenant=tenant_id,
    )


def approve_source(
    conn: Any,
    *,
    source_id: str,
    approver_id: str,
    caps: list[str],
    session_tenant: str,
    resource_tenant: str,
) -> dict[str, Any]:
    if not brand_kb_enabled():
        return {"ok": False, "error": "brand_kb_disabled"}
    if session_tenant != resource_tenant:
        return {"ok": False, "error": "tenant_scope_denied"}
    if APPROVE_CAP not in caps:
        return {"ok": False, "error": "role_denied"}
    with conn.cursor() as cur:
        cur.execute("SELECT provided_by, status FROM kb_sources WHERE id = %s::uuid", (source_id,))
        row = cur.fetchone()
        if not row:
            return {"ok": False, "error": "not_found"}
        if str(row[0]) == approver_id:
            return {"ok": False, "error": "creator_cannot_approve"}
        cur.execute(
            """
            UPDATE kb_sources
            SET status = %s, approved_by = %s, approved_at = NOW()
            WHERE id = %s::uuid
            """,
            (APPROVED, approver_id, source_id),
        )
    return {"ok": True, "status": APPROVED}


def get_kb_claims(conn: Any, *, client_id: str, as_of: date, tenant_id: str | None = None) -> list[dict[str, Any]]:
    """Approved claims of one client that are valid on as_of.

    tenant_id, when given, keeps another tenant's rows out even if a client id were reused. Callers that omit it
    keep the previous signature. Extra keys (text, unit, currency) do not remove claim_id, type, value or valid_to.
    """
    tenant_sql = ""
    args: list[Any] = [client_id, as_of, as_of, APPROVED, as_of, as_of]
    if tenant_id:
        tenant_sql = " AND c.tenant_id = %s::uuid AND s.tenant_id = %s::uuid"
        args.extend([tenant_id, tenant_id])
    with conn.cursor() as cur:
        cur.execute(
            f"""
            SELECT c.id::text, c.claim_type, c.value_num, c.valid_to, c.text, c.unit, c.currency
            FROM kb_claims c
            JOIN kb_sources s ON s.id = c.kb_source_id
            WHERE c.client_id = %s::uuid
              AND c.valid_from <= %s AND c.valid_to >= %s
              AND s.status = %s
              AND s.valid_from <= %s AND s.valid_to >= %s
              {tenant_sql}
            ORDER BY c.claim_type
            """,
            args,
        )
        rows = cur.fetchall()
    return [
        {
            "claim_id": row[0],
            "type": row[1],
            "value": None if row[2] is None else float(row[2]),
            "valid_to": row[3].isoformat(),
            "text": row[4],
            "unit": row[5],
            "currency": row[6],
        }
        for row in rows
    ]


def expire_sources(conn: Any, *, today: date, warn_days: int | None) -> dict[str, Any]:
    if not brand_kb_enabled():
        return {"ok": True, "skipped": True, "reason": "brand_kb_disabled", "expired": 0, "warnings": []}
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE kb_sources SET status = %s
            WHERE status = %s AND valid_to < %s
            """,
            (EXPIRED, APPROVED, today),
        )
        expired = cur.rowcount
        warnings: list[str] = []
        if warn_days is None:
            return {"ok": True, "expired": expired, "warnings": [], "warn_days": None, "reason": "warn_days_unset"}
        until = today + timedelta(days=warn_days)
        cur.execute(
            """
            SELECT id::text FROM kb_sources
            WHERE status = %s AND valid_to >= %s AND valid_to <= %s
            ORDER BY valid_to
            """,
            (APPROVED, today, until),
        )
        warnings = [str(row[0]) for row in cur.fetchall()]
    return {"ok": True, "expired": expired, "warnings": warnings, "warn_days": warn_days}
