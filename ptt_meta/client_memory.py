"""Client memory and recommendation order. Ranking does not change policy.

There is no embedding and no LLM call. `memory.retention_days` is null, so
rows do not get an invented expiry. Nothing here writes to Meta.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit
from ptt_meta.log_mask import mask_text
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

FLAG = "PTT_META_AGENT_CLIENT_MEMORY_ENABLED"
KINDS = ("goal", "banned_term_ref", "seasonality_ref", "experiment_ref", "decision")
SOURCES = ("human", "system")
FORBIDDEN = {"phone", "email", "name", "full_name", "lead_name", "sdt", "lead"}


def memory_enabled() -> bool:
    return flag_enabled(FLAG)


def embed_text(text: str) -> dict[str, Any]:
    """Embedding is not part of this batch. A later batch owns the model."""
    del text
    return {"ok": False, "reason": "embedding_deferred", "deferred_to": "C15", "vector": None}


def remember(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    actor_id: str,
    kind: str,
    source: str,
    source_ref: str,
    payload: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    if not memory_enabled():
        return {"ok": False, "skipped": True, "reason": "memory_disabled"}
    if not tenant_id or not client_id or not actor_id:
        return {"ok": False, "reason": "tenant_required"}
    if kind not in KINDS or source not in SOURCES or not str(source_ref or "").strip():
        return {"ok": False, "reason": "invalid_memory"}
    body = dict(payload or {})
    if _has_pii(body):
        return {"ok": False, "reason": "pii_rejected"}
    moment = now or datetime.now(timezone.utc)
    retention = _retention_until(moment)
    row_id = str(uuid4())
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        version = _next_version(conn, client_id, kind, source_ref)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_client_memory (
                    id, tenant_id, client_id, kind, source, source_ref, version,
                    created_by, retention_until, payload
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s::jsonb)
                """,
                (
                    row_id,
                    tenant_id,
                    client_id,
                    kind,
                    source,
                    source_ref,
                    version,
                    actor_id,
                    retention,
                    json.dumps(body),
                ),
            )
    return {"ok": True, "id": row_id, "version": version, "retention_until": retention}


def list_memory(conn: Any, *, tenant_id: str, client_id: str, now: datetime | None = None) -> list[dict[str, Any]]:
    if not memory_enabled() or not tenant_id or not client_id:
        return []
    moment = now or datetime.now(timezone.utc)
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id::text, kind, source, source_ref, version, created_by, retention_until, payload, created_at
                FROM meta_client_memory
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                  AND (retention_until IS NULL OR retention_until > %s)
                ORDER BY kind, source_ref, version
                """,
                (tenant_id, client_id, moment),
            )
            rows = cur.fetchall()
    return [
        {
            "id": row[0],
            "kind": row[1],
            "source": row[2],
            "source_ref": row[3],
            "version": row[4],
            "created_by": row[5],
            "retention_until": row[6],
            "payload": row[7],
            "created_at": row[8],
        }
        for row in rows
    ]


def forget(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    actor_id: str,
    memory_id: str,
) -> dict[str, Any]:
    if not memory_enabled():
        return {"ok": False, "reason": "memory_disabled"}
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                DELETE FROM meta_client_memory
                WHERE id = %s::uuid AND tenant_id = %s::uuid AND client_id = %s::uuid
                RETURNING source_ref
                """,
                (memory_id, tenant_id, client_id),
            )
            row = cur.fetchone()
    if row is None:
        return {"ok": False, "reason": "not_found"}
    record_audit(
        AuditEvent(
            action="client_memory_forget",
            actor=actor_id,
            object_ref=memory_id,
            tenant_id=tenant_id,
            before={"source_ref": row[0]},
            after=None,
        )
    )
    return {"ok": True}


def learn_rank_features(conn: Any, *, tenant_id: str, client_id: str) -> dict[str, Any]:
    """Count accept and reject. Does not write policy parameters."""
    if not memory_enabled():
        return {"ok": False, "reason": "memory_disabled", "features": {}}
    if policy_param("memory.may_change_policy").value is not False:
        return {"ok": False, "reason": "policy_guard", "features": {}}
    counts = _feedback_counts(conn, tenant_id, client_id)
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        for rec_type, features in counts.items():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO meta_recommendation_rank_features (
                        id, tenant_id, client_id, rec_type, features
                    ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s::jsonb)
                    ON CONFLICT (tenant_id, client_id, rec_type) DO UPDATE SET
                        features = EXCLUDED.features,
                        updated_at = NOW()
                    """,
                    (str(uuid4()), tenant_id, client_id, rec_type, json.dumps(features)),
                )
    return {"ok": True, "features": counts, "changed_policy": False}


def rank_recommendations(items: list[dict[str, Any]], features: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Change display order only. The input list is not required to be a policy."""
    if not memory_enabled() or not features:
        return sorted(items, key=lambda item: str(item.get("created_at") or ""))
    def key(item: dict[str, Any]) -> tuple[float, str]:
        stats = features.get(str(item.get("playbook_code") or item.get("type") or ""), {})
        accept = float(stats.get("accept") or 0)
        reject = float(stats.get("reject") or 0)
        total = accept + reject
        rate = 0.0 if total == 0 else accept / total
        return (-rate, str(item.get("created_at") or ""))
    return sorted(items, key=key)


def _feedback_counts(conn: Any, tenant_id: str, client_id: str) -> dict[str, dict[str, int]]:
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_recommendation_feedback')")
            if cur.fetchone()[0] is None:
                return {}
            cur.execute(
                """
                SELECT r.playbook_code, f.decision
                FROM meta_recommendation_feedback f
                JOIN meta_recommendations r
                  ON r.tenant_id = f.tenant_id AND r.id = f.recommendation_id
                WHERE f.tenant_id = %s::uuid AND r.client_id = %s::uuid
                """,
                (tenant_id, client_id),
            )
            rows = cur.fetchall()
    counts: dict[str, dict[str, int]] = {}
    for playbook, decision in rows:
        bucket = counts.setdefault(str(playbook), {"accept": 0, "reject": 0})
        if decision in {"accept", "edit_accept"}:
            bucket["accept"] += 1
        elif decision == "reject":
            bucket["reject"] += 1
    return counts


def _next_version(conn: Any, client_id: str, kind: str, source_ref: str) -> int:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT COALESCE(MAX(version), 0)
            FROM meta_client_memory
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND kind = %s AND source_ref = %s
            """,
            (current_tenant(), client_id, kind, source_ref),
        )
        row = cur.fetchone()
    return int(row[0] or 0) + 1


def _retention_until(moment: datetime) -> datetime | None:
    days = policy_param("memory.retention_days").value
    if days is None:
        return None
    return moment + timedelta(days=float(days))


def _has_pii(payload: dict[str, Any]) -> bool:
    for key, value in payload.items():
        if str(key).casefold() in FORBIDDEN:
            return True
        if isinstance(value, str) and mask_text(value) != value:
            return True
    return False


def current_tenant() -> str:
    from ptt_meta.tenant_scope import current_tenant_id

    return current_tenant_id() or ""
