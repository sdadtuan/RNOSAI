"""Content Agent E8: enqueue and staff actions for the publish queue.

Rechecks approval, fingerprint, compliance and channel readiness the same way E6
export_package does, without changing E6/E7 signatures. client_scope is fail-closed:
only "*" is tenant-wide.
"""
from __future__ import annotations

import hashlib
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Optional

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.audit_log import GENESIS_HASH, audit_log_enabled, canonical_record, chain_hash
from ptt_meta.content_approval import (
    LEVEL_RANK,
    ApprovalError,
    ContentApproval,
    load_approval_policy,
)
from ptt_meta.content_channel_audit import aud33_clean, evaluate_target
from ptt_meta.content_compliance import compliance_enabled, content_compliance_gate
from ptt_meta.policy_params import load_content_policy
from ptt_meta.token_crypto import (
    decrypt_token,
    decrypt_token_versioned,
    load_key_ring,
)

logger = logging.getLogger(__name__)

PUBLISH_FLAG = "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED"
REAL_FLAG = "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED"
VIEW_CAP = "content_publish:view"
MANAGE_CAP = "content_publish:manage"
FB_FORMATS = frozenset({"post", "photo", "carousel", "reel"})
IG_FORMATS = frozenset({"photo", "carousel", "reel"})
LIVE_STATES = frozenset({"QUEUED", "META_SCHEDULED", "CONTAINER_CREATED", "PUBLISHED", "ON_HOLD"})
UNPUSHED_STATES = frozenset({"QUEUED", "ON_HOLD", "CONTAINER_CREATED"})
UNCERTAIN_HOLDS = frozenset({"transport_unknown", "unknown_write_needs_review"})
WRITE_STEPS = (
    "fb_create_scheduled", "fb_publish_now", "fb_photo", "fb_disclosure_edit",
    "reels_start", "reels_upload", "reels_publish",
    "ig_container_child", "ig_container", "ig_publish",
)

Clock = Callable[[], datetime]
AuditWriter = Callable[..., None]
Decrypt = Callable[[Any], Optional[str]]
MediaUrl = Callable[[Mapping[str, Any]], Optional[str]]


class PublishError(Exception):
    def __init__(self, code: str, status: int = 400, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


def publish_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(PUBLISH_FLAG, environ)


def require_publish(environ: Mapping[str, str] | None = None) -> None:
    if not publish_enabled(environ):
        raise PublishError("content_publish_disabled", 404)


def publish_gate_check(environ: Mapping[str, str] | None = None) -> bool:
    """E8 hook. Only the publish flag is checked here; E9 will attach K0/K1/K2/K6."""
    return publish_enabled(environ)


def _now(clock: Clock | None) -> datetime:
    moment = clock() if clock else datetime.now(timezone.utc)
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def _json(value: Any, fallback: Any) -> Any:
    if value is None:
        return fallback
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return fallback
    return fallback


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _as_dt(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str):
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def parse_filter_instant(value: str | None) -> datetime | None:
    """List filters accept a real timestamp. A bad string is a client error, not a 500."""
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise PublishError("planned_at_invalid", 400)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise PublishError("planned_at_invalid", 400) from exc
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def parse_reschedule_instant(value: str) -> datetime:
    """Reschedule requires a full ISO-8601 instant with a time and a timezone."""
    if not isinstance(value, str) or "T" not in value:
        raise PublishError("planned_at_invalid", 400)
    if not (value.endswith("Z") or "+" in value[10:] or value.count("-") > 2):
        raise PublishError("planned_at_invalid", 400)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise PublishError("planned_at_invalid", 400) from exc
    if parsed.tzinfo is None:
        raise PublishError("planned_at_invalid", 400)
    return parsed.astimezone(timezone.utc)


SAFE_POLICY = {
    "publishing.fb_mode": "meta_scheduled",
    "publishing.fb_push_ahead_hours": 24,
    "publishing.fb_meta_min_lead_minutes": 10,
    "publishing.fb_meta_max_days": 30,
    "publishing.fb_reels_max_days": 29,
    "publishing.fb_reels_daily_limit": 30,
    "publishing.ig_container_lead_minutes": 30,
    "publishing.ig_quota_source": "content_publishing_limit",
    "publishing.ig_quota_reserve": None,
    "publishing.scheduler_tick_seconds": 30,
    "publishing.max_late_minutes": None,
    "publishing.max_attempts": 5,
    "publishing.retry_backoff_seconds": 60,
    "publishing.lease_seconds": 300,
    "publishing.ig_status_poll_seconds": 60,
    "publishing.kill_sla_seconds": 60,
    "publishing.breaker_consecutive_failures": 3,
    "ai_disclosure.require_verified_before_publish": True,
    "ai_disclosure.fb_feed_method": "edit_after_create_then_verify_or_manual",
}


def publishing_policy(raw: Mapping[str, Any] | None) -> dict[str, Any]:
    values = dict(SAFE_POLICY)
    source = dict(raw or {})
    for key, default in SAFE_POLICY.items():
        if key in source:
            values[key] = source[key]
        elif key.split(".", 1)[-1] in source:
            values[key] = source[key.split(".", 1)[-1]]
    lead = values.get("publishing.ig_container_lead_minutes")
    try:
        lead_n = int(lead)
    except (TypeError, ValueError):
        lead_n = 0
    if lead_n <= 0 or lead_n >= 1440:
        logger.warning("publishing.ig_container_lead_minutes invalid; using safe default")
        values["publishing.ig_container_lead_minutes"] = 30
    try:
        ahead = int(values.get("publishing.fb_push_ahead_hours"))
    except (TypeError, ValueError):
        ahead = 24
    if ahead <= 0 or ahead > 30 * 24:
        logger.warning("publishing.fb_push_ahead_hours invalid; using safe default")
        values["publishing.fb_push_ahead_hours"] = 24
    mode = str(values.get("publishing.fb_mode") or "")
    if mode not in {"meta_scheduled", "internal_publish"}:
        values["publishing.fb_mode"] = "meta_scheduled"
    return values


def classify_graph_error(meta_code: int | None, http_status: int | None) -> str:
    if meta_code in {4, 17, 32, 613, 80004}:
        return "E_RATE_LIMIT"
    if meta_code == 190:
        return "E_AUTH"
    if http_status is not None and http_status >= 500:
        return "E_TRANSIENT"
    if meta_code:
        return "E_META_VALIDATION"
    if http_status is None:
        return "E_TRANSIENT"
    return "E_META_VALIDATION"


def idempotency_key(tenant: str, item_id: str, variant_id: str | None, target_id: str, fingerprint: str) -> str:
    raw = f"{tenant}|{item_id}|{variant_id or ''}|{target_id}|{fingerprint}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _public_job(row: Mapping[str, Any], attempts: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    body = {
        "id": str(row["id"]),
        "client_id": str(row["client_id"]),
        "content_item_id": str(row["content_item_id"]),
        "variant_id": str(row["variant_id"]) if row.get("variant_id") else None,
        "approval_id": str(row["approval_id"]),
        "target_id": str(row["target_id"]),
        "channel": row.get("channel"),
        "format": row.get("format"),
        "planned_at": _iso(row.get("planned_at")),
        "mode": row.get("mode"),
        "state": row.get("state"),
        "hold_reason": row.get("hold_reason"),
        "resume_state": row.get("resume_state"),
        "priority": row.get("priority"),
        "meta_object_id": row.get("meta_object_id"),
        "container_id": row.get("container_id"),
        "permalink": row.get("permalink"),
        "published_at": _iso(row.get("published_at")),
        "delay_seconds": row.get("delay_seconds"),
        "ai_disclosure_required": bool(row.get("ai_disclosure_required")),
        "ai_disclosure_verified": bool(row.get("ai_disclosure_verified")),
        "ai_disclosure_method": row.get("ai_disclosure_method"),
        "ai_disclosure_confirmed_by": row.get("ai_disclosure_confirmed_by"),
        "ai_disclosure_confirmed_at": _iso(row.get("ai_disclosure_confirmed_at")),
        "attempt_count": row.get("attempt_count"),
        "next_attempt_at": _iso(row.get("next_attempt_at")),
        "late_override": bool(row.get("late_override")),
        "last_error_code": row.get("last_error_code"),
        "cancel_reason": row.get("cancel_reason"),
        "created_at": _iso(row.get("created_at")),
        "updated_at": _iso(row.get("updated_at")),
    }
    if attempts is not None:
        body["attempts"] = attempts
    return body


def _public_attempt(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "attempt_no": row.get("attempt_no"),
        "step": row.get("step"),
        "request_method": row.get("request_method"),
        "request_path": row.get("request_path"),
        "outcome": row.get("outcome"),
        "http_status": row.get("http_status"),
        "error_code": row.get("error_code"),
        "meta_error_code": row.get("meta_error_code"),
        "meta_error_subcode": row.get("meta_error_subcode"),
        "started_at": _iso(row.get("started_at")),
        "finished_at": _iso(row.get("finished_at")),
    }


class ContentPublish:
    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        clock: Clock | None = None,
        environ: Mapping[str, str] | None = None,
        decrypt: Decrypt | None = None,
        media_url: MediaUrl | None = None,
        audit_writer: AuditWriter | None = None,
        transport: Any = None,
    ) -> None:
        self._connect = connect
        self._clock = clock
        self._environ = environ
        self._decrypt = decrypt
        self._media_url = media_url
        self._audit_writer = audit_writer
        self._transport = transport

    def _approval(self) -> ContentApproval:
        return ContentApproval(self._connect, clock=self._clock, environ=self._environ)

    def _scope(self, cur: Any, tenant: str, client: str | None) -> None:
        cur.execute(
            """
            SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true),
                   set_config('app.client_id', %s, true)
            """,
            (tenant, client or ""),
        )

    def _caps(self, cur: Any, tenant: str, user_ref: str) -> set[str]:
        cur.execute(
            """
            SELECT t.caps
            FROM tenant_role_assignments a
            JOIN tenant_role_templates t ON t.role_code = a.role_code
            WHERE a.tenant_id = %s::uuid AND a.user_ref = %s
            """,
            (tenant, user_ref),
        )
        caps: set[str] = set()
        for (raw,) in cur.fetchall():
            values = raw if isinstance(raw, list) else json.loads(raw or "[]")
            caps.update(str(item) for item in values)
        return caps

    def _require_view(self, cur: Any, tenant: str, actor: str) -> set[str]:
        caps = self._caps(cur, tenant, actor)
        if VIEW_CAP not in caps and MANAGE_CAP not in caps:
            raise PublishError("forbidden", 403)
        return caps

    def _require_manage(self, cur: Any, tenant: str, actor: str) -> set[str]:
        caps = self._caps(cur, tenant, actor)
        if MANAGE_CAP not in caps:
            raise PublishError("forbidden", 403)
        return caps

    def _scope_allows(self, client_scope: Any, client_id: str) -> bool:
        if client_scope == "*":
            return True
        if not client_scope:
            return False
        return str(client_id).lower() in {str(item).lower() for item in client_scope}

    def _db_error(self, exc: Exception) -> PublishError:
        code = getattr(exc, "pgcode", None)
        if code == "23505":
            return PublishError("conflict", 409)
        if code == "23503":
            return PublishError("not_found", 404)
        if code in {"23502", "23514", "22P02", "22007", "22008", "22023"}:
            return PublishError("content_publish_failed", 400)
        raise exc

    def _audit(self, cur: Any, tenant: str, actor: str, action: str, object_ref: str,
               after: Mapping[str, Any] | None = None) -> None:
        safe = {key: after[key] for key in (after or {}) if "token" not in key.lower()}
        if self._audit_writer is not None:
            self._audit_writer(cur, tenant, actor, action, object_ref, safe)
            return
        if not audit_log_enabled():
            return
        cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (tenant,))
        cur.execute(
            """
            SELECT seq, hash FROM meta_agent_audit_log
            WHERE tenant_id = %s::uuid ORDER BY seq DESC LIMIT 1
            """,
            (tenant,),
        )
        last = cur.fetchone()
        prev = str(last[1]) if last else GENESIS_HASH
        seq = int(last[0]) + 1 if last else 1
        created = _now(self._clock).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        row = {
            "seq": seq, "tenant_id": tenant, "actor": actor, "action": action, "object_ref": object_ref,
            "before": None, "after": dict(safe), "request_id": None, "created_at": created, "prev_hash": prev,
        }
        digest = chain_hash(prev, canonical_record(row))
        cur.execute(
            """
            INSERT INTO meta_agent_audit_log (
                id, tenant_id, seq, actor, action, object_ref, before_state, after_state,
                request_id, prev_hash, hash, created_at
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, NULL, %s::jsonb, NULL, %s, %s, %s
            )
            """,
            (str(uuid.uuid4()), tenant, seq, actor, action, object_ref,
             json.dumps(safe, default=str), prev, digest, created),
        )

    def decrypt_blob(self, blob: Any) -> str | None:
        if self._decrypt is not None:
            return self._decrypt(blob)
        if blob is None:
            return None
        ring = load_key_ring(self._environ)
        if ring is not None:
            return decrypt_token_versioned(blob, ring, environ=self._environ).token
        return decrypt_token(blob)

    def resolve_media_url(self, asset: Mapping[str, Any]) -> str | None:
        if self._media_url is None:
            return None
        url = self._media_url(asset)
        if not url or not str(url).startswith("https://"):
            return None
        return str(url)

    def staff_caps(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_publish(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                caps = sorted(self._caps(cur, tenant, actor))
            conn.commit()
        finally:
            conn.close()
        scope: Any = "*" if client_scope == "*" else [str(item) for item in (client_scope or [])]
        return {"caps": caps, "client_scope": scope}

    def _row(self, cur: Any) -> dict[str, Any] | None:
        raw = cur.fetchone()
        if raw is None:
            return None
        return dict(zip([d[0] for d in cur.description], raw))

    def _load_job(self, cur: Any, tenant: str, job_id: str, *, for_update: bool = False) -> dict[str, Any]:
        lock = " FOR UPDATE" if for_update else ""
        cur.execute(
            f"SELECT * FROM publish_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid{lock}",
            (tenant, job_id),
        )
        row = self._row(cur)
        if row is None:
            raise PublishError("not_found", 404)
        return row

    def list_jobs(self, tenant: str, actor: str, *, client_id: str | None = None, state: str | None = None,
                  planned_from: str | None = None, planned_to: str | None = None, target_id: str | None = None,
                  client_scope: Any = "*") -> dict[str, Any]:
        require_publish(self._environ)
        if client_id and not self._scope_allows(client_scope, client_id):
            raise PublishError("not_found", 404)
        if client_scope != "*" and not client_scope:
            return {"jobs": []}
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client_id)
                self._require_view(cur, tenant, actor)
                sql = "SELECT * FROM publish_jobs WHERE tenant_id = %s::uuid"
                params: list[Any] = [tenant]
                if client_id:
                    sql += " AND client_id = %s::uuid"
                    params.append(client_id)
                elif client_scope != "*":
                    ids = [str(item) for item in client_scope]
                    sql += " AND client_id = ANY(%s::uuid[])"
                    params.append(ids)
                if state:
                    sql += " AND state = %s"
                    params.append(state)
                if planned_from:
                    sql += " AND planned_at >= %s"
                    params.append(parse_filter_instant(planned_from))
                if planned_to:
                    sql += " AND planned_at <= %s"
                    params.append(parse_filter_instant(planned_to))
                if target_id:
                    sql += " AND target_id = %s::uuid"
                    params.append(target_id)
                sql += " ORDER BY planned_at, created_at"
                cur.execute(sql, params)
                names = [d[0] for d in cur.description]
                jobs = [_public_job(dict(zip(names, row))) for row in cur.fetchall()]
                if jobs:
                    cur.execute(
                        """
                        SELECT DISTINCT ON (job_id) *
                          FROM publish_attempts
                         WHERE tenant_id = %s::uuid
                           AND job_id = ANY(%s::uuid[])
                         ORDER BY job_id, attempt_no DESC, created_at DESC
                        """,
                        (tenant, [job["id"] for job in jobs]),
                    )
                    attempt_names = [d[0] for d in cur.description]
                    latest = {
                        str(row[attempt_names.index("job_id")]): _public_attempt(dict(zip(attempt_names, row)))
                        for row in cur.fetchall()
                    }
                    for job in jobs:
                        job["last_attempt"] = latest.get(job["id"])
            conn.commit()
        finally:
            conn.close()
        return {"jobs": jobs}

    def get_job(self, tenant: str, actor: str, job_id: str, *, client_id: str,
                client_scope: Any = "*") -> dict[str, Any]:
        require_publish(self._environ)
        if not self._scope_allows(client_scope, client_id):
            raise PublishError("not_found", 404)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client_id)
                self._require_view(cur, tenant, actor)
                job = self._load_job(cur, tenant, job_id)
                if str(job["client_id"]) != client_id:
                    raise PublishError("not_found", 404)
                cur.execute(
                    """
                    SELECT * FROM publish_attempts
                    WHERE tenant_id = %s::uuid AND job_id = %s::uuid
                    ORDER BY attempt_no, created_at
                    """,
                    (tenant, job_id),
                )
                names = [d[0] for d in cur.description]
                attempts = [_public_attempt(dict(zip(names, row))) for row in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        return _public_job(job, attempts)

    def _revoke_auto_block(self, cur: Any, tenant: str, client: str, item_id: str,
                           variant_id: str | None, error_code: str) -> None:
        from ptt_meta.content_ca1_auto import persist_auto_recheck_block

        persist_auto_recheck_block(
            self, tenant, client, item_id, variant_id, error_code, cur=cur,
        )

    def _persist_auto_block_after_rollback(self, tenant: str, client: str, item_id: str,
                                           variant_id: str | None, error_code: str) -> None:
        from ptt_meta.content_ca1_auto import persist_auto_recheck_block

        persist_auto_recheck_block(self, tenant, client, item_id, variant_id, error_code)

    def _cancel_superseded_after_rollback(self, tenant: str, client: str, item_id: str,
                                          variant_id: str | None) -> None:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._latest_approval(cur, tenant, item_id, variant_id)
                approval = self._approval()
                subject, _assets, _ctx = approval._load_subject(cur, tenant, client, item_id, variant_id)
                current = str(subject.get("fingerprint") or "")
                cur.execute(
                    """
                    SELECT *
                      FROM publish_jobs
                     WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
                       AND variant_id IS NOT DISTINCT FROM %s
                       AND state IN ('QUEUED', 'ON_HOLD')
                     ORDER BY created_at
                     FOR UPDATE
                    """,
                    (tenant, item_id, variant_id),
                )
                names = [d[0] for d in cur.description]
                now = _now(self._clock)
                for raw in cur.fetchall():
                    job = dict(zip(names, raw))
                    if str(job.get("approval_fingerprint") or "") == current:
                        continue
                    if self._protected_publish(cur, job, now):
                        continue
                    cur.execute(
                        """
                        UPDATE publish_jobs
                           SET state = 'CANCELLED', cancel_reason = 'approval_superseded',
                               cancelled_by = 'system', cancelled_at = %s, lease_owner = NULL,
                               lease_expires_at = NULL, hold_reason = NULL, resume_state = NULL,
                               updated_at = %s
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                           AND state IN ('QUEUED', 'ON_HOLD')
                        """,
                        (now, now, tenant, str(job["id"])),
                    )
            conn.commit()
        except Exception:
            conn.rollback()
            logger.error("superseded publish job cancel failed")
            raise
        finally:
            conn.close()

    def _lock_item_target(self, cur: Any, tenant: str, item_id: str, variant_id: str | None,
                          target_id: str) -> None:
        cur.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            (f"publish_target:{tenant}:{item_id}:{variant_id or ''}:{target_id}",),
        )

    def unknown_write_pending(self, cur: Any, job: Mapping[str, Any]) -> bool:
        hold = str(job.get("hold_reason") or "")
        if hold in UNCERTAIN_HOLDS:
            return True
        if str(job.get("last_error_code") or "") == "transport_unknown":
            return True
        cur.execute(
            """
            SELECT outcome, step FROM publish_attempts
             WHERE tenant_id = %s::uuid AND job_id = %s::uuid
               AND (
                    step = ANY(%s)
                    OR step LIKE 'fb_photo%%'
                    OR step LIKE 'ig_container_child%%'
               )
             ORDER BY created_at DESC, attempt_no DESC LIMIT 1
            """,
            (str(job["tenant_id"]), str(job["id"]), list(WRITE_STEPS)),
        )
        row = cur.fetchone()
        if not row or row[0] != "unknown":
            return False
        step = str(row[1] or "")
        return step in WRITE_STEPS or step.startswith("fb_photo") or step.startswith("ig_container_child")

    def _protected_publish(self, cur: Any, job: Mapping[str, Any], now: datetime) -> bool:
        expires = _as_dt(job.get("lease_expires_at"))
        if job.get("lease_owner") and expires is not None and expires > now:
            return True
        if str(job.get("state") or "") in {"META_SCHEDULED", "CONTAINER_CREATED"}:
            return True
        return self.unknown_write_pending(cur, job)

    def cancel_unpublished_jobs(self, cur: Any, tenant: str, item_id: str, variant_id: str | None, *,
                                reason: str, actor: str, target_id: str | None = None) -> None:
        now = _now(self._clock)
        sql = """
            SELECT * FROM publish_jobs
             WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
               AND variant_id IS NOT DISTINCT FROM %s
               AND state IN ('QUEUED', 'ON_HOLD')
             ORDER BY created_at
             FOR UPDATE
        """
        params: list[Any] = [tenant, item_id, variant_id]
        if target_id:
            sql = """
            SELECT * FROM publish_jobs
             WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
               AND variant_id IS NOT DISTINCT FROM %s
               AND target_id = %s::uuid
               AND state IN ('QUEUED', 'ON_HOLD')
             ORDER BY created_at
             FOR UPDATE
            """
            params.append(target_id)
        cur.execute(sql, params)
        names = [d[0] for d in cur.description]
        for raw in cur.fetchall():
            job = dict(zip(names, raw))
            if self._protected_publish(cur, job, now):
                continue
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'CANCELLED', cancel_reason = %s, cancelled_by = %s, cancelled_at = %s,
                       lease_owner = NULL, lease_expires_at = NULL, hold_reason = NULL, resume_state = NULL,
                       updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                   AND state IN ('QUEUED', 'ON_HOLD')
                """,
                (reason, actor, now, now, tenant, str(job["id"])),
            )

    def _unfinished_target_jobs(self, cur: Any, tenant: str, item_id: str, variant_id: str | None,
                                target_id: str) -> list[dict[str, Any]]:
        cur.execute(
            """
            SELECT * FROM publish_jobs
             WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
               AND variant_id IS NOT DISTINCT FROM %s
               AND target_id = %s::uuid
               AND state NOT IN ('CANCELLED', 'FAILED', 'PUBLISHED')
             ORDER BY created_at
             FOR UPDATE
            """,
            (tenant, item_id, variant_id, target_id),
        )
        names = [d[0] for d in cur.description]
        return [dict(zip(names, row)) for row in cur.fetchall()]

    def _retire_stale_target_jobs(self, cur: Any, tenant: str, item_id: str, variant_id: str | None,
                                 target_id: str, fingerprint: str, actor: str) -> dict[str, Any] | None:
        kept: dict[str, Any] | None = None
        now = _now(self._clock)
        for job in self._unfinished_target_jobs(cur, tenant, item_id, variant_id, target_id):
            same = str(job.get("approval_fingerprint") or "") == fingerprint
            state = str(job.get("state") or "")
            if same:
                if kept is None:
                    kept = job
                    continue
                if state in {"QUEUED", "ON_HOLD"}:
                    if self._protected_publish(cur, job, now):
                        continue
                    self._refuse_in_flight(job, now)
                    cur.execute(
                        """
                        UPDATE publish_jobs
                           SET state = 'CANCELLED', cancel_reason = 'duplicate_target', cancelled_by = %s,
                               cancelled_at = %s, lease_owner = NULL, lease_expires_at = NULL,
                               hold_reason = NULL, resume_state = NULL, updated_at = %s
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        """,
                        (actor, now, now, tenant, str(job["id"])),
                    )
                continue
            if state in {"META_SCHEDULED", "CONTAINER_CREATED"} or self._protected_publish(cur, job, now):
                raise PublishError("job_in_flight", 409)
            if state in {"QUEUED", "ON_HOLD"}:
                self._refuse_in_flight(job, now)
                cur.execute(
                    """
                    UPDATE publish_jobs
                       SET state = 'CANCELLED', cancel_reason = 'approval_superseded', cancelled_by = %s,
                           cancelled_at = %s, lease_owner = NULL, lease_expires_at = NULL,
                           hold_reason = NULL, resume_state = NULL, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (actor, now, now, tenant, str(job["id"])),
                )
        return kept

    def _latest_approval(self, cur: Any, tenant: str, item_id: str, variant_id: str | None) -> dict[str, Any]:
        if variant_id:
            cur.execute(
                """
                SELECT id::text FROM content_approvals
                WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid AND variant_id = %s::uuid
                ORDER BY created_at DESC LIMIT 1
                """,
                (tenant, item_id, variant_id),
            )
        else:
            cur.execute(
                """
                SELECT id::text FROM content_approvals
                WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid AND variant_id IS NULL
                ORDER BY created_at DESC LIMIT 1
                """,
                (tenant, item_id),
            )
        row = cur.fetchone()
        if row is None:
            raise PublishError("not_approved", 409)
        return self._approval()._lock(cur, tenant, row[0])

    def recheck(self, conn: Any, cur: Any, tenant: str, client: str, item_id: str,
                variant_id: str | None, target_id: str, *, planned_at: datetime | None = None,
                require_future: bool = True) -> dict[str, Any]:
        approval = self._approval()
        cycle = self._latest_approval(cur, tenant, item_id, variant_id)
        if cycle["client_id"] != client:
            raise PublishError("not_found", 404)
        now = _now(self._clock)
        expires = _as_dt(cycle.get("approval_expires_at"))
        if cycle["state"] != "APPROVED":
            raise PublishError("not_approved", 409)
        if expires and now >= expires:
            # E6 defaults approval_expires_at to planned_at. A job already queued
            # must still publish or read back at that slot.
            slot_ok = (not require_future) and planned_at is not None and expires >= planned_at
            if not slot_ok:
                raise PublishError("not_approved", 409)
        subject, assets, _ctx = approval._load_subject(cur, tenant, client, item_id, variant_id)
        if cycle.get("fingerprint") != subject.get("fingerprint"):
            self._revoke_auto_block(cur, tenant, client, item_id, variant_id, "fingerprint_mismatch")
            raise PublishError("fingerprint_mismatch", 409)
        if not compliance_enabled(self._environ):
            self._revoke_auto_block(cur, tenant, client, item_id, variant_id, "compliance_not_pass")
            raise PublishError("compliance_not_pass", 409)
        gate = content_compliance_gate(
            conn, tenant_id=tenant, client_id=client, item_id=item_id, variant_id=variant_id,
        )
        if not gate.get("allowed"):
            self._revoke_auto_block(cur, tenant, client, item_id, variant_id, "compliance_not_pass")
            raise PublishError("compliance_not_pass", 409)
        try:
            approval._publish_gates(cur, tenant, client, subject, assets)
        except ApprovalError as exc:
            self._revoke_auto_block(cur, tenant, client, item_id, variant_id, exc.code)
            raise PublishError(exc.code, 409) from exc
        if approval._crisis_active(cur, tenant, client):
            self._revoke_auto_block(cur, tenant, client, item_id, variant_id, "crisis_mode_active")
            raise PublishError("crisis_mode_active", 409)
        from ptt_meta.content_ca1_auto import recheck_auto

        recheck_auto(self, conn, cur, tenant, client, cycle)
        policy = load_approval_policy(cur, tenant, client)
        effective = approval._effective_level(cur, tenant, client, subject, assets, policy)
        if LEVEL_RANK[effective["level"]] > LEVEL_RANK.get(cycle["level"], 0):
            self._revoke_auto_block(cur, tenant, client, item_id, variant_id, "level_raised")
            raise PublishError("level_raised", 409)
        cur.execute(
            """
            SELECT c.planned_at, c.channel, i.format, i.caption, i.ai_disclosure_required
            FROM content_items i
            LEFT JOIN content_calendar c ON c.tenant_id = i.tenant_id AND c.id = i.calendar_id
            WHERE i.tenant_id = %s::uuid AND i.id = %s::uuid AND i.client_id = %s::uuid
            """,
            (tenant, item_id, client),
        )
        item = cur.fetchone()
        if item is None:
            raise PublishError("not_found", 404)
        calendar_planned, calendar_channel, fmt, caption, disclosure = item
        planned = planned_at or _as_dt(calendar_planned)
        if planned is None:
            raise PublishError("planned_at_missing", 409)
        if require_future and planned <= now:
            raise PublishError("planned_at_passed", 409)
        cur.execute(
            "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, target_id),
        )
        target = self._row(cur)
        if target is None or str(target["client_id"]) != client:
            raise PublishError("not_found", 404)
        if str(target.get("channel")) != str(calendar_channel):
            raise PublishError("channel_mismatch", 409)
        if str(target.get("status")) != "connected":
            raise PublishError("target_not_ready", 409)
        cur.execute(
            "SELECT * FROM meta_connections WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, str(target["connection_id"])),
        )
        connection = self._row(cur)
        if connection is None or str(connection.get("status")) == "disconnected":
            raise PublishError("target_not_ready", 409)
        token_blob = target.get("page_token_encrypted") if target.get("channel") == "fb_page" else connection.get("token_encrypted")
        if not token_blob:
            raise PublishError("target_not_ready", 409)
        findings = evaluate_target(
            target, connection, clock=self._clock, environ=self._environ,
            linked_ig=False,
        )
        if not aud33_clean(target, findings):
            raise PublishError("aud33_not_clean", 409)
        channel = str(target["channel"])
        allowed = FB_FORMATS if channel == "fb_page" else IG_FORMATS
        if str(fmt) not in allowed:
            raise PublishError("format_unsupported", 409)
        if channel == "ig" and str(fmt) in {"photo", "carousel"}:
            for asset in assets:
                mime = str(asset.get("mime") or "")
                ratio = str(asset.get("aspect_ratio") or "")
                if mime.startswith("image/") and mime not in {"image/jpeg", "image/jpg"}:
                    raise PublishError("format_unsupported", 409)
                if str(fmt) == "photo" and ratio == "9:16":
                    raise PublishError("format_unsupported", 409)
        content_policy = publishing_policy(load_content_policy(cur, tenant, client))
        mode = "ig_two_step" if channel == "ig" else str(content_policy["publishing.fb_mode"])
        needs_disclosure = bool(disclosure) or any(
            asset.get("origin") in {"ai_generated", "ai_edited"} for asset in assets
        )
        return {
            "cycle": cycle,
            "subject": subject,
            "assets": assets,
            "target": target,
            "connection": connection,
            "planned_at": planned,
            "channel": channel,
            "format": fmt,
            "caption": caption,
            "mode": mode,
            "policy": content_policy,
            "ai_disclosure_required": needs_disclosure,
            "fingerprint": subject.get("fingerprint"),
        }

    def enqueue(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
                client_scope: Any = "*") -> dict[str, Any]:
        require_publish(self._environ)
        client = str(payload.get("client_id") or "")
        item_id = str(payload.get("content_item_id") or "")
        target_id = str(payload.get("target_id") or "")
        variant_id = str(payload.get("variant_id") or "") or None
        if not self._scope_allows(client_scope, client):
            raise PublishError("not_found", 404)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_manage(cur, tenant, actor)
                self._lock_item_target(cur, tenant, item_id, variant_id, target_id)
                checked = self.recheck(conn, cur, tenant, client, item_id, variant_id, target_id)
                existing = self._retire_stale_target_jobs(
                    cur, tenant, item_id, variant_id, target_id, str(checked["fingerprint"]), actor,
                )
                if existing is not None:
                    conn.commit()
                    body = _public_job(existing)
                    body["idempotent"] = True
                    return body
                key = idempotency_key(tenant, item_id, variant_id, target_id, str(checked["fingerprint"]))
                job_id = str(uuid.uuid4())
                now = _now(self._clock)
                try:
                    cur.execute(
                        """
                        INSERT INTO publish_jobs (
                            id, tenant_id, client_id, content_item_id, variant_id, approval_id,
                            approval_fingerprint, target_id, channel, format, planned_at, mode,
                            state, idempotency_key, ai_disclosure_required, next_attempt_at,
                            created_by, created_at, updated_at
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s::uuid,
                            %s, %s::uuid, %s, %s, %s, %s,
                            'QUEUED', %s, %s, %s,
                            %s, %s, %s
                        )
                        """,
                        (
                            job_id, tenant, client, item_id, variant_id, checked["cycle"]["id"],
                            checked["fingerprint"], target_id, checked["channel"], checked["format"],
                            checked["planned_at"], checked["mode"], key, checked["ai_disclosure_required"],
                            now, actor, now, now,
                        ),
                    )
                except Exception as exc:
                    conn.rollback()
                    with conn.cursor() as cur2:
                        self._scope(cur2, tenant, client)
                        self._lock_item_target(cur2, tenant, item_id, variant_id, target_id)
                        self._latest_approval(cur2, tenant, item_id, variant_id)
                        raced = self._retire_stale_target_jobs(
                            cur2, tenant, item_id, variant_id, target_id, str(checked["fingerprint"]), actor,
                        )
                        if raced is None:
                            cur2.execute(
                                """
                                SELECT * FROM publish_jobs
                                WHERE tenant_id = %s::uuid AND idempotency_key = %s
                                  AND state NOT IN ('CANCELLED', 'FAILED')
                                """,
                                (tenant, key),
                            )
                            raced = self._row(cur2)
                    if raced is not None:
                        conn.commit()
                        body = _public_job(raced)
                        body["idempotent"] = True
                        return body
                    raise self._db_error(exc) from exc
                self._audit(cur, tenant, actor, "content_publish.enqueue", job_id, {"state": "QUEUED"})
                job = self._load_job(cur, tenant, job_id)
            conn.commit()
        except PublishError as exc:
            conn.rollback()
            self._persist_auto_block_after_rollback(tenant, client, item_id, variant_id, exc.code)
            raise
        except Exception as exc:
            conn.rollback()
            raise self._db_error(exc) from exc
        finally:
            conn.close()
        body = _public_job(job)
        body["idempotent"] = False
        return body

    def _mutate_job(self, tenant: str, actor: str, job_id: str, client_scope: Any,
                    worker: Callable[[Any, Any, dict[str, Any]], dict[str, Any]]) -> dict[str, Any]:
        require_publish(self._environ)
        conn = self._connect()
        job: dict[str, Any] | None = None
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_manage(cur, tenant, actor)
                peeked = self._load_job(cur, tenant, job_id)
                if not self._scope_allows(client_scope, str(peeked["client_id"])):
                    raise PublishError("not_found", 404)
                self._scope(cur, tenant, str(peeked["client_id"]))
                variant_id = str(peeked["variant_id"]) if peeked.get("variant_id") else None
                self._lock_item_target(
                    cur, tenant, str(peeked["content_item_id"]), variant_id, str(peeked["target_id"]),
                )
                self._latest_approval(cur, tenant, str(peeked["content_item_id"]), variant_id)
                job = self._load_job(cur, tenant, job_id, for_update=True)
                if (
                    str(job["client_id"]) != str(peeked["client_id"])
                    or str(job["content_item_id"]) != str(peeked["content_item_id"])
                    or str(job["target_id"]) != str(peeked["target_id"])
                ):
                    raise PublishError("not_found", 404)
                result = worker(conn, cur, job)
            conn.commit()
        except PublishError as exc:
            conn.rollback()
            if job is not None:
                self._persist_auto_block_after_rollback(
                    tenant, str(job["client_id"]), str(job["content_item_id"]),
                    str(job["variant_id"]) if job.get("variant_id") else None, exc.code,
                )
                if exc.code == "fingerprint_mismatch":
                    self._cancel_superseded_after_rollback(
                        tenant, str(job["client_id"]), str(job["content_item_id"]),
                        str(job["variant_id"]) if job.get("variant_id") else None,
                    )
            raise
        except Exception as exc:
            conn.rollback()
            raise self._db_error(exc) from exc
        finally:
            conn.close()
        return result

    def _refuse_in_flight(self, job: Mapping[str, Any], now: datetime) -> None:
        expires = _as_dt(job.get("lease_expires_at"))
        if job.get("lease_owner") and expires is not None and expires > now:
            raise PublishError("job_in_flight", 409)

    def cancel(self, tenant: str, actor: str, job_id: str, *, reason: str = "",
               client_scope: Any = "*") -> dict[str, Any]:
        def work(conn: Any, cur: Any, job: dict[str, Any]) -> dict[str, Any]:
            from ptt_meta.content_kill import safety_enabled

            if job["state"] == "META_SCHEDULED":
                if not safety_enabled(self._environ):
                    raise PublishError("already_on_meta_cancel_in_e9", 409)
                now = _now(self._clock)
                self._refuse_in_flight(job, now)
                from ptt_meta.content_publish_queue import PublishQueue

                outcome = PublishQueue(self, transport=self._transport).cancel_scheduled_on_meta(
                    conn, cur, job, reason=reason or "cancelled", actor=actor, user_cancel=True,
                )
                if outcome != "cancelled_on_meta":
                    raise PublishError(outcome, 409)
                return _public_job(self._load_job(cur, tenant, job_id))
            if job["state"] == "PUBLISHED":
                raise PublishError("already_published", 409)
            if job["state"] in {"CANCELLED", "FAILED"}:
                raise PublishError("not_cancellable", 409)
            if job["state"] not in UNPUSHED_STATES and job["state"] != "QUEUED":
                raise PublishError("not_cancellable", 409)
            now = _now(self._clock)
            self._refuse_in_flight(job, now)
            if self.unknown_write_pending(cur, job):
                raise PublishError("unknown_write_needs_review", 409)
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'CANCELLED', cancel_reason = %s, cancelled_by = %s, cancelled_at = %s,
                       lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (reason or "cancelled", actor, now, now, tenant, job_id),
            )
            self._audit(cur, tenant, actor, "content_publish.cancel", job_id, {"state": "CANCELLED"})
            return _public_job(self._load_job(cur, tenant, job_id))

        return self._mutate_job(tenant, actor, job_id, client_scope, work)

    def reschedule(self, tenant: str, actor: str, job_id: str, planned_at: str, *,
                   client_scope: Any = "*") -> dict[str, Any]:
        planned = parse_reschedule_instant(planned_at)
        if planned <= _now(self._clock):
            raise PublishError("planned_at_passed", 400)

        def work(conn: Any, cur: Any, job: dict[str, Any]) -> dict[str, Any]:
            from ptt_meta.content_kill import safety_enabled

            if job["state"] == "META_SCHEDULED":
                if not safety_enabled(self._environ):
                    raise PublishError("already_on_meta_cancel_in_e9", 409)
                self._refuse_in_flight(job, _now(self._clock))
            elif job["state"] == "PUBLISHED":
                raise PublishError("already_published", 409)
            elif job["state"] not in UNPUSHED_STATES:
                raise PublishError("not_reschedulable", 409)
            else:
                self._refuse_in_flight(job, _now(self._clock))
            policy = publishing_policy(load_content_policy(cur, tenant, str(job["client_id"])))
            horizon = _now(self._clock) + timedelta(days=int(policy["publishing.fb_meta_max_days"]))
            if planned > horizon:
                raise PublishError("planned_at_too_far", 400)
            self.recheck(
                conn, cur, tenant, str(job["client_id"]), str(job["content_item_id"]),
                str(job["variant_id"]) if job.get("variant_id") else None,
                str(job["target_id"]), planned_at=planned, require_future=True,
            )
            if job["state"] == "META_SCHEDULED":
                from ptt_meta.content_publish_queue import PublishQueue

                outcome = PublishQueue(self, transport=self._transport).cancel_scheduled_on_meta(
                    conn, cur, job, reason="reschedule", actor=actor, user_cancel=False,
                )
                if outcome != "cancelled_on_meta":
                    raise PublishError(outcome, 409)
                job = self._load_job(cur, tenant, job_id, for_update=True)
            if job["state"] == "PUBLISHED":
                raise PublishError("already_published", 409)
            if job["state"] not in UNPUSHED_STATES and job["state"] != "QUEUED":
                raise PublishError("not_reschedulable", 409)
            self._refuse_in_flight(job, _now(self._clock))
            now = _now(self._clock)
            cur.execute(
                """
                UPDATE publish_jobs
                   SET planned_at = %s, state = 'QUEUED', hold_reason = NULL, resume_state = NULL,
                       next_attempt_at = %s, lease_owner = NULL, lease_expires_at = NULL,
                       late_override = false, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (planned, now, now, tenant, job_id),
            )
            self._audit(cur, tenant, actor, "content_publish.reschedule", job_id, {"planned_at": _iso(planned)})
            return _public_job(self._load_job(cur, tenant, job_id))

        return self._mutate_job(tenant, actor, job_id, client_scope, work)

    def retry(self, tenant: str, actor: str, job_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        def work(conn: Any, cur: Any, job: dict[str, Any]) -> dict[str, Any]:
            if job["state"] not in {"FAILED", "ON_HOLD"}:
                raise PublishError("not_retryable", 409)
            checked = self.recheck(
                conn, cur, tenant, str(job["client_id"]), str(job["content_item_id"]),
                str(job["variant_id"]) if job.get("variant_id") else None,
                str(job["target_id"]), planned_at=_as_dt(job.get("planned_at")), require_future=False,
            )
            if str(job.get("approval_fingerprint") or "") != str(checked.get("fingerprint") or ""):
                now = _now(self._clock)
                if self._protected_publish(cur, job, now):
                    raise PublishError("fingerprint_mismatch", 409)
                if str(job.get("state") or "") in {"QUEUED", "ON_HOLD"}:
                    self._refuse_in_flight(job, now)
                    cur.execute(
                        """
                        UPDATE publish_jobs
                           SET state = 'CANCELLED', cancel_reason = 'approval_superseded', cancelled_by = %s,
                               cancelled_at = %s, lease_owner = NULL, lease_expires_at = NULL,
                               hold_reason = NULL, resume_state = NULL, updated_at = %s
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        """,
                        (actor, now, now, tenant, job_id),
                    )
                raise PublishError("fingerprint_mismatch", 409)
            resume = job.get("resume_state") or "QUEUED"
            if resume not in {"QUEUED", "META_SCHEDULED", "CONTAINER_CREATED"}:
                resume = "QUEUED"
            now = _now(self._clock)
            late_override = bool(job.get("late_override")) or job.get("hold_reason") == "late_needs_decision"
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = %s, hold_reason = NULL, resume_state = NULL, attempt_count = 0,
                       next_attempt_at = %s, last_error_code = NULL, late_override = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (resume, now, late_override, now, tenant, job_id),
            )
            self._audit(cur, tenant, actor, "content_publish.retry", job_id, {"state": resume})
            return _public_job(self._load_job(cur, tenant, job_id))

        return self._mutate_job(tenant, actor, job_id, client_scope, work)

    def confirm_disclosure(self, tenant: str, actor: str, job_id: str, *,
                           client_scope: Any = "*") -> dict[str, Any]:
        def work(conn: Any, cur: Any, job: dict[str, Any]) -> dict[str, Any]:
            if not job.get("ai_disclosure_required"):
                raise PublishError("disclosure_not_required", 409)
            if job["state"] in {"CANCELLED", "FAILED", "PUBLISHED"}:
                raise PublishError("disclosure_not_pending", 409)
            if job["state"] != "ON_HOLD" or job.get("hold_reason") != "ai_disclosure_unverified":
                raise PublishError("disclosure_not_pending", 409)
            self.recheck(
                conn, cur, tenant, str(job["client_id"]), str(job["content_item_id"]),
                str(job["variant_id"]) if job.get("variant_id") else None,
                str(job["target_id"]), planned_at=_as_dt(job.get("planned_at")), require_future=False,
            )
            now = _now(self._clock)
            next_state = job.get("resume_state") or "QUEUED"
            if next_state not in {"QUEUED", "META_SCHEDULED", "CONTAINER_CREATED"}:
                next_state = "QUEUED"
            hold = None
            cur.execute(
                """
                UPDATE publish_jobs
                   SET ai_disclosure_verified = true, ai_disclosure_method = 'manual',
                       ai_disclosure_confirmed_by = %s, ai_disclosure_confirmed_at = %s,
                       state = %s, hold_reason = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (actor, now, next_state, hold, now, tenant, job_id),
            )
            cur.execute(
                """
                SELECT COALESCE(MAX(attempt_no), 0) FROM publish_attempts
                 WHERE tenant_id = %s::uuid AND job_id = %s::uuid
                """,
                (tenant, job_id),
            )
            attempt_no = int(cur.fetchone()[0]) + 1
            cur.execute(
                """
                INSERT INTO publish_attempts (
                    tenant_id, client_id, job_id, attempt_no, step, outcome, started_at, finished_at
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, 'manual_confirm', 'ok', %s, %s)
                """,
                (tenant, str(job["client_id"]), job_id, attempt_no, now, now),
            )
            self._audit(cur, tenant, actor, "content_publish.confirm_disclosure", job_id, {"method": "manual"})
            return _public_job(self._load_job(cur, tenant, job_id))

        return self._mutate_job(tenant, actor, job_id, client_scope, work)
