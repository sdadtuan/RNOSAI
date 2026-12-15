"""Append-only Meta audit log (T0.6, FR-9.20–FR-9.22, FR-9.24).

Writes happen only when PTT_META_AGENT_AUDIT_LOG_ENABLED is on.
The stored before/after values are the masked copies from the B0 stub.
"""
from __future__ import annotations

import hashlib
import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent

logger = logging.getLogger(__name__)

AUDIT_LOG_FLAG = "PTT_META_AGENT_AUDIT_LOG_ENABLED"
GENESIS_HASH = "0" * 64


class AuditLogError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def audit_log_enabled() -> bool:
    return flag_enabled(AUDIT_LOG_FLAG)


def canonical_record(row: dict[str, Any]) -> str:
    body = {
        "seq": int(row["seq"]),
        "tenant_id": str(row["tenant_id"]),
        "actor": row["actor"],
        "action": row["action"],
        "object_ref": row["object_ref"],
        "before": row.get("before"),
        "after": row.get("after"),
        "request_id": row.get("request_id"),
        "created_at": str(row["created_at"]),
        "prev_hash": str(row["prev_hash"]),
    }
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def chain_hash(prev_hash: str, canonical: str) -> str:
    return hashlib.sha256(f"{prev_hash}{canonical}".encode("utf-8")).hexdigest()


def append_audit_event(event: AuditEvent) -> dict[str, Any]:
    """Insert one masked event. Refuses when the flag is off or the tenant is missing."""
    if not audit_log_enabled():
        raise AuditLogError("audit_log_disabled")
    tenant = (event.tenant_id or "").strip()
    if not tenant:
        raise AuditLogError("tenant_required")

    from ptt_jobs.db import pg_connection
    from ptt_meta.tenant_scope import tenant_context

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    with tenant_context(tenant):
        with pg_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (tenant,))
                cur.execute(
                    """
                    SELECT seq, hash
                    FROM meta_agent_audit_log
                    WHERE tenant_id = %s::uuid
                    ORDER BY seq DESC
                    LIMIT 1
                    """,
                    (tenant,),
                )
                last = cur.fetchone()
                prev_hash = str(last[1]) if last else GENESIS_HASH
                seq = int(last[0]) + 1 if last else 1
                row = {
                    "seq": seq,
                    "tenant_id": tenant,
                    "actor": event.actor,
                    "action": event.action,
                    "object_ref": event.object_ref,
                    "before": event.before,
                    "after": event.after,
                    "request_id": event.request_id,
                    "created_at": created_at,
                    "prev_hash": prev_hash,
                }
                digest = chain_hash(prev_hash, canonical_record(row))
                cur.execute(
                    """
                    INSERT INTO meta_agent_audit_log (
                        id, tenant_id, seq, actor, action, object_ref,
                        before_state, after_state, request_id, prev_hash, hash, created_at
                    ) VALUES (
                        %s::uuid, %s::uuid, %s, %s, %s, %s,
                        %s::jsonb, %s::jsonb, %s, %s, %s, %s
                    )
                    """,
                    (
                        str(uuid.uuid4()),
                        tenant,
                        seq,
                        event.actor,
                        event.action,
                        event.object_ref,
                        json.dumps(event.before) if event.before is not None else None,
                        json.dumps(event.after) if event.after is not None else None,
                        event.request_id,
                        prev_hash,
                        digest,
                        created_at,
                    ),
                )
            conn.commit()
    return {"ok": True, "seq": seq}


def verify_audit_chain(tenant_id: str) -> dict[str, Any]:
    """Read the chain for one tenant. Returns chain_broken without row contents."""
    if not audit_log_enabled():
        return {"ok": True, "skipped": True, "reason": "audit_log_disabled"}
    tenant = tenant_id.strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}

    from ptt_jobs.db import pg_connection
    from ptt_meta.tenant_scope import tenant_context

    with tenant_context(tenant):
        with pg_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT seq, tenant_id::text, actor, action, object_ref,
                           before_state, after_state, request_id, prev_hash, hash, created_at
                    FROM meta_agent_audit_log
                    WHERE tenant_id = %s::uuid
                    ORDER BY seq ASC
                    """,
                    (tenant,),
                )
                rows = cur.fetchall()

    prev = GENESIS_HASH
    for seq, tenant_text, actor, action, object_ref, before, after, request_id, prev_hash, digest, created_at in rows:
        if isinstance(before, str):
            before = json.loads(before)
        if isinstance(after, str):
            after = json.loads(after)
        row = {
            "seq": seq,
            "tenant_id": tenant_text,
            "actor": actor,
            "action": action,
            "object_ref": object_ref,
            "before": before,
            "after": after,
            "request_id": request_id,
            "created_at": str(created_at),
            "prev_hash": prev_hash,
        }
        expected = chain_hash(prev, canonical_record(row))
        if str(prev_hash) != prev or str(digest) != expected:
            return {"ok": False, "error": "chain_broken", "seq": int(seq)}
        prev = str(digest)
    return {"ok": True, "rows": len(rows)}


class PgAuditSink:
    """B4 sink. Discards the event when the flag is off and never logs the payload."""

    def record(self, event: AuditEvent) -> None:
        if not audit_log_enabled():
            return
        try:
            append_audit_event(event)
        except Exception as exc:
            logger.warning("audit log write failed: %s", exc.__class__.__name__)
