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
from ptt_meta.autonomy import ActorSession
from ptt_meta.log_mask import mask_text
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

FLAG = "PTT_META_AGENT_CLIENT_MEMORY_ENABLED"
CAP_READ = "meta_agent_memory:read"
CAP_WRITE = "meta_agent_memory:write"
CAP_FORGET = "meta_agent_memory:forget"
KINDS = ("goal", "banned_term_ref", "seasonality_ref", "experiment_ref", "decision")
SOURCES = ("human", "system")
FORBIDDEN = {"phone", "email", "name", "full_name", "lead_name", "sdt", "lead"}
MAX_DEPTH = 8
MAX_NODES = 40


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
    session: ActorSession | None = None,
    payload: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    if not memory_enabled():
        return {"ok": False, "skipped": True, "reason": "memory_disabled"}
    denied = _guard(session, tenant_id, client_id, CAP_WRITE)
    if denied:
        return {"ok": False, "reason": denied}
    if not actor_id:
        return {"ok": False, "reason": "tenant_required"}
    if kind not in KINDS or source not in SOURCES or not str(source_ref or "").strip():
        return {"ok": False, "reason": "invalid_memory"}
    if mask_text(source_ref) != source_ref:
        return {"ok": False, "reason": "pii_rejected"}
    body = dict(payload or {})
    problem = _scan_payload(body)
    if problem:
        return {"ok": False, "reason": problem}
    moment = now or datetime.now(timezone.utc)
    retention = _retention_until(moment)
    row_id = str(uuid4())
    version = _insert_version(
        conn,
        row_id=row_id,
        tenant_id=tenant_id,
        client_id=client_id,
        kind=kind,
        source=source,
        source_ref=source_ref,
        actor_id=actor_id,
        retention=retention,
        body=body,
    )
    if version is None:
        return {"ok": False, "reason": "version_conflict"}
    record_audit(
        AuditEvent(
            action="client_memory_remember",
            actor=actor_id,
            object_ref=row_id,
            tenant_id=tenant_id,
            after={"kind": kind, "source_ref": source_ref, "version": version},
        )
    )
    return {"ok": True, "id": row_id, "version": version, "retention_until": retention}


def list_memory(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    session: ActorSession | None = None,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    if not memory_enabled() or _guard(session, tenant_id, client_id, CAP_READ):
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
    session: ActorSession | None = None,
) -> dict[str, Any]:
    if not memory_enabled():
        return {"ok": False, "reason": "memory_disabled"}
    denied = _guard(session, tenant_id, client_id, CAP_FORGET)
    if denied:
        return {"ok": False, "reason": denied}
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
    counts, window_note = _feedback_counts(conn, tenant_id, client_id)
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
    return {"ok": True, "features": counts, "changed_policy": False, "window": window_note}


def rank_recommendations(items: list[dict[str, Any]], features: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Change display order only when the sample is large enough.

    `memory.rank_min_feedback` is null, so the order stays the time order.
    There is no smoothing formula.
    """
    timed = sorted(items, key=lambda item: str(item.get("created_at") or ""))
    minimum = policy_param("memory.rank_min_feedback").value
    if not memory_enabled() or not features or minimum is None:
        return timed

    def key(item: dict[str, Any]) -> tuple[float, str]:
        stats = features.get(str(item.get("playbook_code") or item.get("type") or ""), {})
        accept = float(stats.get("accept") or 0)
        reject = float(stats.get("reject") or 0)
        total = accept + reject
        if total < float(minimum):
            return (0.0, str(item.get("created_at") or ""))
        return (-(accept / total), str(item.get("created_at") or ""))

    return sorted(items, key=key)


def _feedback_counts(conn: Any, tenant_id: str, client_id: str) -> tuple[dict[str, dict[str, int]], str]:
    window = policy_param("memory.feedback_window_days").value
    note = "cửa sổ null, lấy toàn bộ" if window is None else f"{window} ngày"
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_recommendation_feedback')")
            if cur.fetchone()[0] is None:
                return {}, note
            sql = """
                SELECT r.playbook_code, f.decision
                FROM meta_recommendation_feedback f
                JOIN meta_recommendations r
                  ON r.tenant_id = f.tenant_id AND r.id = f.recommendation_id
                WHERE f.tenant_id = %s::uuid AND r.client_id = %s::uuid
            """
            params: list[Any] = [tenant_id, client_id]
            if window is not None:
                sql += " AND f.created_at >= NOW() - (%s || ' days')::interval"
                params.append(int(window))
            cur.execute(sql, tuple(params))
            rows = cur.fetchall()
    counts: dict[str, dict[str, int]] = {}
    for playbook, decision in rows:
        bucket = counts.setdefault(str(playbook), {"accept": 0, "reject": 0})
        if decision in {"accept", "edit_accept"}:
            bucket["accept"] += 1
        elif decision == "reject":
            bucket["reject"] += 1
    return counts, note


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


def _scan_payload(payload: dict[str, Any]) -> str | None:
    return _scan(payload, 0, [0])


def _scan(value: Any, depth: int, counter: list[int]) -> str | None:
    counter[0] += 1
    if depth > MAX_DEPTH or counter[0] > MAX_NODES:
        return "payload_too_large"
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).casefold() in FORBIDDEN:
                return "pii_rejected"
            found = _scan(item, depth + 1, counter)
            if found:
                return found
        return None
    if isinstance(value, list):
        for item in value:
            found = _scan(item, depth + 1, counter)
            if found:
                return found
        return None
    if isinstance(value, str) and mask_text(value) != value:
        return "pii_rejected"
    return None


def _guard(session: ActorSession | None, tenant_id: str, client_id: str, cap: str) -> str | None:
    if session is None:
        return "role_required"
    if session.tenant_id != tenant_id or session.client_id != client_id:
        return "tenant_mismatch"
    if cap not in session.caps:
        return "role_denied"
    return None


def _insert_version(
    conn: Any,
    *,
    row_id: str,
    tenant_id: str,
    client_id: str,
    kind: str,
    source: str,
    source_ref: str,
    actor_id: str,
    retention: datetime | None,
    body: dict[str, Any],
) -> int | None:
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        for _attempt in (1, 2):
            try:
                with tenant_context(tenant_id):
                    apply_connection_scope(conn)
                    with conn.cursor() as cur:
                        cur.execute(
                            """
                            SELECT pg_advisory_xact_lock(
                                ('x' || substr(md5(%s), 1, 16))::bit(64)::bigint
                            )
                            """,
                            (f"{tenant_id}:{client_id}:{kind}:{source_ref}",),
                        )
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
                conn.commit()
                return version
            except Exception as exc:
                conn.rollback()
                if getattr(exc, "pgcode", None) != "23505" or _attempt == 2:
                    if getattr(exc, "pgcode", None) == "23505":
                        return None
                    raise
        return None
    finally:
        conn.autocommit = previous


def current_tenant() -> str:
    from ptt_meta.tenant_scope import current_tenant_id

    return current_tenant_id() or ""
