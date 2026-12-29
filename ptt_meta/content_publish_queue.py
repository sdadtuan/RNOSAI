"""E8 queue claim, lease, retry and channel publish steps. Graph writes use injected transport only."""
from __future__ import annotations

import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

from ptt_meta.content_breaker import evaluate_cb12, note_publish_failure, note_publish_success
from ptt_meta.content_kill import (
    evaluate_publish_kill,
    graph_object_missing,
    record_kill_action,
    safety_enabled,
)
from ptt_meta.content_publish import (
    ContentPublish,
    PublishError,
    _as_dt,
    _now,
    classify_graph_error,
    publish_gate_check,
    publishing_policy,
)
from ptt_meta.content_publish_graph import PublishGraphClient, PublishGraphError
from ptt_meta.outbox_store import insert_outbox
from ptt_meta.policy_params import load_content_policy

logger = logging.getLogger(__name__)

WRITE_STEPS = frozenset({
    "fb_create_scheduled", "fb_publish_now", "fb_photo", "fb_disclosure_edit",
    "reels_start", "reels_upload", "reels_publish",
    "ig_container_child", "ig_container", "ig_publish",
})

MEDIA_UNKNOWN_RETRY_LIMIT = 3


class PublishQueue:
    def __init__(self, service: ContentPublish, *, transport: Any = None) -> None:
        self.service = service
        self.transport = transport if transport is not None else getattr(service, "_transport", None)
        self._gate_cur = None
        self._gate_job: dict[str, Any] | None = None
        self._gate_mode = "publish"

    def graph(
        self,
        job: Mapping[str, Any] | None = None,
        *,
        target: Mapping[str, Any] | None = None,
    ) -> PublishGraphClient:
        self._graph_preload_hold = None
        transport = self.transport
        if job is not None and target is not None:
            from ptt_meta.content_graph_http import (
                resolve_content_publish_transport,
                stored_job_preload_hold_reason,
            )

            page_id = str(target.get("page_id") or "")
            ig_user_id = str(target.get("ig_user_id") or "")
            hold = stored_job_preload_hold_reason(
                job, page_id=page_id, ig_user_id=ig_user_id, strict_shape=transport is None,
            )
            if hold:
                self._graph_preload_hold = hold
            elif transport is None:
                transport = resolve_content_publish_transport(self.service._environ, job, target)
        return PublishGraphClient(transport=transport, environ=self.service._environ)

    def _abort_if_stored_graph_objects_blocked(
        self, conn: Any, cur: Any, job: dict[str, Any],
    ) -> bool:
        reason = getattr(self, "_graph_preload_hold", None)
        if not reason:
            return False
        self._hold(cur, job, str(reason))
        self._notify(conn, job, f"Job đăng {job['id']} dừng: {reason}.")
        return True

    def _attempt(self, cur: Any, job: Mapping[str, Any], step: str, outcome: str, *,
                 method: str | None = None, path: str | None = None, http_status: int | None = None,
                 error_code: str | None = None, meta_code: int | None = None,
                 meta_subcode: int | None = None) -> None:
        now = _now(self.service._clock)
        attempt_no = int(job.get("_attempt_no") or (int(job.get("attempt_count") or 0) + 1))
        cur.execute(
            """
            INSERT INTO publish_attempts (
                tenant_id, client_id, job_id, attempt_no, step, request_method, request_path,
                outcome, http_status, error_code, meta_error_code, meta_error_subcode,
                started_at, finished_at
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s,
                %s, %s, %s, %s, %s, %s, %s
            )
            """,
            (
                str(job["tenant_id"]), str(job["client_id"]), str(job["id"]), attempt_no, step,
                method, path, outcome, http_status, error_code, meta_code, meta_subcode, now, now,
            ),
        )

    def _notify(self, conn: Any, job: Mapping[str, Any], text: str) -> None:
        recipient = str(job.get("created_by") or "")
        if not recipient:
            return
        key = f"content-publish:{job['id']}:{job.get('state')}:{recipient}"
        insert_outbox(
            conn,
            tenant_id=str(job["tenant_id"]),
            alert_id=str(uuid.uuid4()),
            channel="in_app",
            recipient=recipient,
            text=text,
            dedupe_key=key,
            group_key=key,
        )

    def _hold(self, cur: Any, job: dict[str, Any], reason: str, *, resume: str | None = None) -> None:
        now = _now(self.service._clock)
        cur.execute(
            """
            UPDATE publish_jobs
               SET state = 'ON_HOLD', hold_reason = %s, resume_state = %s,
                   lease_owner = NULL, lease_expires_at = NULL, last_error_code = %s, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (reason, resume or job.get("state") or "QUEUED", reason, now, str(job["tenant_id"]), str(job["id"])),
        )
        job["state"] = "ON_HOLD"
        job["hold_reason"] = reason

    def _fail(self, conn: Any, cur: Any, job: dict[str, Any], code: str) -> None:
        now = _now(self.service._clock)
        cur.execute(
            """
            UPDATE publish_jobs
               SET state = 'FAILED', last_error_code = %s, lease_owner = NULL, lease_expires_at = NULL,
                   updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (code, now, str(job["tenant_id"]), str(job["id"])),
        )
        job["state"] = "FAILED"
        self._notify(conn, job, f"Job đăng {job['id']} thất bại: {code}")

    def _cancel(self, cur: Any, job: dict[str, Any], reason: str) -> None:
        now = _now(self.service._clock)
        cur.execute(
            """
            UPDATE publish_jobs
               SET state = 'CANCELLED', cancel_reason = %s, cancelled_at = %s,
                   lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (reason, now, now, str(job["tenant_id"]), str(job["id"])),
        )
        job["state"] = "CANCELLED"

    def _backoff(self, policy: Mapping[str, Any], attempt: int) -> datetime:
        base = int(policy.get("publishing.retry_backoff_seconds") or 60)
        delay = min(base * (2 ** max(attempt - 1, 0)), 30 * 60)
        return _now(self.service._clock) + timedelta(seconds=delay)

    def _retry_later(self, cur: Any, job: dict[str, Any], policy: Mapping[str, Any], code: str) -> None:
        now = _now(self.service._clock)
        count = int(job.get("attempt_count") or 0) + 1
        max_attempts = int(policy.get("publishing.max_attempts") or 5)
        if count >= max_attempts:
            return
        nxt = self._backoff(policy, count)
        cur.execute(
            """
            UPDATE publish_jobs
               SET attempt_count = %s, next_attempt_at = %s, last_error_code = %s,
                   lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (count, nxt, code, now, str(job["tenant_id"]), str(job["id"])),
        )
        job["attempt_count"] = count

    def claim(self, cur: Any, tenant: str, owner: str, lease_seconds: int) -> list[dict[str, Any]]:
        now = _now(self.service._clock)
        expires = now + timedelta(seconds=lease_seconds)
        cur.execute(
            """
            SELECT * FROM publish_jobs
             WHERE tenant_id = %s::uuid
               AND state IN ('QUEUED', 'META_SCHEDULED', 'CONTAINER_CREATED')
               AND (next_attempt_at IS NULL OR next_attempt_at <= %s)
               AND (lease_expires_at IS NULL OR lease_expires_at <= %s)
             ORDER BY planned_at, created_at
             FOR UPDATE SKIP LOCKED
            """,
            (tenant, now, now),
        )
        names = [d[0] for d in cur.description]
        rows = [dict(zip(names, row)) for row in cur.fetchall()]
        claimed = []
        for job in rows:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET lease_owner = %s, lease_expires_at = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (owner, expires, now, tenant, str(job["id"])),
            )
            job["lease_owner"] = owner
            claimed.append(job)
        return claimed

    def _token_for(self, checked: Mapping[str, Any]) -> str | None:
        target = checked["target"]
        connection = checked["connection"]
        blob = target.get("page_token_encrypted") if target.get("channel") == "fb_page" else connection.get("token_encrypted")
        return self.service.decrypt_blob(blob)

    def _needs_media(self, fmt: str) -> bool:
        return fmt in {"photo", "carousel", "reel"}

    def _media_urls(self, assets: list[Mapping[str, Any]]) -> list[str] | None:
        urls = []
        for asset in assets:
            url = self.service.resolve_media_url(asset)
            if not url:
                return None
            urls.append(url)
        return urls

    def _late(self, job: Mapping[str, Any], policy: Mapping[str, Any], now: datetime) -> bool:
        if job.get("late_override"):
            return False
        planned = _as_dt(job.get("planned_at"))
        if planned is None:
            return False
        if job.get("state") not in {"QUEUED", "CONTAINER_CREATED"}:
            return False
        late = policy.get("publishing.max_late_minutes")
        if late is None:
            tick = int(policy.get("publishing.scheduler_tick_seconds") or 30)
            return now > planned + timedelta(seconds=max(tick, 0))
        try:
            minutes = int(late)
        except (TypeError, ValueError):
            return now > planned
        return now > planned + timedelta(minutes=minutes)

    def _commit_scope(self, conn: Any, cur: Any, job: Mapping[str, Any]) -> None:
        conn.commit()
        self.service._scope(cur, str(job["tenant_id"]), str(job["client_id"]))

    def _reload(self, cur: Any, job: Mapping[str, Any]) -> dict[str, Any] | None:
        fresh = self.service._load_job(cur, str(job["tenant_id"]), str(job["id"]), for_update=True)
        owner = job.get("lease_owner")
        if fresh["state"] in {"CANCELLED", "FAILED", "PUBLISHED"}:
            return None
        if owner and fresh.get("lease_owner") != owner:
            return None
        if _as_dt(fresh.get("planned_at")) != _as_dt(job.get("planned_at")):
            return None
        return fresh

    def _release_own_lease(self, cur: Any, job: Mapping[str, Any]) -> None:
        cur.execute(
            """
            UPDATE publish_jobs
               SET lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid AND lease_owner = %s
            """,
            (_now(self.service._clock), str(job["tenant_id"]), str(job["id"]), job.get("lease_owner")),
        )

    def _still_owned(self, cur: Any, job: dict[str, Any]) -> bool:
        fresh = self._reload(cur, job)
        if fresh is None:
            return False
        job.update(fresh)
        return True

    def _unknown_write(self, cur: Any, job: Mapping[str, Any]) -> bool:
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

    def _last_unknown_step(self, cur: Any, job: Mapping[str, Any]) -> tuple[str, datetime | None]:
        cur.execute(
            """
            SELECT step, started_at FROM publish_attempts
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
        if not row:
            return "", None
        return str(row[0] or ""), _as_dt(row[1])

    def _media_unknown_attempt_count(self, cur: Any, job: Mapping[str, Any]) -> int:
        step, _started = self._last_unknown_step(cur, job)
        if not (
            step == "fb_photo"
            or step.startswith("fb_photo_")
            or step.startswith("ig_container_child")
        ):
            return 0
        cur.execute(
            """
            SELECT COUNT(*) FROM publish_attempts
             WHERE tenant_id = %s::uuid AND job_id = %s::uuid
               AND step = %s AND outcome = 'unknown'
               AND attempt_no > COALESCE((
                    SELECT MAX(attempt_no) FROM publish_attempts
                     WHERE tenant_id = %s::uuid AND job_id = %s::uuid
                       AND step = %s AND outcome = 'ok'
               ), 0)
            """,
            (
                str(job["tenant_id"]), str(job["id"]), step,
                str(job["tenant_id"]), str(job["id"]), step,
            ),
        )
        row = cur.fetchone()
        return int(row[0] or 0) if row else 0

    def _retryable_media_unknown(self, cur: Any, job: Mapping[str, Any]) -> bool:
        if self._media_unknown_attempt_count(cur, job) >= MEDIA_UNKNOWN_RETRY_LIMIT:
            return False
        step, _started = self._last_unknown_step(cur, job)
        if str(job.get("format") or "") == "carousel" and (step == "fb_photo" or step.startswith("fb_photo_")):
            return True
        return step.startswith("ig_container_child")

    def _hold_unknown_needs_review(self, conn: Any, cur: Any, job: dict[str, Any], *, detail: str = "") -> None:
        self._hold(cur, job, "unknown_write_needs_review")
        suffix = f" {detail}" if detail else ""
        self._notify(conn, job, f"Job đăng {job['id']} ghi Meta không rõ kết quả, cần người đối chiếu.{suffix}")

    def _begin_attempt(self, cur: Any, job: dict[str, Any]) -> None:
        cur.execute(
            """
            SELECT COALESCE(MAX(attempt_no), 0) FROM publish_attempts
             WHERE tenant_id = %s::uuid AND job_id = %s::uuid
            """,
            (str(job["tenant_id"]), str(job["id"])),
        )
        job["_attempt_no"] = int(cur.fetchone()[0]) + 1

    def process_job(self, conn: Any, cur: Any, job: dict[str, Any]) -> None:
        self._graph_preload_hold = None
        tenant = str(job["tenant_id"])
        client = str(job["client_id"])
        now = _now(self.service._clock)
        policy = publishing_policy(load_content_policy(cur, tenant, client))
        variant_id = str(job["variant_id"]) if job.get("variant_id") else None
        self.service._lock_item_target(
            cur, tenant, str(job["content_item_id"]), variant_id, str(job["target_id"]),
        )
        try:
            self.service._latest_approval(cur, tenant, str(job["content_item_id"]), variant_id)
        except PublishError:
            pass
        if not self._still_owned(cur, job):
            self._release_own_lease(cur, job)
            return
        self._begin_attempt(cur, job)
        uncertain = self.service.unknown_write_pending(cur, job)
        try:
            checked = self.service.recheck(
                conn, cur, tenant, client, str(job["content_item_id"]),
                str(job["variant_id"]) if job.get("variant_id") else None,
                str(job["target_id"]),
                planned_at=_as_dt(job.get("planned_at")),
                require_future=False,
            )
            if str(job.get("approval_fingerprint") or "") != str(checked.get("fingerprint") or ""):
                self._attempt(cur, job, "recheck", "held", error_code="fingerprint_mismatch")
                if uncertain:
                    graph = self.graph(job, target=checked.get("target") if checked else None)
                    if self._abort_if_stored_graph_objects_blocked(conn, cur, job):
                        return
                    if graph.available:
                        self._recover_unknown(conn, cur, job, graph, checked)
                    else:
                        self._hold(cur, job, "unknown_write_needs_review")
                    return
                if str(job.get("state") or "") in {"QUEUED", "ON_HOLD"}:
                    self._cancel(cur, job, "approval_superseded")
                else:
                    self._hold(cur, job, "fingerprint_mismatch")
                self._notify(conn, job, f"Job đăng {job['id']} dừng: fingerprint_mismatch")
                return
            self._attempt(cur, job, "recheck", "ok")
        except PublishError as exc:
            self._attempt(cur, job, "recheck", "held", error_code=exc.code)
            if uncertain:
                self._hold(cur, job, "unknown_write_needs_review")
            elif exc.code == "not_approved":
                self._cancel(cur, job, exc.code)
            else:
                self._hold(cur, job, exc.code)
            self._notify(conn, job, f"Job đăng {job['id']} dừng: {exc.code}")
            return

        if job.get("state") in {"QUEUED", "CONTAINER_CREATED"} and self._late(job, policy, now):
            if not (job.get("mode") == "meta_scheduled" and job.get("meta_object_id")):
                self._hold(cur, job, "late_needs_decision")
                self._notify(conn, job, f"Job đăng {job['id']} quá giờ, cần người quyết.")
                return

        graph = self.graph(job, target=checked.get("target"))
        if self._abort_if_stored_graph_objects_blocked(conn, cur, job):
            return
        if not graph.available:
            self._hold(cur, job, "transport_missing")
            return
        self._gate_cur = cur
        self._gate_job = job
        self._gate_mode = "publish"
        if not publish_gate_check(self.service._environ):
            self._hold(cur, job, "content_publish_disabled")
            return
        if safety_enabled(self.service._environ):
            kill = evaluate_publish_kill(
                cur, tenant, client, str(job["target_id"]), self.service._environ,
            )
            if kill.blocked:
                self._attempt(cur, job, "kill_gate", "held", error_code=kill.reason)
                if kill.level and not kill.unknown:
                    record_kill_action(
                        cur, job, level=kill.level, category="stopped_internal",
                        activated_at=kill.activated_at or now, switch_id=kill.switch_id, now=now,
                    )
                self._release_own_lease(cur, job)
                return
            breaker = evaluate_cb12(cur, tenant, str(job["target_id"]), self.service._environ)
            if breaker.blocked:
                self._attempt(cur, job, "breaker_gate", "held", error_code=breaker.reason)
                self._release_own_lease(cur, job)
                return

        if self._unknown_write(cur, job) and not self._retryable_media_unknown(cur, job):
            self._recover_unknown(conn, cur, job, graph, checked)
            return

        try:
            if not self._still_owned(cur, job):
                self._release_own_lease(cur, job)
                return
            if job["channel"] == "ig":
                self._process_ig(conn, cur, job, checked, graph, policy, now)
            elif str(job.get("format")) == "reel":
                self._process_reels(conn, cur, job, checked, graph, policy, now)
            elif job.get("mode") == "internal_publish":
                self._process_fb_internal(conn, cur, job, checked, graph, policy, now)
            else:
                self._process_fb_scheduled(conn, cur, job, checked, graph, policy, now)
        except PublishGraphError as exc:
            if exc.code == "lease_lost":
                return
            if exc.code == "transport_unknown":
                note_publish_failure(
                    cur, conn, job, reason="transport_unknown", immediate=False,
                    clock_now=_now(self.service._clock), environ=self.service._environ,
                )
                if not self._retryable_media_unknown(cur, job):
                    self._hold_unknown_needs_review(
                        conn, cur, job,
                        detail="Vượt ngưỡng thử lại ảnh/container." if self._media_unknown_attempt_count(cur, job)
                        >= MEDIA_UNKNOWN_RETRY_LIMIT else "",
                    )
                return
            self._handle_graph_error(conn, cur, job, policy, exc)
        finally:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                   AND state NOT IN ('PUBLISHED', 'CANCELLED', 'FAILED')
                   AND lease_owner = %s
                """,
                (_now(self.service._clock), tenant, str(job["id"]), job.get("lease_owner")),
            )

    def _handle_graph_error(self, conn: Any, cur: Any, job: dict[str, Any],
                            policy: Mapping[str, Any], exc: PublishGraphError) -> None:
        kind = classify_graph_error(exc.meta_code, exc.http_status)
        self._attempt(
            cur, job, "graph", "retry" if kind in {"E_RATE_LIMIT", "E_TRANSIENT"} else "failed",
            http_status=exc.http_status, error_code=kind, meta_code=exc.meta_code, meta_subcode=exc.meta_subcode,
        )
        if kind == "E_AUTH" or exc.code == "token_invalid":
            self._hold(cur, job, "auth_error")
            note_publish_failure(
                cur, conn, job, reason="auth_error", immediate=True,
                clock_now=_now(self.service._clock), environ=self.service._environ,
            )
            self._notify(conn, job, f"Job đăng {job['id']} lỗi xác thực, cần kết nối lại.")
            return
        if kind == "E_META_VALIDATION":
            self._fail(conn, cur, job, kind)
            return
        count = int(job.get("attempt_count") or 0) + 1
        if count >= int(policy.get("publishing.max_attempts") or 5):
            job["attempt_count"] = count
            note_publish_failure(
                cur, conn, job, reason=kind, immediate=False,
                clock_now=_now(self.service._clock), environ=self.service._environ,
            )
            self._fail(conn, cur, job, kind)
            return
        note_publish_failure(
            cur, conn, job, reason=kind, immediate=False,
            clock_now=_now(self.service._clock), environ=self.service._environ,
        )
        self._retry_later(cur, job, policy, kind)

    def _call(self, graph: PublishGraphClient, method: str, path: str, token: str,
              body: Mapping[str, Any] | None = None, query: Mapping[str, str] | None = None) -> dict[str, Any]:
        if not publish_gate_check(self.service._environ):
            raise PublishGraphError("content_publish_disabled")
        if safety_enabled(self.service._environ) and self._gate_cur is not None and self._gate_job is not None:
            allow = self._gate_mode in {"protect", "r3"}
            kill = evaluate_publish_kill(
                self._gate_cur,
                str(self._gate_job["tenant_id"]),
                str(self._gate_job["client_id"]),
                str(self._gate_job["target_id"]),
                self.service._environ,
                allow_k1_k2_k6=allow,
            )
            if kill.blocked:
                raise PublishGraphError(kill.reason or "kill_switch_active")
            if self._gate_mode == "publish":
                breaker = evaluate_cb12(
                    self._gate_cur, str(self._gate_job["tenant_id"]),
                    str(self._gate_job["target_id"]), self.service._environ,
                )
                if breaker.blocked:
                    raise PublishGraphError(breaker.reason or "cb12_open")
        return graph.request(method, path, token, body, query=query)

    def _write(self, conn: Any, cur: Any, job: dict[str, Any], graph: PublishGraphClient,
               step: str, path: str, token: str, body: Mapping[str, Any], *,
               remember: str | None = None, remember_state: str | None = None,
               scheduled: datetime | None = None) -> dict[str, Any]:
        if not self._still_owned(cur, job):
            raise PublishGraphError("lease_lost")
        self._begin_attempt(cur, job)
        self._attempt(cur, job, step, "unknown", method="POST", path=path)
        self._commit_scope(conn, cur, job)
        try:
            created = self._call(graph, "POST", path, token, body)
        except PublishGraphError as exc:
            if exc.code != "transport_unknown":
                self._begin_attempt(cur, job)
                self._attempt(
                    cur, job, step, "failed", method="POST", path=path,
                    http_status=exc.http_status, error_code=exc.code,
                    meta_code=exc.meta_code, meta_subcode=exc.meta_subcode,
                )
            raise
        self._begin_attempt(cur, job)
        self._attempt(cur, job, step, "ok", method="POST", path=path)
        object_id = str(created.get("post_id") or created.get("id") or created.get("video_id") or "")
        if remember == "object" and object_id:
            self._remember_object(cur, job, object_id, state=remember_state, scheduled=scheduled)
        elif remember == "container" and object_id:
            self._remember_container(cur, job, object_id)
        if object_id:
            transport = graph.transport
            if transport is not None and hasattr(transport, "register_object"):
                transport.register_object(object_id, from_response=True)
        self._commit_scope(conn, cur, job)
        return created

    def _remember_object(self, cur: Any, job: dict[str, Any], object_id: str, *,
                         state: str | None = None, scheduled: datetime | None = None) -> None:
        now = _now(self.service._clock)
        next_state = state or job.get("state")
        cur.execute(
            """
            UPDATE publish_jobs
               SET meta_object_id = %s, state = %s, meta_scheduled_publish_time = COALESCE(%s, meta_scheduled_publish_time),
                   next_attempt_at = COALESCE(%s, next_attempt_at), updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
               AND lease_owner = %s AND planned_at = %s
            """,
            (
                object_id, next_state, scheduled, scheduled, now,
                str(job["tenant_id"]), str(job["id"]), job.get("lease_owner"), job.get("planned_at"),
            ),
        )
        if cur.rowcount == 1:
            job["meta_object_id"] = object_id
            job["state"] = next_state

    def _remember_container(self, cur: Any, job: dict[str, Any], container_id: str) -> None:
        now = _now(self.service._clock)
        cur.execute(
            """
            UPDATE publish_jobs
               SET state = 'CONTAINER_CREATED', container_id = %s, container_created_at = %s,
                   next_attempt_at = %s, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
               AND lease_owner = %s AND planned_at = %s
            """,
            (container_id, now, now, now, str(job["tenant_id"]), str(job["id"]), job.get("lease_owner"), job.get("planned_at")),
        )
        if cur.rowcount == 1:
            job["state"] = "CONTAINER_CREATED"
            job["container_id"] = container_id
            job["container_created_at"] = now

    def _mark_published(self, cur: Any, job: dict[str, Any], payload: Mapping[str, Any], planned: datetime) -> None:
        now = _now(self.service._clock)
        published = now
        created = payload.get("created_time")
        if created:
            parsed = _as_dt(str(created).replace("+0000", "+00:00"))
            if parsed:
                published = parsed
        delay = int((published - planned).total_seconds())
        verified = bool(job.get("ai_disclosure_verified"))
        if job.get("ai_disclosure_required") and not verified:
            verified = False
        cur.execute(
            """
            UPDATE publish_jobs
               SET state = 'PUBLISHED', meta_object_id = COALESCE(%s, meta_object_id),
                   permalink = %s, published_at = %s, delay_seconds = %s,
                   ai_disclosure_verified = %s, lease_owner = NULL, lease_expires_at = NULL,
                   updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (
                str(payload.get("id") or job.get("meta_object_id") or ""),
                payload.get("permalink"), published, delay, verified, now,
                str(job["tenant_id"]), str(job["id"]),
            ),
        )
        job["state"] = "PUBLISHED"
        job["delay_seconds"] = delay
        if safety_enabled(self.service._environ):
            note_publish_success(cur, str(job["tenant_id"]), str(job["target_id"]))

    def _readback_published(self, cur: Any, job: dict[str, Any], graph: PublishGraphClient,
                            checked: Mapping[str, Any]) -> None:
        token = self._token_for(checked)
        if not token or not job.get("meta_object_id"):
            return
        payload = self._call(
            graph, "GET", f"/{job['meta_object_id']}", token,
            query={"fields": "id,permalink,is_published,created_time,is_ai_generated,scheduled_publish_time"},
        )
        self._attempt(cur, job, "fb_readback" if job["channel"] == "fb_page" else "ig_readback", "ok",
                      method="GET", path=f"/{job['meta_object_id']}")
        if payload.get("is_published") or job["channel"] == "ig":
            if job.get("ai_disclosure_required") and payload.get("is_ai_generated") is True:
                job["ai_disclosure_verified"] = True
            self._mark_published(cur, job, payload, _as_dt(job["planned_at"]) or _now(self.service._clock))

    def _lookup_id_acceptable(self, object_id: str, job: Mapping[str, Any], checked: Mapping[str, Any]) -> bool:
        from ptt_meta.content_graph_http import lookup_graph_object_id_acceptable

        target = checked.get("target") if isinstance(checked.get("target"), Mapping) else {}
        page_id = str((target or {}).get("page_id") or "")
        ig_user_id = str((target or {}).get("ig_user_id") or "")
        return lookup_graph_object_id_acceptable(
            object_id, job, page_id=page_id, ig_user_id=ig_user_id,
        )

    def _register_lookup_object(self, graph: PublishGraphClient, object_id: str) -> None:
        transport = graph.transport
        if transport is None:
            return
        from ptt_meta.content_graph_http import _ascii_digits_only

        oid = str(object_id or "").strip()
        if _ascii_digits_only(oid) and hasattr(transport, "preload_stored_object"):
            try:
                transport.preload_stored_object(oid)
            except ValueError:
                return
            return
        if hasattr(transport, "register_object"):
            try:
                transport.register_object(oid, from_response=False)
            except ValueError:
                return

    def _recover_unknown(self, conn: Any, cur: Any, job: dict[str, Any], graph: PublishGraphClient,
                         checked: Mapping[str, Any]) -> None:
        from ptt_meta.content_graph_http import _ascii_digits_only

        tenant = str(job["tenant_id"])
        try:
            if not job.get("meta_object_id") and not (
                job.get("channel") == "ig" and job.get("container_id") and not self._unknown_publish(cur, job)
            ):
                found = self._lookup_written_object(cur, graph, job, checked)
                if found:
                    if not self._lookup_id_acceptable(found, job, checked):
                        self._hold_unknown_needs_review(
                            conn, cur, job, detail="Lookup trả ID không khớp target.",
                        )
                        return
                    self._register_lookup_object(graph, found)
                    if (
                        job.get("channel") == "ig"
                        and self._last_unknown_step(cur, job)[0] == "ig_container"
                        and not _ascii_digits_only(str(found).strip())
                    ):
                        self._remember_container(cur, job, found)
                    else:
                        job["meta_object_id"] = found
                        cur.execute(
                            """
                            UPDATE publish_jobs SET meta_object_id = %s, updated_at = %s
                             WHERE tenant_id = %s::uuid AND id = %s::uuid
                               AND lease_owner = %s AND state = %s AND planned_at = %s
                            """,
                            (
                                found, _now(self.service._clock), tenant, str(job["id"]),
                                job.get("lease_owner"), job.get("state"), job.get("planned_at"),
                            ),
                        )
                        if cur.rowcount != 1:
                            return
                else:
                    self._hold(cur, job, "unknown_write_needs_review")
                    self._notify(conn, job, f"Job đăng {job['id']} ghi Meta không rõ kết quả, cần người đối chiếu.")
                    return
            if job.get("channel") == "ig" and job.get("container_id") and not job.get("meta_object_id"):
                return
            self._readback_published(cur, job, graph, checked)
        except PublishGraphError as exc:
            if exc.code in {"graph_error", "transport_unknown"}:
                note_publish_failure(
                    cur, conn, job, reason=exc.code, immediate=False,
                    clock_now=_now(self.service._clock), environ=self.service._environ,
                )
            self._attempt(
                cur, job, "recover_unknown", "unknown",
                method="GET", http_status=exc.http_status, error_code=exc.code,
                meta_code=exc.meta_code, meta_subcode=exc.meta_subcode,
            )
            self._hold_unknown_needs_review(conn, cur, job, detail=f"Đối soát Meta lỗi ({exc.code}).")

    def _unknown_publish(self, cur: Any, job: Mapping[str, Any]) -> bool:
        step, _started = self._last_unknown_step(cur, job)
        return step == "ig_publish"

    def _object_taken(self, cur: Any, job: Mapping[str, Any], object_id: str) -> bool:
        cur.execute(
            """
            SELECT 1 FROM publish_jobs
             WHERE tenant_id = %s::uuid AND id <> %s::uuid
               AND (meta_object_id = %s OR container_id = %s)
             LIMIT 1
            """,
            (str(job["tenant_id"]), str(job["id"]), object_id, object_id),
        )
        return cur.fetchone() is not None

    def _created_after(self, value: Any, started: datetime | None) -> bool:
        if started is None or value in (None, ""):
            return False
        parsed = _as_dt(str(value).replace("+0000", "+00:00"))
        return parsed is not None and parsed >= started

    def _lookup_written_object(self, cur: Any, graph: PublishGraphClient, job: Mapping[str, Any],
                               checked: Mapping[str, Any]) -> str | None:
        token = self._token_for(checked)
        if not token:
            return None
        _step, started = self._last_unknown_step(cur, job)
        caption = str(checked.get("caption") or "")
        planned = _as_dt(job.get("planned_at"))
        stamp = int(planned.timestamp()) if planned else None
        scheduled_job = job.get("mode") == "meta_scheduled"
        if job["channel"] == "ig":
            ig_user_id = str(checked["target"].get("ig_user_id") or "")
            if not ig_user_id:
                return None
            payload = self._call(
                graph, "GET", f"/{ig_user_id}/media", token,
                query={"fields": "id,caption,timestamp"},
            )
        else:
            page_id = str(checked["target"].get("page_id") or "")
            if not page_id:
                return None
            payload = self._call(
                graph, "GET", f"/{page_id}/feed", token,
                query={"fields": "id,message,scheduled_publish_time,created_time"},
            )
        rows = payload.get("data") if isinstance(payload.get("data"), list) else []
        matches: list[str] = []
        for row in rows:
            if not isinstance(row, dict) or not row.get("id"):
                continue
            object_id = str(row["id"])
            if self._object_taken(cur, job, object_id):
                continue
            text = str(row.get("caption") if job["channel"] == "ig" else row.get("message") or "")
            if text != caption:
                continue
            if scheduled_job:
                scheduled = row.get("scheduled_publish_time")
                if stamp is None or scheduled is None or int(scheduled) != stamp:
                    continue
                # E8 cleanup: a scheduled lookup must also ignore objects created before this attempt.
                if not self._created_after(row.get("created_time"), started):
                    continue
            else:
                created = row.get("timestamp") if job["channel"] == "ig" else row.get("created_time")
                if not self._created_after(created, started):
                    continue
            matches.append(object_id)
        if len(matches) == 1:
            return matches[0]
        return None

    def _apply_fb_disclosure(self, conn: Any, cur: Any, job: dict[str, Any], graph: PublishGraphClient,
                             token: str, post_id: str) -> bool:
        if not job.get("ai_disclosure_required"):
            return True
        self._write(conn, cur, job, graph, "fb_disclosure_edit", f"/{post_id}", token, {"is_ai_generated": True})
        payload = self._call(graph, "GET", f"/{post_id}", token, query={"fields": "id,is_ai_generated"})
        self._attempt(cur, job, "fb_disclosure_verify", "ok", method="GET", path=f"/{post_id}")
        if payload.get("is_ai_generated") is True:
            now = _now(self.service._clock)
            cur.execute(
                """
                UPDATE publish_jobs
                   SET ai_disclosure_verified = true, ai_disclosure_method = 'edit_then_verify', updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (now, str(job["tenant_id"]), str(job["id"])),
            )
            job["ai_disclosure_verified"] = True
            job["ai_disclosure_method"] = "edit_then_verify"
            return True
        self._hold(cur, job, "ai_disclosure_unverified", resume="META_SCHEDULED")
        self._notify(conn, job, f"Job đăng {job['id']} chưa xác minh được khai báo AI.")
        return False

    def _process_fb_scheduled(self, conn: Any, cur: Any, job: dict[str, Any], checked: Mapping[str, Any],
                              graph: PublishGraphClient, policy: Mapping[str, Any], now: datetime) -> None:
        planned = _as_dt(job["planned_at"]) or now
        token = self._token_for(checked)
        page_id = str(checked["target"].get("page_id") or "")
        if job["state"] == "META_SCHEDULED" or job.get("meta_object_id"):
            if now < planned:
                return
            self._readback_published(cur, job, graph, checked)
            if job.get("ai_disclosure_required") and not job.get("ai_disclosure_verified"):
                self._notify(conn, job, f"Job đăng {job['id']} đã lên nhưng khai báo AI chưa xác minh.")
            return
        if job.get("late_override") and now >= planned:
            self._process_fb_internal(conn, cur, job, checked, graph, policy, now)
            return
        ahead = timedelta(hours=int(policy["publishing.fb_push_ahead_hours"]))
        min_lead = timedelta(minutes=int(policy["publishing.fb_meta_min_lead_minutes"]))
        max_days = timedelta(days=int(policy["publishing.fb_meta_max_days"]))
        if planned - now > ahead or planned - now > max_days:
            cur.execute(
                "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (planned - ahead, now, str(job["tenant_id"]), str(job["id"])),
            )
            return
        if planned - now < min_lead:
            self._hold(cur, job, "late_needs_decision")
            return
        if not token or not page_id:
            self._hold(cur, job, "target_not_ready")
            return
        body: dict[str, Any] = {
            "message": checked.get("caption") or "",
            "published": False,
            "scheduled_publish_time": int(planned.timestamp()),
        }
        fmt = str(job.get("format") or "post")
        path = f"/{page_id}/feed"
        step = "fb_create_scheduled"
        if fmt == "photo":
            urls = self._media_urls(list(checked["assets"]))
            if not urls:
                self._hold(cur, job, "media_url_unavailable")
                return
            path = f"/{page_id}/photos"
            step = "fb_photo"
            body["url"] = urls[0]
        elif fmt == "carousel":
            urls = self._media_urls(list(checked["assets"]))
            if not urls or len(urls) < 2:
                self._hold(cur, job, "media_url_unavailable")
                return
            attached = []
            for index, url in enumerate(urls, start=1):
                photo = self._write(
                    conn, cur, job, graph,
                    "fb_photo" if index == 1 else f"fb_photo_{index}",
                    f"/{page_id}/photos", token, {"url": url, "published": False},
                )
                media_id = str(photo.get("id") or "")
                if not media_id:
                    self._hold(cur, job, "media_url_unavailable")
                    return
                attached.append({"media_fbid": media_id})
            body["attached_media"] = attached
        created = self._write(
            conn, cur, job, graph, step, path, token, body,
            remember="object", remember_state="META_SCHEDULED", scheduled=planned,
        )
        post_id = str(job.get("meta_object_id") or created.get("post_id") or created.get("id") or "")
        read = self._call(
            graph, "GET", f"/{post_id}", token,
            query={"fields": "id,scheduled_publish_time,is_published,permalink"},
        )
        self._attempt(cur, job, "fb_readback", "ok", method="GET", path=f"/{post_id}")
        cur.execute(
            """
            UPDATE publish_jobs
               SET state = 'META_SCHEDULED', meta_object_id = %s, meta_scheduled_publish_time = %s,
                   permalink = %s, next_attempt_at = %s, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
               AND lease_owner = %s AND state = %s AND planned_at = %s
            """,
            (
                post_id, planned, read.get("permalink"), planned, now, str(job["tenant_id"]), str(job["id"]),
                job.get("lease_owner"), job.get("state"), job.get("planned_at"),
            ),
        )
        if cur.rowcount != 1:
            return
        job["state"] = "META_SCHEDULED"
        job["meta_object_id"] = post_id
        self._apply_fb_disclosure(conn, cur, job, graph, token, post_id)

    def _process_fb_internal(self, conn: Any, cur: Any, job: dict[str, Any], checked: Mapping[str, Any],
                             graph: PublishGraphClient, policy: Mapping[str, Any], now: datetime) -> None:
        planned = _as_dt(job["planned_at"]) or now
        if now < planned:
            cur.execute(
                "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (planned, now, str(job["tenant_id"]), str(job["id"])),
            )
            return
        if job.get("meta_object_id"):
            self._readback_published(cur, job, graph, checked)
            return
        token = self._token_for(checked)
        page_id = str(checked["target"].get("page_id") or "")
        if not token or not page_id:
            self._hold(cur, job, "target_not_ready")
            return
        path = f"/{page_id}/feed"
        body: dict[str, Any] = {"message": checked.get("caption") or "", "published": True}
        fmt = str(job.get("format") or "post")
        if fmt == "photo":
            urls = self._media_urls(list(checked["assets"]))
            if not urls:
                self._hold(cur, job, "media_url_unavailable")
                return
            path = f"/{page_id}/photos"
            body["url"] = urls[0]
        elif fmt == "carousel":
            urls = self._media_urls(list(checked["assets"]))
            if not urls or len(urls) < 2:
                self._hold(cur, job, "media_url_unavailable")
                return
            attached = []
            for index, url in enumerate(urls, start=1):
                photo = self._write(
                    conn, cur, job, graph,
                    "fb_photo" if index == 1 else f"fb_photo_{index}",
                    f"/{page_id}/photos", token, {"url": url, "published": False},
                )
                media_id = str(photo.get("id") or "")
                if not media_id:
                    self._hold(cur, job, "media_url_unavailable")
                    return
                attached.append({"media_fbid": media_id})
            body["attached_media"] = attached
        created = self._write(
            conn, cur, job, graph, "fb_publish_now", path, token, body, remember="object",
        )
        post_id = str(job.get("meta_object_id") or created.get("post_id") or created.get("id") or "")
        if not self._apply_fb_disclosure(conn, cur, job, graph, token, post_id):
            return
        self._readback_published(cur, job, graph, {**checked, "target": checked["target"]})
        if job.get("state") != "PUBLISHED":
            payload = self._call(graph, "GET", f"/{post_id}", token, query={"fields": "id,permalink,is_published,created_time"})
            self._mark_published(cur, job, payload, planned)

    def _reels_published_last_day(self, cur: Any, tenant: str, target_id: str, now: datetime) -> tuple[int, datetime | None]:
        since = now - timedelta(hours=24)
        cur.execute(
            """
            SELECT published_at FROM publish_jobs
             WHERE tenant_id = %s::uuid AND target_id = %s::uuid AND format = 'reel'
               AND state = 'PUBLISHED' AND published_at >= %s
             ORDER BY published_at
            """,
            (tenant, target_id, since),
        )
        rows = [row[0] for row in cur.fetchall()]
        oldest = _as_dt(rows[0]) if rows else None
        return len(rows), oldest

    def _process_reels(self, conn: Any, cur: Any, job: dict[str, Any], checked: Mapping[str, Any],
                       graph: PublishGraphClient, policy: Mapping[str, Any], now: datetime) -> None:
        planned = _as_dt(job["planned_at"]) or now
        token = self._token_for(checked)
        page_id = str(checked["target"].get("page_id") or "")
        if job.get("state") == "META_SCHEDULED" or job.get("meta_object_id"):
            if now < planned:
                return
            self._readback_published(cur, job, graph, checked)
            return
        max_days = timedelta(days=int(policy["publishing.fb_reels_max_days"]))
        min_lead = timedelta(minutes=int(policy["publishing.fb_meta_min_lead_minutes"]))
        if planned - now > max_days:
            cur.execute(
                "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (planned - max_days, now, str(job["tenant_id"]), str(job["id"])),
            )
            return
        if now < planned and planned - now < min_lead:
            cur.execute(
                "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (planned, now, str(job["tenant_id"]), str(job["id"])),
            )
            return
        count, oldest = self._reels_published_last_day(cur, str(job["tenant_id"]), str(job["target_id"]), now)
        limit = int(policy["publishing.fb_reels_daily_limit"])
        if count >= limit:
            nxt = (oldest or now) + timedelta(hours=24)
            if self._late({**job, "planned_at": planned, "state": "QUEUED"}, policy, nxt):
                self._hold(cur, job, "late_needs_decision")
            else:
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (nxt, now, str(job["tenant_id"]), str(job["id"])),
                )
            return
        urls = self._media_urls(list(checked["assets"]))
        if not urls:
            self._hold(cur, job, "media_url_unavailable")
            return
        if not token or not page_id:
            self._hold(cur, job, "target_not_ready")
            return
        start = self._write(conn, cur, job, graph, "reels_start", f"/{page_id}/video_reels", token, {"upload_phase": "start"})
        video_id = str(start.get("video_id") or start.get("id") or "")
        self._write(
            conn, cur, job, graph, "reels_upload", f"/{page_id}/video_reels", token,
            {"upload_phase": "upload", "video_id": video_id, "file_url": urls[0]},
        )
        publish_body: dict[str, Any] = {"upload_phase": "finish", "video_id": video_id}
        if job.get("ai_disclosure_required"):
            publish_body["is_ai_generated"] = True
        if planned - now > min_lead and planned - now <= max_days and now < planned:
            publish_body["video_state"] = "SCHEDULED"
            publish_body["scheduled_publish_time"] = int(planned.timestamp())
        else:
            if now < planned:
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (planned, now, str(job["tenant_id"]), str(job["id"])),
                )
                return
            publish_body["video_state"] = "PUBLISHED"
        published = self._write(
            conn, cur, job, graph, "reels_publish", f"/{page_id}/video_reels", token, publish_body,
            remember="object",
            remember_state="META_SCHEDULED" if publish_body.get("video_state") == "SCHEDULED" else None,
            scheduled=planned if publish_body.get("video_state") == "SCHEDULED" else None,
        )
        object_id = str(job.get("meta_object_id") or published.get("id") or video_id)
        if job.get("ai_disclosure_required"):
            cur.execute(
                """
                UPDATE publish_jobs SET ai_disclosure_verified = true, ai_disclosure_method = 'parameter', updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (now, str(job["tenant_id"]), str(job["id"])),
            )
            job["ai_disclosure_verified"] = True
        if publish_body.get("video_state") == "SCHEDULED":
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'META_SCHEDULED', meta_object_id = %s, next_attempt_at = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                   AND lease_owner = %s AND state = %s AND planned_at = %s
                """,
                (
                    object_id, planned, now, str(job["tenant_id"]), str(job["id"]),
                    job.get("lease_owner"), job.get("state"), job.get("planned_at"),
                ),
            )
            if cur.rowcount != 1:
                return
            job["state"] = "META_SCHEDULED"
            return
        self._mark_published(cur, job, {"id": object_id, "permalink": published.get("permalink")}, planned)

    def _process_ig(self, conn: Any, cur: Any, job: dict[str, Any], checked: Mapping[str, Any],
                    graph: PublishGraphClient, policy: Mapping[str, Any], now: datetime) -> None:
        planned = _as_dt(job["planned_at"]) or now
        lead = timedelta(minutes=int(policy["publishing.ig_container_lead_minutes"]))
        token = self._token_for(checked)
        ig_user_id = str(checked["target"].get("ig_user_id") or "")
        if not ig_user_id or ig_user_id == "me":
            self._hold(cur, job, "target_not_ready")
            return
        if job.get("meta_object_id"):
            self._readback_published(cur, job, graph, checked)
            return
        if job.get("container_created_at"):
            created_at = _as_dt(job.get("container_created_at"))
            if created_at and now - created_at > timedelta(hours=24):
                cur.execute(
                    """
                    UPDATE publish_jobs
                       SET container_id = NULL, child_container_ids = '[]'::jsonb, container_created_at = NULL,
                           state = 'QUEUED', updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (now, str(job["tenant_id"]), str(job["id"])),
                )
                job["container_id"] = None
                job["state"] = "QUEUED"
        if not job.get("container_id"):
            if planned - now > lead or planned - now >= timedelta(hours=24):
                nxt = planned - lead
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (nxt, now, str(job["tenant_id"]), str(job["id"])),
                )
                return
            urls = self._media_urls(list(checked["assets"]))
            if self._needs_media(str(job.get("format"))) and not urls:
                self._hold(cur, job, "media_url_unavailable")
                return
            if not token:
                self._hold(cur, job, "target_not_ready")
                return
            child_ids: list[str] = []
            fmt = str(job.get("format"))
            if fmt == "carousel":
                for index, url in enumerate(urls or [], start=1):
                    step = "ig_container_child" if index == 1 else f"ig_container_child_{index}"
                    child = self._write(
                        conn, cur, job, graph, step, f"/{ig_user_id}/media", token,
                        {"image_url": url, "is_carousel_item": True},
                    )
                    child_ids.append(str(child.get("id")))
                parent_body: dict[str, Any] = {"media_type": "CAROUSEL", "children": ",".join(child_ids),
                                               "caption": checked.get("caption") or ""}
                if job.get("ai_disclosure_required"):
                    parent_body["is_ai_generated"] = True
                created = self._write(
                    conn, cur, job, graph, "ig_container", f"/{ig_user_id}/media", token, parent_body,
                    remember="container",
                )
            else:
                body: dict[str, Any] = {"caption": checked.get("caption") or ""}
                if fmt == "reel":
                    body["media_type"] = "REELS"
                    body["video_url"] = (urls or [""])[0]
                else:
                    body["image_url"] = (urls or [""])[0]
                if job.get("ai_disclosure_required"):
                    body["is_ai_generated"] = True
                created = self._write(
                    conn, cur, job, graph, "ig_container", f"/{ig_user_id}/media", token, body,
                    remember="container",
                )
            container_id = str(job.get("container_id") or created.get("id") or "")
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'CONTAINER_CREATED', container_id = %s, child_container_ids = %s::jsonb,
                       container_created_at = %s, next_attempt_at = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (container_id, json.dumps(child_ids), now, now, now, str(job["tenant_id"]), str(job["id"])),
            )
            job["state"] = "CONTAINER_CREATED"
            job["container_id"] = container_id
            if job.get("ai_disclosure_required"):
                cur.execute(
                    """
                    UPDATE publish_jobs SET ai_disclosure_verified = true, ai_disclosure_method = 'parameter'
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (str(job["tenant_id"]), str(job["id"])),
                )
                job["ai_disclosure_verified"] = True
        status = self._call(
            graph, "GET", f"/{job['container_id']}", token or "",
            query={"fields": "status_code"},
        )
        self._attempt(cur, job, "ig_status", "ok", method="GET", path=f"/{job['container_id']}")
        code = str(status.get("status_code") or "")
        if code in {"ERROR", "EXPIRED"}:
            self._fail(conn, cur, job, "E_META_VALIDATION")
            return
        if code != "FINISHED":
            poll = int(policy.get("publishing.ig_status_poll_seconds") or 60)
            created_at = _as_dt(job.get("container_created_at")) or now
            if now - created_at > timedelta(minutes=5):
                self._retry_later(cur, job, policy, "E_TRANSIENT")
            else:
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (now + timedelta(seconds=poll), now, str(job["tenant_id"]), str(job["id"])),
                )
            return
        if now < planned:
            cur.execute(
                "UPDATE publish_jobs SET next_attempt_at = %s, updated_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (planned, now, str(job["tenant_id"]), str(job["id"])),
            )
            return
        quota = self._call(
            graph, "GET", f"/{ig_user_id}/content_publishing_limit", token or "",
            query={"fields": "quota_usage,config"},
        )
        self._attempt(cur, job, "ig_quota", "ok", method="GET", path=f"/{ig_user_id}/content_publishing_limit")
        rows = quota.get("data") if isinstance(quota.get("data"), list) else [quota]
        first = rows[0] if rows and isinstance(rows[0], dict) else {}
        usage = int(first.get("quota_usage") or 0)
        config = first.get("config") if isinstance(first.get("config"), dict) else {}
        total = int(config.get("quota_total") or first.get("quota_total") or 0)
        remaining = total - usage
        if remaining <= 0:
            self._hold(cur, job, "ig_quota_exhausted")
            note_publish_failure(
                cur, conn, job, reason="ig_quota_exhausted", immediate=True,
                clock_now=_now(self.service._clock), environ=self.service._environ,
            )
            self._notify(conn, job, f"Job đăng {job['id']} hết quota IG.")
            return
        reserve = policy.get("publishing.ig_quota_reserve")
        if reserve is not None and remaining < int(reserve) and int(job.get("priority") or 0) <= 0:
            self._hold(cur, job, "ig_quota_reserve")
            self._notify(conn, job, f"Job đăng {job['id']} dưới mức dự trữ quota IG.")
            return
        published = self._write(
            conn, cur, job, graph, "ig_publish", f"/{ig_user_id}/media_publish", token or "",
            {"creation_id": job["container_id"]}, remember="object",
        )
        media_id = str(job.get("meta_object_id") or published.get("id") or "")
        read = self._call(graph, "GET", f"/{media_id}", token or "", query={"fields": "id,permalink,timestamp"})
        self._attempt(cur, job, "ig_readback", "ok", method="GET", path=f"/{media_id}")
        self._mark_published(cur, job, read, planned)

    def process_tenant(self, tenant: str, owner: str = "e8-worker") -> int:
        conn = self.service._connect()
        processed = 0
        try:
            if safety_enabled(self.service._environ):
                processed += self.cancel_killed_schedules(conn, tenant, owner)
                from ptt_meta.content_post_requests import ContentPostRequests

                ContentPostRequests(self.service, transport=self.transport).execute_approved(tenant)
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                policy = publishing_policy({})
                jobs = self.claim(cur, tenant, owner, int(policy.get("publishing.lease_seconds") or 300))
            conn.commit()
            for job in jobs:
                with conn.cursor() as cur:
                    self.service._scope(cur, tenant, str(job["client_id"]))
                    self.process_job(conn, cur, job)
                    processed += 1
                conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return processed

    def cancel_killed_schedules(self, conn: Any, tenant: str, owner: str) -> int:
        now = _now(self.service._clock)
        done = 0
        with conn.cursor() as cur:
            self.service._scope(cur, tenant, None)
            cur.execute(
                """
                SELECT * FROM publish_jobs
                 WHERE tenant_id = %s::uuid
                   AND state = 'META_SCHEDULED'
                   AND meta_object_id IS NOT NULL
                   AND (lease_expires_at IS NULL OR lease_expires_at <= %s)
                 ORDER BY planned_at, created_at
                 FOR UPDATE SKIP LOCKED
                """,
                (tenant, now),
            )
            names = [d[0] for d in cur.description]
            jobs = [dict(zip(names, row)) for row in cur.fetchall()]
        conn.commit()
        for job in jobs:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, str(job["client_id"]))
                kill = evaluate_publish_kill(
                    cur, tenant, str(job["client_id"]), str(job["target_id"]), self.service._environ,
                )
                if not kill.blocked or kill.unknown:
                    conn.commit()
                    continue
                policy = publishing_policy(load_content_policy(cur, tenant, str(job["client_id"])))
                lease_seconds = int(policy.get("publishing.lease_seconds") or 300)
                expires = now + timedelta(seconds=lease_seconds)
                cur.execute(
                    """
                    UPDATE publish_jobs
                       SET lease_owner = %s, lease_expires_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid AND state = 'META_SCHEDULED'
                       AND (lease_expires_at IS NULL OR lease_expires_at <= %s)
                    """,
                    (owner, expires, now, tenant, str(job["id"]), now),
                )
                if cur.rowcount != 1:
                    conn.commit()
                    continue
                job["lease_owner"] = owner
                job["lease_expires_at"] = expires
            conn.commit()
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, str(job["client_id"]))
                self.cancel_scheduled_on_meta(
                    conn, cur, job, reason=kill.reason or "kill", actor=owner,
                    user_cancel=False, kill=kill,
                )
                done += 1
            conn.commit()
        return done

    def cancel_scheduled_on_meta(
        self,
        conn: Any,
        cur: Any,
        job: dict[str, Any],
        *,
        reason: str,
        actor: str,
        user_cancel: bool,
        kill: Any = None,
    ) -> str:
        now = _now(self.service._clock)
        kill_gate = evaluate_publish_kill(
            cur, str(job["tenant_id"]), str(job["client_id"]), str(job["target_id"]),
            self.service._environ, allow_k1_k2_k6=True,
        )
        if kill_gate.blocked:
            if kill is not None:
                record_kill_action(
                    cur, job, level=kill.level or kill_gate.level or "K0", category="cancel_failed",
                    activated_at=kill.activated_at or kill_gate.activated_at or now,
                    switch_id=kill.switch_id, error_code=kill_gate.reason or "kill_switch_active:K0", now=now,
                )
            return kill_gate.reason or "kill_switch_active:K0"
        if str(job.get("format") or "") == "reel":
            if kill is not None:
                record_kill_action(
                    cur, job, level=kill.level or "K6", category="cancel_unsupported",
                    activated_at=kill.activated_at or now, switch_id=kill.switch_id,
                    error_code="reels_cancel_unsupported", now=now,
                )
            return "reels_cancel_unsupported"
        cur.execute(
            "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (str(job["tenant_id"]), str(job["target_id"])),
        )
        cancel_target = self.service._row(cur) or {}
        graph = self.graph(job, target=cancel_target)
        if self._abort_if_stored_graph_objects_blocked(conn, cur, job):
            return str(getattr(self, "_graph_preload_hold", None) or "stored_object_foreign")
        if not graph.available:
            if kill is not None:
                record_kill_action(
                    cur, job, level=kill.level or "K6", category="cancel_failed",
                    activated_at=kill.activated_at or now, switch_id=kill.switch_id,
                    error_code="transport_missing", now=now,
                )
            return "transport_missing"
        try:
            checked = self.service.recheck(
                conn, cur, str(job["tenant_id"]), str(job["client_id"]), str(job["content_item_id"]),
                str(job["variant_id"]) if job.get("variant_id") else None,
                str(job["target_id"]), planned_at=_as_dt(job.get("planned_at")), require_future=False,
            )
        except PublishError:
            checked = None
        token = None
        if checked:
            token = self._token_for(checked)
        if not token:
            cur.execute(
                "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (str(job["tenant_id"]), str(job["target_id"])),
            )
            target = self.service._row(cur) or {}
            token = self.service.decrypt_blob(target.get("page_token_encrypted"))
        if not token:
            return "target_not_ready"
        object_id = str(job.get("meta_object_id") or "")
        if not self._still_owned(cur, job) or str(job.get("state") or "") != "META_SCHEDULED":
            return "job_in_flight" if job.get("lease_owner") else "cancel_failed"
        self._gate_cur = cur
        self._gate_job = job
        self._gate_mode = "protect"
        try:
            payload = graph.request(
                "GET", f"/{object_id}", token, query={"fields": "id,is_published"},
            )
        except PublishGraphError as exc:
            if kill is not None:
                record_kill_action(
                    cur, job, level=kill.level or "K6", category="cancel_failed",
                    activated_at=kill.activated_at or now, switch_id=kill.switch_id,
                    error_code=exc.code, now=now,
                )
            return "cancel_failed"
        if payload.get("is_published") is True:
            if kill is not None:
                record_kill_action(
                    cur, job, level=kill.level or "K6", category="published_during_kill",
                    activated_at=kill.activated_at or now, switch_id=kill.switch_id, now=now,
                )
            return "published_during_kill"
        if not self._still_owned(cur, job) or str(job.get("state") or "") != "META_SCHEDULED":
            return "job_in_flight" if job.get("lease_owner") else "cancel_failed"
        held_user_lease = False
        if kill is None:
            policy = publishing_policy(load_content_policy(cur, str(job["tenant_id"]), str(job["client_id"])))
            lease_seconds = int(policy.get("publishing.lease_seconds") or 300)
            owner = f"cancel:{actor}:{uuid.uuid4()}"
            expires = now + timedelta(seconds=lease_seconds)
            cur.execute(
                """
                UPDATE publish_jobs
                   SET lease_owner = %s, lease_expires_at = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND state = 'META_SCHEDULED'
                   AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= %s)
                """,
                (owner, expires, now, str(job["tenant_id"]), str(job["id"]), now),
            )
            if cur.rowcount != 1:
                return "job_in_flight"
            job["lease_owner"] = owner
            job["lease_expires_at"] = expires
            held_user_lease = True
        self._begin_attempt(cur, job)
        self._attempt(cur, job, "kill_cancel" if kill is not None else "user_cancel", "unknown",
                      method="DELETE", path=f"/{object_id}")
        self._commit_scope(conn, cur, job)
        unknown = False
        try:
            graph.request("DELETE", f"/{object_id}", token)
        except PublishGraphError as exc:
            if exc.code == "transport_unknown":
                unknown = True
                cur.execute(
                    """
                    UPDATE publish_attempts
                       SET error_code = 'transport_unknown'
                     WHERE tenant_id = %s::uuid AND job_id = %s::uuid
                       AND attempt_no = %s AND step = %s AND outcome = 'unknown'
                    """,
                    (
                        str(job["tenant_id"]), str(job["id"]),
                        int(job.get("_attempt_no") or 0),
                        "kill_cancel" if kill is not None else "user_cancel",
                    ),
                )
            else:
                if kill is not None:
                    record_kill_action(
                        cur, job, level=kill.level or "K6", category="cancel_failed",
                        activated_at=kill.activated_at or now, switch_id=kill.switch_id,
                        error_code=exc.code, now=now,
                    )
                self._drop_user_cancel_lease(conn, cur, job, held_user_lease)
                return "cancel_failed"
        gone = self._object_gone(graph, object_id, token)
        if gone is not True:
            if kill is not None:
                record_kill_action(
                    cur, job, level=kill.level or "K6", category="cancel_failed",
                    activated_at=kill.activated_at or now, switch_id=kill.switch_id,
                    error_code="cancel_unknown" if unknown or gone is None else "still_present",
                    now=now,
                )
            self._drop_user_cancel_lease(conn, cur, job, held_user_lease)
            return "cancel_unknown" if unknown or gone is None else "cancel_failed"
        owner = job.get("lease_owner")
        if user_cancel:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'CANCELLED', cancel_reason = %s, cancelled_by = %s, cancelled_at = %s,
                       meta_object_id = NULL, meta_scheduled_publish_time = NULL,
                       lease_owner = NULL, lease_expires_at = NULL, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND state = 'META_SCHEDULED'
                   AND lease_owner = %s
                """,
                (reason, actor, now, now, str(job["tenant_id"]), str(job["id"]), owner),
            )
            if cur.rowcount != 1:
                self._drop_user_cancel_lease(conn, cur, job, held_user_lease)
                return "cancel_failed"
            job["state"] = "CANCELLED"
        else:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'QUEUED', meta_object_id = NULL, meta_scheduled_publish_time = NULL,
                       hold_reason = NULL, resume_state = NULL, lease_owner = NULL, lease_expires_at = NULL,
                       next_attempt_at = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND state = 'META_SCHEDULED'
                   AND lease_owner = %s
                """,
                (now, now, str(job["tenant_id"]), str(job["id"]), owner),
            )
            if cur.rowcount != 1:
                self._drop_user_cancel_lease(conn, cur, job, held_user_lease)
                return "cancel_failed"
            job["state"] = "QUEUED"
            job["meta_object_id"] = None
        if kill is not None:
            record_kill_action(
                cur, job, level=kill.level or "K6", category="cancelled_on_meta",
                activated_at=kill.activated_at or now, switch_id=kill.switch_id, now=now,
            )
        self._begin_attempt(cur, job)
        self._attempt(cur, job, "kill_cancel" if kill is not None else "user_cancel", "ok",
                      method="DELETE", path=f"/{object_id}")
        return "cancelled_on_meta"

    def _drop_user_cancel_lease(self, conn: Any, cur: Any, job: Mapping[str, Any], held: bool) -> None:
        if not held or not job.get("lease_owner"):
            return
        self._release_own_lease(cur, job)
        conn.commit()
        self.service._scope(cur, str(job["tenant_id"]), str(job["client_id"]))
        job["lease_owner"] = None
        job["lease_expires_at"] = None

    def _object_gone(self, graph: PublishGraphClient, object_id: str, token: str) -> bool | None:
        try:
            payload = graph.request("GET", f"/{object_id}", token, query={"fields": "id"})
        except PublishGraphError as exc:
            if graph_object_missing(exc):
                return True
            return None
        if payload.get("id"):
            return False
        return None
