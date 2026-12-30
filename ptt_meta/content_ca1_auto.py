"""Content Agent E11: conditional CA1 auto-approval.

Runs after the E6 shadow row is written. Flags and tenant opt-in are fail-closed.
QC-16 thresholds stay null until the owner sets them, so a real auto-approval does
not happen on ship. No LLM and no embedding. Graph, clock and token decrypt stay injectable.
"""
from __future__ import annotations

import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.log_mask import mask_text
from ptt_meta.content_approval import (
    ContentApproval,
    template_hash,
    text_shingle_jaccard,
)
from ptt_meta.content_compliance import RULESET, content_compliance_gate
from ptt_meta.content_post_requests import ContentPostRequests, _public
from ptt_meta.content_publish import ContentPublish, PublishError, _as_dt, _now
from ptt_meta.outbox_store import insert_outbox
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, load_content_policy

logger = logging.getLogger(__name__)

CA1_AUTO_FLAG = "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED"
_AUTO_BLOCK_CODES = frozenset({
    "fingerprint_mismatch", "compliance_not_pass", "crisis_mode_active",
    "ca1_auto_recheck_failed", "level_raised", "ai_disclosure_missing",
    "illustration_label_missing",
})
APPROVAL_FLAG = "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED"
DISABLED = "content_ca1_auto_disabled"
VIEW_CAP = "content_ca1_auto:view"
MANAGE_CAP = "content_ca1_auto:manage"
TAKEDOWN_CAP = "content_ca1_auto:quick_takedown"
SYSTEM_ROLE = "system_ca1_auto"
SYSTEM_ACTOR = "system:ca1_auto"
CHECK_KEYS = (
    "compliance_and_template",
    "no_price_claim",
    "no_real_person_or_photoreal",
    "no_sac_or_restricted",
    "trust_score",
    "dedup",
)
CEILING_KEYS = (
    "content_approval.ca1_trust.min_shadow_posts",
    "content_approval.ca1_trust.window_days",
    "content_approval.ca1_trust.min_agreement_rate",
    "content_approval.ca1_auto_max_reject_rate",
    "content_approval.ca1_dedup.max_similarity",
)
Clock = Callable[[], datetime]


class Ca1AutoError(Exception):
    def __init__(self, code: str, status: int = 400, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


def ca1_auto_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(CA1_AUTO_FLAG, environ) and content_flag_enabled(APPROVAL_FLAG, environ)


def _number(value: Any) -> float | None:
    if value is None or isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def clamp_ca1_thresholds(platform: Mapping[str, Any], effective: Mapping[str, Any]) -> tuple[dict[str, Any], bool]:
    """Keep tenant/client values from becoming looser than the platform ceiling.

    Looser means a smaller minimum, a larger maximum, or any number where the
    platform ceiling is still null. A null ceiling stays fail-closed.
    """
    clamped = dict(effective)
    changed = False
    floors = {
        "content_approval.ca1_trust.min_shadow_posts",
        "content_approval.ca1_trust.min_agreement_rate",
    }
    caps = {
        "content_approval.ca1_auto_max_reject_rate",
        "content_approval.ca1_dedup.max_similarity",
    }
    for key in CEILING_KEYS:
        ceiling = _number(platform.get(key))
        current = _number(effective.get(key))
        if ceiling is None:
            if effective.get(key) is not None:
                clamped[key] = None
                changed = True
            continue
        if current is None:
            continue
        if key in floors and current < ceiling:
            clamped[key] = platform.get(key)
            changed = True
        elif key in caps and current > ceiling:
            clamped[key] = platform.get(key)
            changed = True
        elif key == "content_approval.ca1_trust.window_days" and current < ceiling:
            clamped[key] = platform.get(key)
            changed = True
    return clamped, changed


def trust_metrics(outcomes: list[str]) -> dict[str, Any]:
    rows = [str(item) for item in outcomes if item]
    total = len(rows)
    if total == 0:
        return {"shadow_posts": 0, "agreement_rate": None, "reject_rate": None}
    agreed = sum(1 for item in rows if item == "approved_verbatim")
    rejected = sum(1 for item in rows if item == "rejected")
    return {
        "shadow_posts": total,
        "agreement_rate": agreed / total,
        "reject_rate": rejected / total,
    }


def trust_passes(metrics: Mapping[str, Any], limits: Mapping[str, Any]) -> bool:
    if not limits.get("enabled"):
        return False
    minimum = _number(limits.get("min_shadow_posts"))
    agreement = _number(limits.get("min_agreement_rate"))
    reject = _number(limits.get("max_reject_rate"))
    if minimum is None or agreement is None or reject is None:
        return False
    if int(metrics.get("shadow_posts") or 0) < minimum:
        return False
    if metrics.get("agreement_rate") is None or float(metrics["agreement_rate"]) < agreement:
        return False
    if metrics.get("reject_rate") is None or float(metrics["reject_rate"]) > reject:
        return False
    return True


def _defaults() -> dict[str, Any]:
    return {row.key: row.value for row in CONTENT_POLICY_DEFAULTS}


def _platform_policy(cur: Any, tenant: str) -> dict[str, Any]:
    values = _defaults()
    cur.execute(
        """
        SELECT document FROM meta_policies
         WHERE tenant_id = %s::uuid AND active = TRUE AND scope = 'platform'
         ORDER BY version DESC LIMIT 1
        """,
        (tenant,),
    )
    row = cur.fetchone()
    if not row:
        return values
    document = row[0]
    if isinstance(document, str):
        document = json.loads(document or "{}")
    from ptt_meta.policy_params import _content_policy_keys

    values.update(_content_policy_keys(document or {}))
    return values


class ContentCa1Auto:
    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        clock: Clock | None = None,
        environ: Mapping[str, str] | None = None,
        decrypt: Any = None,
        media_url: Any = None,
        transport: Any = None,
    ) -> None:
        self._connect = connect
        self._clock = clock
        self._environ = environ
        self._publish = ContentPublish(
            connect, clock=clock, environ=environ, decrypt=decrypt, media_url=media_url, transport=transport,
        )
        self._approval = ContentApproval(connect, clock=clock, environ=environ)

    def me(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, None)
                caps = sorted(self._publish._caps(cur, tenant, actor))
                roles = sorted(self._roles(cur, tenant, actor))
            conn.commit()
        finally:
            conn.close()
        return {
            "caps": caps, "roles": roles, "client_scope": client_scope,
            "enabled": ca1_auto_enabled(self._environ),
        }

    def list_jobs(self, tenant: str, actor: str, client_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        self._require_view_scope(client_scope, client_id)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._require_cap(cur, tenant, actor, VIEW_CAP)
                self._publish._scope(cur, tenant, client_id)
                cur.execute(
                    """
                    SELECT j.id::text, j.state, i.caption
                      FROM publish_jobs j
                      JOIN content_approvals a
                        ON a.tenant_id = j.tenant_id AND a.id = j.approval_id
                      JOIN content_items i
                        ON i.tenant_id = j.tenant_id AND i.id = j.content_item_id
                     WHERE j.tenant_id = %s::uuid AND j.client_id = %s::uuid
                       AND (a.approver_role = %s OR a.approver_id = %s)
                       AND j.state IN ('QUEUED', 'META_SCHEDULED', 'PUBLISHED')
                     ORDER BY j.planned_at DESC, j.id
                    """,
                    (tenant, client_id, SYSTEM_ROLE, SYSTEM_ACTOR),
                )
                rows = [{
                    "id": raw[0], "state": raw[1], "caption": raw[2], "auto_approved": True,
                } for raw in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        return {"rows": rows}

    def list_log(self, tenant: str, actor: str, client_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        self._require_view_scope(client_scope, client_id)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._require_cap(cur, tenant, actor, VIEW_CAP)
                self._publish._scope(cur, tenant, client_id)
                cur.execute(
                    """
                    SELECT id::text, content_item_id::text, approval_id::text, mode, decision, checks,
                           ruleset_version, trust_score, nearest_content_id::text, similarity, decided_at
                      FROM content_auto_approvals
                     WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                       AND (mode = 'auto' OR decision IS NOT NULL)
                     ORDER BY decided_at DESC, id
                    """,
                    (tenant, client_id),
                )
                rows = []
                for raw in cur.fetchall():
                    checks = raw[5] if isinstance(raw[5], dict) else json.loads(raw[5] or "{}")
                    rows.append({
                        "id": raw[0], "content_item_id": raw[1], "approval_id": raw[2], "mode": raw[3],
                        "decision": raw[4], "checks": checks, "ruleset_version": raw[6],
                        "trust_score": float(raw[7]) if raw[7] is not None else None,
                        "nearest_content_id": raw[8],
                        "similarity": float(raw[9]) if raw[9] is not None else None,
                        "decided_at": raw[10].isoformat() if raw[10] else None,
                    })
            conn.commit()
        finally:
            conn.close()
        return {"rows": rows}

    def list_trust(self, tenant: str, actor: str, client_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        self._require_view_scope(client_scope, client_id)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._require_cap(cur, tenant, actor, VIEW_CAP)
                self._publish._scope(cur, tenant, client_id)
                cur.execute(
                    """
                    SELECT id::text, template_id::text, pillar_id::text, shadow_posts, agreement_rate,
                           reject_rate, enabled, disabled_reason, disabled_at, reenabled_by, reenabled_at
                      FROM content_trust_scores
                     WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                     ORDER BY updated_at DESC, id
                    """,
                    (tenant, client_id),
                )
                rows = [{
                    "id": raw[0], "template_id": raw[1], "pillar_id": raw[2], "shadow_posts": raw[3],
                    "agreement_rate": float(raw[4]) if raw[4] is not None else None,
                    "reject_rate": float(raw[5]) if raw[5] is not None else None,
                    "enabled": bool(raw[6]), "disabled_reason": raw[7],
                    "disabled_at": raw[8].isoformat() if raw[8] else None,
                    "reenabled_by": raw[9],
                    "reenabled_at": raw[10].isoformat() if raw[10] else None,
                } for raw in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        return {"rows": rows}

    def reenable(self, tenant: str, actor: str, trust_id: str, reason: str, *,
                 client_scope: Any = "*") -> dict[str, Any]:
        if not str(reason or "").strip():
            raise Ca1AutoError("reason_required", 400)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._require_cap(cur, tenant, actor, MANAGE_CAP)
                self._publish._scope(cur, tenant, None)
                cur.execute(
                    """
                    SELECT id::text, client_id::text FROM content_trust_scores
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                     FOR UPDATE
                    """,
                    (tenant, trust_id),
                )
                row = cur.fetchone()
                if row is None or not self._publish._scope_allows(client_scope, row[1]):
                    raise Ca1AutoError("not_found", 404)
                now = _now(self._clock)
                cur.execute(
                    """
                    UPDATE content_trust_scores
                       SET enabled = true, disabled_reason = NULL, disabled_at = NULL,
                           reenabled_by = %s, reenabled_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (actor, now, now, tenant, trust_id),
                )
                self._publish._audit(cur, tenant, actor, "content_ca1_auto.reenable", trust_id, {"reason": reason})
            conn.commit()
        except Ca1AutoError:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": trust_id, "enabled": True}

    def refresh_trust(self, tenant: str, client: str, *, template_id: str | None = None,
                      pillar_id: str | None = None) -> dict[str, Any]:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, client)
                result = self._refresh_trust(cur, conn, tenant, client, template_id, pillar_id)
            conn.commit()
        finally:
            conn.close()
        return result

    def cancel_job(self, tenant: str, actor: str, job_id: str, *, reason: str = "",
                   client_scope: Any = "*") -> dict[str, Any]:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                caps = self._publish._caps(cur, tenant, actor)
                if MANAGE_CAP not in caps and "content:approve_ca1" not in caps:
                    raise Ca1AutoError("forbidden", 403)
                self._publish._scope(cur, tenant, None)
                job = self._publish._load_job(cur, tenant, job_id)
                if not self._publish._scope_allows(client_scope, str(job["client_id"])):
                    raise Ca1AutoError("not_found", 404)
                if not self._is_auto_job(cur, tenant, job):
                    raise Ca1AutoError("not_auto_approved", 409)
            conn.commit()
        except Ca1AutoError:
            conn.rollback()
            raise
        finally:
            conn.close()
        try:
            return self._publish.cancel(tenant, actor, job_id, reason=reason, client_scope=client_scope)
        except PublishError as exc:
            if exc.code != "forbidden":
                raise Ca1AutoError(exc.code, exc.status) from exc
            return self._cancel_without_manage(tenant, actor, job_id, reason, client_scope)

    def quick_takedown(self, tenant: str, actor: str, job_id: str, reason: str, *,
                       client_scope: Any = "*", transport: Any = None) -> dict[str, Any]:
        text = str(reason or "").strip()
        if not text:
            raise Ca1AutoError("reason_required", 400)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._require_cap(cur, tenant, actor, TAKEDOWN_CAP)
                self._publish._scope(cur, tenant, None)
                job = self._publish._load_job(cur, tenant, job_id, for_update=True)
                if not self._publish._scope_allows(client_scope, str(job["client_id"])):
                    raise Ca1AutoError("not_found", 404)
                if job["state"] != "PUBLISHED" or not job.get("meta_object_id"):
                    raise Ca1AutoError("job_not_published", 409)
                if not self._is_auto_job(cur, tenant, job):
                    raise Ca1AutoError("not_auto_approved", 409)
                cur.execute(
                    """
                    SELECT id::text FROM content_post_requests
                     WHERE tenant_id = %s::uuid AND job_id = %s::uuid AND quick_takedown
                       AND status NOT IN ('REJECTED', 'CANCELLED', 'FAILED')
                     ORDER BY requested_at LIMIT 1
                    """,
                    (tenant, job_id),
                )
                existing = cur.fetchone()
                if existing:
                    row = ContentPostRequests(self._publish)._load(cur, tenant, existing[0])
                    conn.commit()
                    return _public(row)
                roles = self._roles(cur, tenant, actor)
                policy = load_content_policy(cur, tenant, str(job["client_id"]))
                allowed = policy.get("content_approval.ca1_quick_takedown_roles") or ["approver", "tenant_admin"]
                one_click = bool(set(roles) & {str(item) for item in allowed}) or "admin_tenant" in roles
                now = _now(self._clock)
                request_id = str(uuid.uuid4())
                status = "APPROVED" if one_click else "PENDING_APPROVAL"
                cur.execute(
                    """
                    INSERT INTO content_post_requests (
                        id, tenant_id, client_id, job_id, target_id, meta_object_id, action,
                        reason, requested_by, requested_at, decided_by, decided_at, status,
                        quick_takedown, created_at, updated_at
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, 'post_delete',
                        %s, %s, %s, %s, %s, %s, true, %s, %s
                    )
                    """,
                    (
                        request_id, tenant, str(job["client_id"]), job_id, str(job["target_id"]),
                        str(job["meta_object_id"]), text, actor, now,
                        actor if one_click else None, now if one_click else None, status, now, now,
                    ),
                )
                self._publish._audit(cur, tenant, actor, "content_ca1_auto.quick_takedown", request_id, {
                    "job_id": job_id, "status": status,
                })
                if not one_click:
                    self._notify_approvers(conn, cur, tenant, str(job["client_id"]), request_id)
                    row = ContentPostRequests(self._publish)._load(cur, tenant, request_id)
                    conn.commit()
                    return _public(row)
                posts = ContentPostRequests(self._publish, transport=transport or self._publish._transport)
                row = posts._load(cur, tenant, request_id, for_update=True)
                result = posts._execute_row(conn, cur, row, actor)
            conn.commit()
        except Ca1AutoError:
            conn.rollback()
            raise
        except PublishError as exc:
            conn.rollback()
            raise Ca1AutoError(exc.code, exc.status) from exc
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return result

    def _cancel_without_manage(self, tenant: str, actor: str, job_id: str, reason: str,
                               client_scope: Any) -> dict[str, Any]:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, None)
                peeked = self._publish._load_job(cur, tenant, job_id)
                if not self._publish._scope_allows(client_scope, str(peeked["client_id"])):
                    raise Ca1AutoError("not_found", 404)
                self._publish._scope(cur, tenant, str(peeked["client_id"]))
                variant_id = str(peeked["variant_id"]) if peeked.get("variant_id") else None
                self._publish._lock_item_target(
                    cur, tenant, str(peeked["content_item_id"]), variant_id, str(peeked["target_id"]),
                )
                self._publish._latest_approval(
                    cur, tenant, str(peeked["content_item_id"]), variant_id,
                )
                job = self._publish._load_job(cur, tenant, job_id, for_update=True)
                if job["state"] == "PUBLISHED":
                    raise Ca1AutoError("already_published", 409)
                if job["state"] not in {"QUEUED", "META_SCHEDULED", "ON_HOLD", "CONTAINER_CREATED"}:
                    raise Ca1AutoError("not_cancellable", 409)
                now = _now(self._clock)
                expires = _as_dt(job.get("lease_expires_at"))
                if job.get("lease_owner") and expires is not None and expires > now:
                    raise Ca1AutoError("job_in_flight", 409)
                if job["state"] == "META_SCHEDULED":
                    from ptt_meta.content_kill import safety_enabled
                    from ptt_meta.content_publish_queue import PublishQueue

                    if not safety_enabled(self._environ):
                        raise Ca1AutoError("already_on_meta_cancel_in_e9", 409)
                    outcome = PublishQueue(self._publish, transport=self._publish._transport).cancel_scheduled_on_meta(
                        conn, cur, job, reason=reason or "cancelled", actor=actor, user_cancel=True,
                    )
                    if outcome != "cancelled_on_meta":
                        raise Ca1AutoError(outcome, 409)
                else:
                    cur.execute(
                        """
                        UPDATE publish_jobs
                           SET state = 'CANCELLED', cancel_reason = %s, cancelled_by = %s, cancelled_at = %s,
                               lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        """,
                        (reason or "cancelled", actor, now, now, tenant, job_id),
                    )
                    self._publish._audit(
                        cur, tenant, actor, "content_publish.cancel", job_id, {"state": "CANCELLED"},
                    )
                stored = self._publish._load_job(cur, tenant, job_id)
            conn.commit()
        except Ca1AutoError:
            conn.rollback()
            raise
        finally:
            conn.close()
        from ptt_meta.content_publish import _public_job

        return _public_job(stored)

    def _require_view_scope(self, client_scope: Any, client_id: str) -> None:
        if not client_id:
            raise Ca1AutoError("client_id_required", 400)
        if not self._publish._scope_allows(client_scope, client_id):
            raise Ca1AutoError("not_found", 404)

    def _require_cap(self, cur: Any, tenant: str, actor: str, cap: str) -> None:
        self._publish._scope(cur, tenant, None)
        if cap not in self._publish._caps(cur, tenant, actor):
            raise Ca1AutoError("forbidden", 403)

    def _roles(self, cur: Any, tenant: str, actor: str) -> set[str]:
        cur.execute(
            "SELECT role_code FROM tenant_role_assignments WHERE tenant_id = %s::uuid AND user_ref = %s",
            (tenant, actor),
        )
        return {str(row[0]) for row in cur.fetchall()}

    def _is_auto_job(self, cur: Any, tenant: str, job: Mapping[str, Any]) -> bool:
        cur.execute(
            """
            SELECT approver_role FROM content_approvals
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (tenant, str(job["approval_id"])),
        )
        row = cur.fetchone()
        return bool(row and row[0] == SYSTEM_ROLE)

    def _notify_approvers(self, conn: Any, cur: Any, tenant: str, client: str, request_id: str) -> None:
        for recipient in self._approval._users_with_cap(cur, tenant, client, "content:takedown"):
            insert_outbox(
                conn, tenant_id=tenant, alert_id=str(uuid.uuid4()), channel="in_app",
                recipient=recipient, text="Có yêu cầu gỡ nhanh bài tự duyệt.",
                dedupe_key=f"content-ca1-auto:takedown:{request_id}:{recipient}",
                group_key=f"content-ca1-auto:takedown:{request_id}",
            )

    def _disable_after_takedown(self, cur: Any, conn: Any, tenant: str, client: str, item_id: str) -> None:
        cur.execute(
            "SELECT template_id::text, pillar_id::text FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, item_id),
        )
        row = cur.fetchone()
        if not row:
            return
        template_id, pillar_id = row[0], row[1]
        if template_id:
            cur.execute(
                """
                SELECT enabled, disabled_reason FROM content_trust_scores
                 WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND template_id = %s::uuid
                """,
                (tenant, client, template_id),
            )
        elif pillar_id:
            cur.execute(
                """
                SELECT enabled, disabled_reason FROM content_trust_scores
                 WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                   AND template_id IS NULL AND pillar_id = %s::uuid
                """,
                (tenant, client, pillar_id),
            )
        else:
            return
        found = cur.fetchone()
        if found and not found[0] and found[1] == "quick_takedown":
            return
        self._refresh_trust(cur, conn, tenant, client, template_id, pillar_id, force_disable="quick_takedown")

    def _refresh_trust(self, cur: Any, conn: Any, tenant: str, client: str, template_id: str | None,
                       pillar_id: str | None, force_disable: str | None = None) -> dict[str, Any]:
        policy = load_content_policy(cur, tenant, client)
        platform = _platform_policy(cur, tenant)
        policy, _changed = clamp_ca1_thresholds(platform, policy)
        window = _number(policy.get("content_approval.ca1_trust.window_days"))
        outcomes: list[str] = []
        if window is not None and (template_id or pillar_id):
            since = _now(self._clock) - timedelta(days=window)
            if template_id:
                cur.execute(
                    """
                    SELECT a.human_outcome
                      FROM content_auto_approvals a
                      JOIN content_items i ON i.tenant_id = a.tenant_id AND i.id = a.content_item_id
                     WHERE a.tenant_id = %s::uuid AND a.client_id = %s::uuid AND a.mode = 'shadow'
                       AND a.human_outcome IS NOT NULL AND a.decided_at >= %s
                       AND i.template_id = %s::uuid
                    """,
                    (tenant, client, since, template_id),
                )
            else:
                cur.execute(
                    """
                    SELECT a.human_outcome
                      FROM content_auto_approvals a
                      JOIN content_items i ON i.tenant_id = a.tenant_id AND i.id = a.content_item_id
                     WHERE a.tenant_id = %s::uuid AND a.client_id = %s::uuid AND a.mode = 'shadow'
                       AND a.human_outcome IS NOT NULL AND a.decided_at >= %s
                       AND i.template_id IS NULL AND i.pillar_id = %s::uuid
                    """,
                    (tenant, client, since, pillar_id),
                )
            outcomes = [str(row[0]) for row in cur.fetchall()]
        metrics = trust_metrics(outcomes)
        if template_id:
            cur.execute(
                """
                SELECT id::text, enabled FROM content_trust_scores
                 WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND template_id = %s::uuid
                 FOR UPDATE
                """,
                (tenant, client, template_id),
            )
        elif pillar_id:
            cur.execute(
                """
                SELECT id::text, enabled FROM content_trust_scores
                 WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND template_id IS NULL AND pillar_id = %s::uuid
                 FOR UPDATE
                """,
                (tenant, client, pillar_id),
            )
        else:
            return metrics
        found = cur.fetchone()
        enabled = bool(found[1]) if found else False
        limits = {
            "min_shadow_posts": policy.get("content_approval.ca1_trust.min_shadow_posts"),
            "min_agreement_rate": policy.get("content_approval.ca1_trust.min_agreement_rate"),
            "max_reject_rate": policy.get("content_approval.ca1_auto_max_reject_rate"),
            "enabled": True,
        }
        still_ok = trust_passes(metrics, limits)
        disable_reason = force_disable
        if enabled and not still_ok and disable_reason is None:
            disable_reason = "trust_below_threshold"
        now = _now(self._clock)
        if found:
            if disable_reason:
                cur.execute(
                    """
                    UPDATE content_trust_scores
                       SET shadow_posts = %s, agreement_rate = %s, reject_rate = %s, enabled = false,
                           disabled_reason = %s, disabled_at = %s, window_start = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (
                        metrics["shadow_posts"], metrics["agreement_rate"], metrics["reject_rate"],
                        disable_reason, now, now - timedelta(days=window or 0), now, tenant, found[0],
                    ),
                )
                if enabled:
                    self._notify_editors(conn, cur, tenant, client, found[0])
            else:
                cur.execute(
                    """
                    UPDATE content_trust_scores
                       SET shadow_posts = %s, agreement_rate = %s, reject_rate = %s,
                           window_start = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (
                        metrics["shadow_posts"], metrics["agreement_rate"], metrics["reject_rate"],
                        now - timedelta(days=window or 0), now, tenant, found[0],
                    ),
                )
        elif template_id or pillar_id:
            cur.execute(
                """
                INSERT INTO content_trust_scores (
                    tenant_id, client_id, template_id, pillar_id, shadow_posts, agreement_rate,
                    reject_rate, enabled, disabled_reason, disabled_at, window_start, updated_at
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, false, %s, %s, %s, %s)
                """,
                (
                    tenant, client, template_id, None if template_id else pillar_id,
                    metrics["shadow_posts"], metrics["agreement_rate"], metrics["reject_rate"],
                    disable_reason, now if disable_reason else None,
                    now - timedelta(days=window or 0), now,
                ),
            )
        return metrics

    def _notify_editors(self, conn: Any, cur: Any, tenant: str, client: str, trust_id: str) -> None:
        recipients = set(self._approval._users_with_cap(cur, tenant, client, "content:approve_ca1"))
        cur.execute(
            """
            SELECT user_ref FROM tenant_role_assignments
             WHERE tenant_id = %s::uuid AND role_code IN ('editor', 'admin_tenant')
            """,
            (tenant,),
        )
        recipients.update(str(row[0]) for row in cur.fetchall())
        for recipient in recipients:
            insert_outbox(
                conn, tenant_id=tenant, alert_id=str(uuid.uuid4()), channel="in_app",
                recipient=recipient, text="Trust Score loại bài đã tắt tự duyệt CA1.",
                dedupe_key=f"content-ca1-auto:trust:{trust_id}:{recipient}",
                group_key=f"content-ca1-auto:trust:{trust_id}",
            )


def maybe_after_shadow(approval: ContentApproval, cur: Any, tenant: str, client: str,
                       cycle: Mapping[str, Any], subject: Mapping[str, Any],
                       level_info: Mapping[str, Any]) -> None:
    """Evaluate CA1 auto-approval after the E6 shadow row. Errors fail closed to the Editor."""
    try:
        cur.execute("SAVEPOINT ca1_auto_eval")
    except Exception:
        return
    try:
        _evaluate_after_shadow(approval, cur, tenant, client, cycle, subject, level_info)
        cur.execute("RELEASE SAVEPOINT ca1_auto_eval")
    except Exception as exc:
        try:
            cur.execute("ROLLBACK TO SAVEPOINT ca1_auto_eval")
            cur.execute("RELEASE SAVEPOINT ca1_auto_eval")
        except Exception:
            raise
        logger.error("CA1 auto evaluation failed (%s)", mask_text(type(exc).__name__))


def _evaluate_after_shadow(approval: ContentApproval, cur: Any, tenant: str, client: str,
                           cycle: Mapping[str, Any], subject: Mapping[str, Any],
                           level_info: Mapping[str, Any]) -> None:
    if not ca1_auto_enabled(approval._environ):
        return
    policy = load_content_policy(cur, tenant, client)
    if policy.get("content_approval.ca1_auto_approve") is not True:
        return
    platform = _platform_policy(cur, tenant)
    policy, changed = clamp_ca1_thresholds(platform, policy)
    if changed:
        approval._audit(cur, tenant, SYSTEM_ACTOR, "content_ca1_auto.clamp", str(cycle["id"]), {
            "clamped": True,
        })
    cur.execute(
        """
        SELECT 1 FROM content_auto_approvals
         WHERE tenant_id = %s::uuid AND approval_id = %s::uuid AND mode = 'auto'
        """,
        (tenant, cycle["id"]),
    )
    if cur.fetchone():
        return
    checks, nearest, similarity, trust_value = _evaluate(
        approval, cur, tenant, client, cycle, subject, level_info, policy,
    )
    failed = [key for key in CHECK_KEYS if not checks.get(key, {}).get("pass")]
    passed = not failed
    cur.execute(
        """
        INSERT INTO content_auto_approvals (
            tenant_id, content_item_id, checks, ruleset_version, trust_score, nearest_content_id,
            similarity, client_id, variant_id, approval_id, mode, would_auto, decision, failed_conditions
        ) VALUES (
            %s::uuid, %s::uuid, %s::jsonb, %s, %s, %s::uuid, %s, %s::uuid, %s::uuid, %s::uuid,
            %s, %s, %s, %s::jsonb
        )
        """,
        (
            tenant, cycle["content_item_id"], json.dumps(checks), RULESET, trust_value, nearest,
            similarity, client, cycle.get("variant_id"), cycle["id"],
            "auto" if passed else None, passed, "approved" if passed else "not_auto", json.dumps(failed),
        ),
    )
    if not passed:
        return
    now = _now(approval._clock)
    expires = approval._approval_expiry(cycle, subject, now)
    cur.execute(
        """
        UPDATE content_approvals
           SET state = 'APPROVED', stage = 'internal', decision = 'approved', approved_at = %s,
               approval_expires_at = %s, approver_role = %s, approver_id = %s,
               internal_approver_id = %s, updated_at = NOW()
         WHERE tenant_id = %s::uuid AND id = %s::uuid AND state = 'PENDING_INTERNAL'
        """,
        (now, expires, SYSTEM_ROLE, SYSTEM_ACTOR, SYSTEM_ACTOR, tenant, cycle["id"]),
    )
    approval._event(cur, tenant, client, cycle["id"], "approved", SYSTEM_ACTOR, "staff", {"stage": "internal"})


def _system_approved(role: Any, actor_id: Any) -> bool:
    return role == SYSTEM_ROLE and actor_id == SYSTEM_ACTOR


def recheck_auto(publish: ContentPublish, conn: Any, cur: Any, tenant: str, client: str,
                 cycle: Mapping[str, Any]) -> None:
    cur.execute(
        "SELECT approver_role, approver_id FROM content_approvals WHERE tenant_id = %s::uuid AND id = %s::uuid",
        (tenant, cycle["id"]),
    )
    row = cur.fetchone()
    if not row or not _system_approved(row[0], row[1]):
        return
    if not ca1_auto_enabled(publish._environ):
        raise PublishError("ca1_auto_recheck_failed", 409)
    approval = publish._approval()
    subject, assets, _ctx = approval._load_subject(cur, tenant, client, cycle["content_item_id"], cycle.get("variant_id"))
    policy_raw = load_content_policy(cur, tenant, client)
    level_info = approval._effective_level(cur, tenant, client, subject, assets, policy_raw)
    platform = _platform_policy(cur, tenant)
    policy, _changed = clamp_ca1_thresholds(platform, policy_raw)
    checks, _nearest, _similarity, _trust = _evaluate(
        approval, cur, tenant, client, cycle, subject, level_info, policy,
    )
    if any(not checks.get(key, {}).get("pass") for key in CHECK_KEYS) or approval._crisis_active(cur, tenant, client):
        persist_auto_recheck_block(
            publish, tenant, client, str(cycle["content_item_id"]), cycle.get("variant_id"),
            "ca1_auto_recheck_failed", cur=cur,
        )
        raise PublishError("ca1_auto_recheck_failed", 409)


def disable_after_quick_takedown(publish: ContentPublish, conn: Any, cur: Any, row: Mapping[str, Any],
                                 result: Mapping[str, Any]) -> None:
    if not row.get("quick_takedown"):
        return
    if result.get("status") not in {"DONE", "MANUAL_REQUIRED"}:
        return
    job = publish._load_job(cur, str(row["tenant_id"]), str(row["job_id"]))
    auto = ContentCa1Auto(
        publish._connect, clock=publish._clock, environ=publish._environ,
        decrypt=publish._decrypt, media_url=publish._media_url, transport=publish._transport,
    )
    auto._disable_after_takedown(
        cur, conn, str(row["tenant_id"]), str(row["client_id"]), str(job["content_item_id"]),
    )


def persist_auto_recheck_block(publish: ContentPublish, tenant: str, client: str, item_id: str,
                               variant_id: str | None, error_code: str, *, cur: Any = None) -> None:
    if error_code not in _AUTO_BLOCK_CODES:
        return
    if cur is not None:
        _persist_auto_recheck_block(publish, cur, tenant, client, item_id, variant_id, error_code)
        return
    conn = publish._connect()
    try:
        with conn.cursor() as owned:
            publish._scope(owned, tenant, client)
            _persist_auto_recheck_block(publish, owned, tenant, client, item_id, variant_id, error_code)
        conn.commit()
    except Exception:
        conn.rollback()
        logger.error("CA1 auto recheck revoke failed (%s)", mask_text(error_code))
        raise
    finally:
        conn.close()


def _persist_auto_recheck_block(publish: ContentPublish, cur: Any, tenant: str, client: str,
                                item_id: str, variant_id: str | None, error_code: str) -> None:
    approval = publish._approval()
    cycle = publish._latest_approval(cur, tenant, item_id, variant_id)
    cur.execute(
        "SELECT approver_role, approver_id, state FROM content_approvals WHERE tenant_id = %s::uuid AND id = %s::uuid",
        (tenant, cycle["id"]),
    )
    row = cur.fetchone()
    if not row or row[2] != "APPROVED":
        return
    if not _system_approved(row[0], row[1]):
        return
    if error_code == "fingerprint_mismatch":
        approval._invalidate(cur, tenant, cycle, "fingerprint_changed", SYSTEM_ACTOR)
    else:
        cur.execute(
            """
            UPDATE content_approvals
               SET state = 'PENDING_INTERNAL', decision = NULL, approved_at = NULL,
                   approval_expires_at = NULL, approver_role = NULL, approver_id = NULL,
                   internal_approver_id = NULL, updated_at = NOW()
             WHERE tenant_id = %s::uuid AND id = %s::uuid AND state = 'APPROVED'
            """,
            (tenant, cycle["id"]),
        )
        approval._event(cur, tenant, client, cycle["id"], "auto_revoked", SYSTEM_ACTOR, "system", {"reason": error_code})
    publish.cancel_unpublished_jobs(
        cur, tenant, item_id, variant_id, reason=error_code, actor=SYSTEM_ACTOR,
    )


def refresh_after_outcome(approval: ContentApproval, cur: Any, tenant: str, cycle: Mapping[str, Any]) -> None:
    if not ca1_auto_enabled(approval._environ):
        return
    try:
        cur.execute(
            "SELECT template_id::text, pillar_id::text FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, cycle["content_item_id"]),
        )
        row = cur.fetchone()
        if not row:
            return
        helper = ContentCa1Auto(approval._connect, clock=approval._clock, environ=approval._environ)
        helper._refresh_trust(cur, cur.connection, tenant, str(cycle["client_id"]), row[0], row[1])
    except Exception:
        return


def _evaluate(approval: ContentApproval, cur: Any, tenant: str, client: str, cycle: Mapping[str, Any],
              subject: Mapping[str, Any], level_info: Mapping[str, Any],
              policy: Mapping[str, Any]) -> tuple[dict[str, Any], str | None, float | None, float | None]:
    checks: dict[str, Any] = {}
    template_ok = False
    template_id = subject.get("template_id")
    if template_id:
        cur.execute(
            """
            SELECT content_hash FROM content_template_approvals
             WHERE tenant_id = %s::uuid AND template_id = %s::uuid AND invalidated_at IS NULL
            """,
            (tenant, template_id),
        )
        approved = cur.fetchone()
        cur.execute(
            """
            SELECT caption, script, hashtags, cta, claims_used, format, channel
              FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid AND is_template
            """,
            (tenant, template_id),
        )
        template = cur.fetchone()
        if approved and template:
            digest = template_hash({
                "caption": template[0], "script": template[1], "hashtags": template[2], "cta": template[3],
                "claims_used": template[4], "format": template[5], "channel": template[6],
            })
            template_ok = digest == approved[0]
    gate = {"allowed": False}
    try:
        gate = content_compliance_gate(
            cur.connection, tenant_id=tenant, client_id=client,
            item_id=str(cycle["content_item_id"]), variant_id=cycle.get("variant_id"),
            require_image_files=content_flag_enabled(
                "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
            ),
        )
    except Exception:
        gate = {"allowed": False}
    compliance_ok = bool(gate.get("allowed")) and template_ok
    checks["compliance_and_template"] = {
        "pass": compliance_ok,
        "reason": None if compliance_ok else ("compliance_not_pass" if not gate.get("allowed") else "template_unapproved"),
    }
    price = "price_or_promo_claim" in level_info.get("reasons", []) or "claim_type_unknown" in level_info.get("reasons", [])
    checks["no_price_claim"] = {"pass": not price, "reason": "price_or_promo_claim" if price else None}
    visual = any(reason in level_info.get("reasons", []) for reason in ("real_person", "photoreal_ai"))
    checks["no_real_person_or_photoreal"] = {"pass": not visual, "reason": "visual" if visual else None}
    cur.execute(
        "SELECT sac_categories FROM meta_client_context WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
        (tenant, client),
    )
    sac_row = cur.fetchone()
    sac_values = sac_row[0] if sac_row else None
    if isinstance(sac_values, str):
        sac_values = json.loads(sac_values or "[]")
    sac = bool(sac_values) or any(
        reason in level_info.get("reasons", [])
        for reason in ("sac_category", "sac_dictionary", "manual_sac", "restricted_industry")
    )
    checks["no_sac_or_restricted"] = {"pass": not sac, "reason": "sac_or_restricted" if sac else None}

    helper = ContentCa1Auto(approval._connect, clock=approval._clock, environ=approval._environ)
    pillar_id = subject.get("pillar_id")
    metrics = helper._refresh_trust(cur, cur.connection, tenant, client, template_id, pillar_id)
    cur.execute(
        """
        SELECT enabled FROM content_trust_scores
         WHERE tenant_id = %s::uuid AND client_id = %s::uuid
           AND ((%s::uuid IS NOT NULL AND template_id = %s::uuid)
             OR (%s::uuid IS NULL AND template_id IS NULL AND pillar_id = %s::uuid))
        """,
        (tenant, client, template_id, template_id, template_id, pillar_id),
    )
    enabled_row = cur.fetchone()
    limits = {
        "min_shadow_posts": policy.get("content_approval.ca1_trust.min_shadow_posts"),
        "min_agreement_rate": policy.get("content_approval.ca1_trust.min_agreement_rate"),
        "max_reject_rate": policy.get("content_approval.ca1_auto_max_reject_rate"),
        "enabled": bool(enabled_row and enabled_row[0]),
    }
    if policy.get("content_approval.ca1_trust.window_days") is None:
        trust_ok = False
        trust_reason = "trust_threshold_unset"
    elif not metrics.get("shadow_posts"):
        trust_ok = False
        trust_reason = "trust_data_missing"
    else:
        trust_ok = trust_passes(metrics, limits)
        trust_reason = None if trust_ok else "trust_below_threshold"
    checks["trust_score"] = {"pass": trust_ok, "reason": trust_reason, "metrics": metrics}
    trust_value = metrics.get("agreement_rate")

    threshold = _number(policy.get("content_approval.ca1_dedup.max_similarity"))
    window = _number(policy.get("content_approval.ca1_dedup.window_days")) or 14
    nearest = None
    similarity = None
    if threshold is None:
        checks["dedup"] = {"pass": False, "reason": "dedup_threshold_unset"}
    else:
        since = _now(approval._clock) - timedelta(days=window)
        cur.execute(
            """
            SELECT i.id::text, i.caption
              FROM publish_jobs j
              JOIN content_items i ON i.tenant_id = j.tenant_id AND i.id = j.content_item_id
             WHERE j.tenant_id = %s::uuid AND j.client_id = %s::uuid
               AND j.content_item_id <> %s::uuid
               AND j.state IN ('PUBLISHED', 'META_SCHEDULED', 'QUEUED')
               AND j.planned_at >= %s
            """,
            (tenant, client, cycle["content_item_id"], since),
        )
        best = 0.0
        for item_id, caption in cur.fetchall():
            score = text_shingle_jaccard(str(subject.get("caption") or ""), str(caption or ""))
            if score >= best:
                best = score
                nearest = item_id
        similarity = best
        checks["dedup"] = {"pass": best <= threshold, "reason": None if best <= threshold else "too_similar"}
    if approval._crisis_active(cur, tenant, client):
        for key in CHECK_KEYS:
            checks[key] = {"pass": False, "reason": "crisis_mode_active"}
    return checks, nearest, similarity, float(trust_value) if trust_value is not None else None
