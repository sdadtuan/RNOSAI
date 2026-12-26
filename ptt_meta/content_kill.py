"""Content Agent E9: K6 and publish-time K0/K1/K2 evaluation.

Does not edit ptt_meta.kill_switches. Ads evaluate_kill_switches stays K0–K5 and still
depends on PTT_META_AGENT_KILL_SWITCH_ENABLED. Publish checks K0/K1/K2/K6 even when
that ads flag is off. K3/K4/K5 do not block publish.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_publish import (
    ContentPublish,
    PublishError,
    _as_dt,
    _iso,
    _now,
    publish_enabled,
)
from ptt_meta.kill_switches import K0_ACTIVE_SQL, k0_env_engaged
from ptt_meta.outbox_store import insert_outbox

K6_FLAG = "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED"
VIEW_CAP = "content_kill:view"
ACTIVATE_CAP = "content_kill:activate"
DEACTIVATE_CAP = "content_kill:deactivate"
PUBLISH_LEVELS = ("K0", "K1", "K2", "K6")
# Graph "object does not exist" is code 100, often with subcode 33. Kept out of content_publish*.py
# so the E8 quota guard does not treat these codes as a hardcoded publishing quota.
_GRAPH_MISSING_CODE = 100
_GRAPH_MISSING_SUBCODE = 33


def graph_object_missing(exc: Any) -> bool:
    if getattr(exc, "http_status", None) == 404:
        return True
    message = str(getattr(exc, "message", "") or "").lower()
    if getattr(exc, "meta_code", None) == _GRAPH_MISSING_CODE and (
        getattr(exc, "meta_subcode", None) == _GRAPH_MISSING_SUBCODE or "does not exist" in message
    ):
        return True
    return "does not exist" in message


FR_18_14_LIMITS = (
    "Bài đã đăng không bị gỡ bởi kill switch; gỡ bài là R3 do người quyết.",
    "Bài hẹn giờ trên Meta có giờ đăng rơi vào thời gian đang huỷ có thể vẫn lên.",
    "Số bài cần huỷ lớn có thể chạm rate limit; huỷ theo giờ đăng gần nhất trước.",
    "Xoá bài hẹn giờ là mất bài trên Meta; khi tắt kill switch phải đẩy lại từ hàng đợi nội bộ.",
)


class KillDecision:
    def __init__(
        self,
        *,
        blocked: bool,
        level: str | None = None,
        reason: str | None = None,
        switch_id: str | None = None,
        activated_at: datetime | None = None,
        unknown: bool = False,
    ) -> None:
        self.blocked = blocked
        self.level = level
        self.reason = reason
        self.switch_id = switch_id
        self.activated_at = activated_at
        self.unknown = unknown


def safety_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return publish_enabled(environ) and content_flag_enabled(K6_FLAG, environ)


def require_safety(environ: Mapping[str, str] | None = None) -> None:
    if not safety_enabled(environ):
        raise PublishError("content_safety_disabled", 404)


def k6_scope_id(scope: str, client_id: str | None, target_id: str | None) -> str | None:
    if scope == "tenant":
        return None
    if scope == "client":
        if not client_id:
            raise PublishError("invalid_id", 400)
        return f"client:{client_id.lower()}"
    if scope == "target":
        if not target_id:
            raise PublishError("invalid_id", 400)
        return f"target:{target_id.lower()}"
    raise PublishError("scope_invalid", 400)


def evaluate_publish_kill(
    cur: Any,
    tenant: str | None,
    client_id: str | None,
    target_id: str | None,
    environ: Mapping[str, str] | None,
    *,
    allow_k1_k2_k6: bool = False,
) -> KillDecision:
    """Publish gate. When E9 is off, only the publish flag is checked (E8 behaviour)."""
    if not publish_enabled(environ):
        return KillDecision(blocked=True, reason="content_publish_disabled")
    if not safety_enabled(environ):
        return KillDecision(blocked=False)
    if k0_env_engaged(environ):
        return KillDecision(
            blocked=True, level="K0", reason="kill_switch_active:K0",
            activated_at=datetime(1970, 1, 1, tzinfo=timezone.utc),
        )
    if not tenant:
        return KillDecision(blocked=True, reason="kill_state_unknown", unknown=True)
    try:
        cur.execute(K0_ACTIVE_SQL)
        row = cur.fetchone()
        if row and bool(row[0]):
            return KillDecision(blocked=True, level="K0", reason="kill_switch_active:K0")
        cur.execute(
            """
            SELECT id::text, level, scope_id, activated_at
              FROM meta_kill_switches
             WHERE tenant_id = %s::uuid AND active AND level IN ('K1', 'K2', 'K6')
             ORDER BY activated_at NULLS LAST, id
            """,
            (tenant,),
        )
        rows = cur.fetchall()
    except Exception:
        return KillDecision(blocked=True, reason="kill_state_unknown", unknown=True)

    client = (client_id or "").lower()
    target = (target_id or "").lower()
    k1 = k2 = k6 = None
    for switch_id, level, scope_id, activated_at in rows:
        scope = None if scope_id is None else str(scope_id)
        stamp = _as_dt(activated_at)
        if level == "K1" and k1 is None:
            k1 = (str(switch_id), stamp)
        elif level == "K2" and client and (scope or "").lower() == client and k2 is None:
            k2 = (str(switch_id), stamp)
        elif level == "K6" and k6 is None:
            if scope is None or scope == "":
                k6 = (str(switch_id), stamp)
            elif client and scope.lower() == f"client:{client}":
                k6 = (str(switch_id), stamp)
            elif target and scope.lower() == f"target:{target}":
                k6 = (str(switch_id), stamp)
    if allow_k1_k2_k6:
        return KillDecision(blocked=False)
    if k1:
        return KillDecision(blocked=True, level="K1", reason="kill_switch_active:K1",
                            switch_id=k1[0], activated_at=k1[1])
    if k2:
        return KillDecision(blocked=True, level="K2", reason="kill_switch_active:K2",
                            switch_id=k2[0], activated_at=k2[1])
    if k6:
        return KillDecision(blocked=True, level="K6", reason="kill_switch_active:K6",
                            switch_id=k6[0], activated_at=k6[1])
    return KillDecision(blocked=False)


def active_publish_kills(cur: Any, tenant: str) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    try:
        cur.execute(K0_ACTIVE_SQL)
        row = cur.fetchone()
        if row and bool(row[0]):
            found.append({"level": "K0", "scope_id": None, "id": None, "activated_at": None})
        cur.execute(
            """
            SELECT id::text, level, scope_id, reason, actor, activated_at
              FROM meta_kill_switches
             WHERE tenant_id = %s::uuid AND active AND level IN ('K0', 'K1', 'K2', 'K6')
             ORDER BY level, activated_at NULLS LAST
            """,
            (tenant,),
        )
        for switch_id, level, scope_id, reason, actor, activated_at in cur.fetchall():
            found.append({
                "id": str(switch_id),
                "level": level,
                "scope_id": scope_id,
                "reason": reason,
                "actor": actor,
                "activated_at": _iso(activated_at),
            })
    except Exception as exc:
        raise PublishError("kill_state_unknown", 409) from exc
    return found


class ContentKill:
    def __init__(self, service: ContentPublish) -> None:
        self.service = service

    def _caps(self, cur: Any, tenant: str, actor: str) -> set[str]:
        return self.service._caps(cur, tenant, actor)

    def _require(self, cur: Any, tenant: str, actor: str, cap: str) -> set[str]:
        caps = self._caps(cur, tenant, actor)
        if cap not in caps:
            raise PublishError("forbidden", 403)
        return caps

    def me(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_safety(self.service._environ)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = sorted(self._caps(cur, tenant, actor))
            conn.commit()
        finally:
            conn.close()
        scope: Any = "*" if client_scope == "*" else [str(item) for item in (client_scope or [])]
        return {"caps": caps, "client_scope": scope, "safety_enabled": True}

    def list_switches(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_safety(self.service._environ)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self._caps(cur, tenant, actor)
                if VIEW_CAP not in caps and ACTIVATE_CAP not in caps and DEACTIVATE_CAP not in caps:
                    raise PublishError("forbidden", 403)
                rows = active_publish_kills(cur, tenant)
                visible = []
                for row in rows:
                    if row["level"] == "K6" and not self._k6_visible(cur, tenant, row.get("scope_id"), client_scope):
                        continue
                    if row["level"] == "K2" and row.get("scope_id") and not self.service._scope_allows(client_scope, str(row["scope_id"])):
                        continue
                    visible.append(row)
            conn.commit()
        finally:
            conn.close()
        return {"switches": visible}

    def _k6_visible(self, cur: Any, tenant: str, scope_id: Any, client_scope: Any) -> bool:
        if client_scope == "*":
            return True
        if not client_scope:
            return False
        if not scope_id:
            return False
        text = str(scope_id)
        if text.startswith("client:"):
            return self.service._scope_allows(client_scope, text.split(":", 1)[1])
        if text.startswith("target:"):
            cur.execute(
                "SELECT client_id::text FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (tenant, text.split(":", 1)[1]),
            )
            found = cur.fetchone()
            return bool(found) and self.service._scope_allows(client_scope, str(found[0]))
        return False

    def activate(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
                 client_scope: Any = "*") -> dict[str, Any]:
        require_safety(self.service._environ)
        reason = str(payload.get("reason") or "").strip()
        if not reason:
            raise PublishError("reason_required", 400)
        scope = str(payload.get("scope") or "")
        client_id = str(payload.get("client_id") or "") or None
        target_id = str(payload.get("target_id") or "") or None
        scope_id = k6_scope_id(scope, client_id, target_id)
        if scope == "tenant" and client_scope != "*":
            raise PublishError("not_found", 404)
        if client_id and not self.service._scope_allows(client_scope, client_id):
            raise PublishError("not_found", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, client_id)
                self._require(cur, tenant, actor, ACTIVATE_CAP)
                if target_id:
                    cur.execute(
                        "SELECT client_id::text FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                        (tenant, target_id),
                    )
                    found = cur.fetchone()
                    if found is None or not self.service._scope_allows(client_scope, str(found[0])):
                        raise PublishError("not_found", 404)
                    if client_id and str(found[0]).lower() != client_id.lower():
                        raise PublishError("not_found", 404)
                    client_id = str(found[0])
                    self.service._scope(cur, tenant, client_id)
                now = _now(self.service._clock)
                switch_id = str(uuid.uuid4())
                cur.execute(
                    """
                    INSERT INTO meta_kill_switches (
                        id, tenant_id, level, scope_id, active, reason, actor, activated_at
                    ) VALUES (%s::uuid, %s::uuid, 'K6', %s, TRUE, %s, %s, %s)
                    ON CONFLICT (tenant_id, level, COALESCE(scope_id, '')) WHERE active DO NOTHING
                    RETURNING id::text, activated_at
                    """,
                    (switch_id, tenant, scope_id, reason, actor, now),
                )
                inserted = cur.fetchone()
                if inserted is None:
                    cur.execute(
                        """
                        SELECT id::text, activated_at FROM meta_kill_switches
                         WHERE tenant_id = %s::uuid AND level = 'K6' AND active
                           AND COALESCE(scope_id, '') = COALESCE(%s, '')
                        """,
                        (tenant, scope_id),
                    )
                    inserted = cur.fetchone()
                self.service._audit(cur, tenant, actor, "content_kill.activated", str(inserted[0]), {
                    "level": "K6", "scope_id": scope_id, "reason": reason,
                })
                self._notify(conn, tenant, actor, f"K6 đã bật ({scope_id or 'tenant'}): {reason}")
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self.service._db_error(exc) from exc
        finally:
            conn.close()
        return {
            "id": str(inserted[0]),
            "level": "K6",
            "scope_id": scope_id,
            "active": True,
            "reason": reason,
            "activated_at": _iso(inserted[1]),
        }

    def deactivate(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
                   client_scope: Any = "*") -> dict[str, Any]:
        require_safety(self.service._environ)
        reason = str(payload.get("reason") or "").strip()
        if not reason:
            raise PublishError("reason_required", 400)
        scope = str(payload.get("scope") or "")
        client_id = str(payload.get("client_id") or "") or None
        target_id = str(payload.get("target_id") or "") or None
        scope_id = k6_scope_id(scope, client_id, target_id)
        if scope == "tenant" and client_scope != "*":
            raise PublishError("not_found", 404)
        if client_id and not self.service._scope_allows(client_scope, client_id):
            raise PublishError("not_found", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, client_id)
                self._require(cur, tenant, actor, DEACTIVATE_CAP)
                if target_id:
                    cur.execute(
                        "SELECT client_id::text FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                        (tenant, target_id),
                    )
                    found = cur.fetchone()
                    if found is None or not self.service._scope_allows(client_scope, str(found[0])):
                        raise PublishError("not_found", 404)
                    client_id = str(found[0])
                    self.service._scope(cur, tenant, client_id)
                now = _now(self.service._clock)
                cur.execute(
                    """
                    UPDATE meta_kill_switches
                       SET active = FALSE, deactivated_at = %s, reason = %s, actor = %s
                     WHERE tenant_id = %s::uuid AND level = 'K6' AND active
                       AND COALESCE(scope_id, '') = COALESCE(%s, '')
                    RETURNING id::text
                    """,
                    (now, reason, actor, tenant, scope_id),
                )
                row = cur.fetchone()
                if row is None:
                    raise PublishError("not_found", 404)
                self.service._audit(cur, tenant, actor, "content_kill.deactivated", str(row[0]), {
                    "level": "K6", "scope_id": scope_id, "reason": reason,
                })
                self._notify(conn, tenant, actor, f"K6 đã tắt ({scope_id or 'tenant'}): {reason}")
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self.service._db_error(exc) from exc
        finally:
            conn.close()
        return {"id": str(row[0]), "level": "K6", "scope_id": scope_id, "active": False, "reason": reason}

    def report(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_safety(self.service._environ)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self._caps(cur, tenant, actor)
                if VIEW_CAP not in caps and ACTIVATE_CAP not in caps:
                    raise PublishError("forbidden", 403)
                cur.execute(
                    """
                    SELECT id::text, client_id::text, job_id::text, target_id::text, kill_level,
                           category, meta_object_id, planned_at, kill_activated_at, action_at,
                           error_code, detail
                      FROM content_kill_actions
                     WHERE tenant_id = %s::uuid
                     ORDER BY action_at, id
                    """,
                    (tenant,),
                )
                names = [d[0] for d in cur.description]
                rows = [dict(zip(names, raw)) for raw in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        groups = {
            "stopped_internal": [],
            "cancelled_on_meta": [],
            "cancel_failed": [],
            "published_during_kill": [],
        }
        for row in rows:
            if not self.service._scope_allows(client_scope, str(row["client_id"])):
                continue
            item = {
                "id": row["id"],
                "client_id": row["client_id"],
                "job_id": row["job_id"],
                "target_id": row["target_id"],
                "kill_level": row["kill_level"],
                "category": row["category"],
                "meta_object_id": row["meta_object_id"],
                "planned_at": _iso(row["planned_at"]),
                "kill_activated_at": _iso(row["kill_activated_at"]),
                "action_at": _iso(row["action_at"]),
                "error_code": row["error_code"],
                "detail": row["detail"],
            }
            if row["category"] == "cancel_unsupported":
                groups["cancel_failed"].append(item)
            elif row["category"] in groups:
                groups[row["category"]].append(item)
        return {"groups": groups, "limits": list(FR_18_14_LIMITS)}

    def _notify(self, conn: Any, tenant: str, recipient: str, text: str) -> None:
        if not recipient:
            return
        key = f"content-kill:{tenant}:{recipient}:{text[:40]}"
        insert_outbox(
            conn, tenant_id=tenant, alert_id=str(uuid.uuid4()), channel="in_app",
            recipient=recipient, text=text, dedupe_key=key, group_key=key,
        )
        env = self.service._environ or {}
        if str(env.get("PTT_META_AGENT_ZALO_ENABLED") or "").strip().lower() in {"1", "true", "yes", "on"}:
            insert_outbox(
                conn, tenant_id=tenant, alert_id=str(uuid.uuid4()), channel="zalo",
                recipient=recipient, text=text, dedupe_key=key + ":zalo", group_key=key + ":zalo",
            )


def record_kill_action(
    cur: Any,
    job: Mapping[str, Any],
    *,
    level: str,
    category: str,
    activated_at: datetime,
    switch_id: str | None = None,
    error_code: str | None = None,
    detail: str | None = None,
    now: datetime | None = None,
) -> None:
    stamp = now or datetime.now(timezone.utc)
    cur.execute(
        """
        INSERT INTO content_kill_actions (
            tenant_id, client_id, job_id, target_id, kill_level, kill_switch_id, category,
            meta_object_id, planned_at, kill_activated_at, action_at, error_code, detail
        ) VALUES (
            %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s, %s,
            %s, %s, %s, %s, %s, %s
        )
        ON CONFLICT (tenant_id, job_id, kill_level, kill_activated_at, category) DO NOTHING
        """,
        (
            str(job["tenant_id"]), str(job["client_id"]), str(job["id"]), str(job["target_id"]),
            level, switch_id, category, job.get("meta_object_id"), job.get("planned_at"),
            activated_at, stamp, error_code, detail,
        ),
    )
