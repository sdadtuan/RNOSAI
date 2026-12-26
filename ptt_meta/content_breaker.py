"""Content Agent E9: CB-12 per publish_target.

Logic lives here, not in ads BREAKER_CATALOG. Ads evaluate_breakers ignores unknown
codes, so a CB-12 row does not change ads decisions. Reconnect close uses
publish_targets.status = 'connected' and publish_targets.last_checked_at > opened_at.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime
from typing import Any, Mapping

from ptt_meta.content_kill import safety_enabled
from ptt_meta.content_publish import ContentPublish, PublishError, _as_dt, _iso, _now, publishing_policy
from ptt_meta.outbox_store import insert_outbox
from ptt_meta.policy_params import load_content_policy

BREAKER_CODE = "CB-12"
BREAKER_SCOPE = "publish_target"
RESET_CAP = "content_breaker:reset"
VIEW_CAP = "content_kill:view"


class BreakerDecision:
    def __init__(self, *, blocked: bool, reason: str | None = None, unknown: bool = False) -> None:
        self.blocked = blocked
        self.reason = reason
        self.unknown = unknown


def evaluate_cb12(cur: Any, tenant: str, target_id: str, environ: Mapping[str, str] | None) -> BreakerDecision:
    if not safety_enabled(environ):
        return BreakerDecision(blocked=False)
    try:
        _close_if_reconnected(cur, tenant, target_id)
        cur.execute(
            """
            SELECT state FROM meta_circuit_breakers
             WHERE tenant_id = %s::uuid AND scope = %s AND scope_id = %s AND breaker_code = %s
            """,
            (tenant, BREAKER_SCOPE, target_id, BREAKER_CODE),
        )
        row = cur.fetchone()
    except Exception:
        return BreakerDecision(blocked=True, reason="breaker_state_unknown", unknown=True)
    if row and str(row[0]) == "open":
        return BreakerDecision(blocked=True, reason="cb12_open")
    return BreakerDecision(blocked=False)


def _close_if_reconnected(cur: Any, tenant: str, target_id: str) -> None:
    cur.execute(
        """
        SELECT state, opened_at FROM meta_circuit_breakers
         WHERE tenant_id = %s::uuid AND scope = %s AND scope_id = %s AND breaker_code = %s
        """,
        (tenant, BREAKER_SCOPE, target_id, BREAKER_CODE),
    )
    row = cur.fetchone()
    if not row or str(row[0]) != "open" or row[1] is None:
        return
    opened = _as_dt(row[1])
    cur.execute(
        """
        SELECT status, last_checked_at FROM publish_targets
         WHERE tenant_id = %s::uuid AND id = %s::uuid
        """,
        (tenant, target_id),
    )
    target = cur.fetchone()
    if not target or str(target[0]) != "connected":
        return
    checked = _as_dt(target[1])
    if opened is None or checked is None or checked <= opened:
        return
    cur.execute(
        """
        UPDATE meta_circuit_breakers
           SET state = 'closed', opened_at = NULL, reason = 'reconnected',
               meta = COALESCE(meta, '{}'::jsonb) || '{"consecutive_failures": 0}'::jsonb,
               updated_at = NOW()
         WHERE tenant_id = %s::uuid AND scope = %s AND scope_id = %s AND breaker_code = %s
        """,
        (tenant, BREAKER_SCOPE, target_id, BREAKER_CODE),
    )


def note_publish_success(cur: Any, tenant: str, target_id: str) -> None:
    cur.execute(
        """
        UPDATE meta_circuit_breakers
           SET meta = COALESCE(meta, '{}'::jsonb) || '{"consecutive_failures": 0}'::jsonb,
               updated_at = NOW()
         WHERE tenant_id = %s::uuid AND scope = %s AND scope_id = %s AND breaker_code = %s
           AND state = 'closed'
        """,
        (tenant, BREAKER_SCOPE, target_id, BREAKER_CODE),
    )


def note_publish_failure(
    cur: Any,
    conn: Any,
    job: Mapping[str, Any],
    *,
    reason: str,
    immediate: bool,
    clock_now: datetime,
    environ: Mapping[str, str] | None,
) -> None:
    if not safety_enabled(environ):
        return
    tenant = str(job["tenant_id"])
    target_id = str(job["target_id"])
    client = str(job["client_id"])
    policy = publishing_policy(load_content_policy(cur, tenant, client))
    threshold = int(policy.get("publishing.breaker_consecutive_failures") or 3)
    cur.execute(
        """
        SELECT id::text, state, meta FROM meta_circuit_breakers
         WHERE tenant_id = %s::uuid AND scope = %s AND scope_id = %s AND breaker_code = %s
        """,
        (tenant, BREAKER_SCOPE, target_id, BREAKER_CODE),
    )
    row = cur.fetchone()
    meta = {}
    if row and row[2]:
        meta = row[2] if isinstance(row[2], dict) else json.loads(row[2])
    failures = int(meta.get("consecutive_failures") or 0) + 1
    meta["consecutive_failures"] = failures
    should_open = immediate or failures >= threshold
    if row is None:
        cur.execute(
            """
            INSERT INTO meta_circuit_breakers (
                id, tenant_id, scope, scope_id, breaker_code, state, opened_at, reason, meta
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s::jsonb
            )
            """,
            (
                str(uuid.uuid4()), tenant, BREAKER_SCOPE, target_id, BREAKER_CODE,
                "open" if should_open else "closed",
                clock_now if should_open else None,
                reason if should_open else None,
                json.dumps(meta),
            ),
        )
    else:
        cur.execute(
            """
            UPDATE meta_circuit_breakers
               SET state = CASE WHEN %s THEN 'open' ELSE state END,
                   opened_at = CASE WHEN %s AND state <> 'open' THEN %s ELSE opened_at END,
                   reason = CASE WHEN %s THEN %s ELSE reason END,
                   meta = %s::jsonb,
                   updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (
                should_open, should_open, clock_now, should_open, reason,
                json.dumps(meta), clock_now, tenant, row[0],
            ),
        )
    if should_open:
        recipient = str(job.get("created_by") or "")
        if recipient:
            key = f"content-cb12:{target_id}:{recipient}"
            insert_outbox(
                conn, tenant_id=tenant, alert_id=str(uuid.uuid4()), channel="in_app",
                recipient=recipient, text=f"CB-12 mở trên kênh {target_id}: {reason}",
                dedupe_key=key, group_key=key,
            )


class ContentBreaker:
    def __init__(self, service: ContentPublish) -> None:
        self.service = service

    def list_breakers(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if VIEW_CAP not in caps and RESET_CAP not in caps and "content_publish:view" not in caps:
                    raise PublishError("forbidden", 403)
                cur.execute(
                    """
                    SELECT b.id::text, b.scope_id, b.state, b.opened_at, b.reason, b.meta,
                           t.client_id::text, t.status, t.last_checked_at
                      FROM meta_circuit_breakers b
                      LEFT JOIN publish_targets t
                        ON t.tenant_id = b.tenant_id AND t.id::text = b.scope_id
                     WHERE b.tenant_id = %s::uuid AND b.breaker_code = %s
                     ORDER BY b.updated_at DESC
                    """,
                    (tenant, BREAKER_CODE),
                )
                rows = []
                for raw in cur.fetchall():
                    client_id = raw[6]
                    if client_id and not self.service._scope_allows(client_scope, str(client_id)):
                        continue
                    if not client_id and client_scope != "*":
                        continue
                    rows.append({
                        "id": raw[0],
                        "target_id": raw[1],
                        "state": raw[2],
                        "opened_at": _iso(raw[3]),
                        "reason": raw[4],
                        "meta": raw[5] if isinstance(raw[5], dict) else {},
                        "client_id": client_id,
                        "target_status": raw[7],
                        "last_checked_at": _iso(raw[8]),
                    })
            conn.commit()
        finally:
            conn.close()
        return {"breakers": rows}

    def reset(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
              client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        target_id = str(payload.get("target_id") or "")
        reason = str(payload.get("reason") or "").strip() or "admin_reset"
        if not target_id:
            raise PublishError("invalid_id", 400)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if RESET_CAP not in caps:
                    raise PublishError("forbidden", 403)
                cur.execute(
                    "SELECT client_id::text FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, target_id),
                )
                found = cur.fetchone()
                if found is None or not self.service._scope_allows(client_scope, str(found[0])):
                    raise PublishError("not_found", 404)
                now = _now(self.service._clock)
                cur.execute(
                    """
                    UPDATE meta_circuit_breakers
                       SET state = 'closed', opened_at = NULL, reason = %s,
                           meta = COALESCE(meta, '{}'::jsonb) || '{"consecutive_failures": 0}'::jsonb,
                           updated_at = %s
                     WHERE tenant_id = %s::uuid AND scope = %s AND scope_id = %s AND breaker_code = %s
                    RETURNING id::text
                    """,
                    (reason, now, tenant, BREAKER_SCOPE, target_id, BREAKER_CODE),
                )
                row = cur.fetchone()
                if row is None:
                    raise PublishError("not_found", 404)
                self.service._audit(cur, tenant, actor, "content_breaker.reset", str(row[0]), {
                    "target_id": target_id, "reason": reason,
                })
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self.service._db_error(exc) from exc
        finally:
            conn.close()
        return {"id": str(row[0]), "target_id": target_id, "state": "closed"}
