"""Content Agent E9: R3 post_delete / post_caption_edit / ai_disclosure_remove.

Uses content_post_requests, not ads change requests. Only an APPROVED request may
DELETE a published post or set is_ai_generated=false. Instagram actions that the
API cannot confirm become MANUAL_REQUIRED without a Graph call.

Proposal recorded for the owner: an approved R3 still runs while K1/K2/K6 are on,
and is blocked while K0 is on.
"""
from __future__ import annotations

import uuid
from typing import Any, Mapping

from ptt_meta.content_kill import evaluate_publish_kill, graph_object_missing, safety_enabled
from ptt_meta.content_publish import ContentPublish, PublishError, _iso, _now
from ptt_meta.content_publish_graph import PublishGraphClient, PublishGraphError

REQUEST_CAP = "content_post:request"
EXECUTE_CAP = "content_post:execute"
TAKEDOWN_CAP = "content:takedown"
ACTIONS = frozenset({"post_delete", "post_caption_edit", "ai_disclosure_remove"})
VIEW_CAPS = frozenset({REQUEST_CAP, EXECUTE_CAP, TAKEDOWN_CAP, "content_kill:view", "content_publish:view"})


def _public(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "client_id": str(row["client_id"]),
        "job_id": str(row["job_id"]),
        "target_id": str(row["target_id"]),
        "meta_object_id": row.get("meta_object_id"),
        "action": row.get("action"),
        "risk_level": row.get("risk_level"),
        "never_auto": bool(row.get("never_auto")),
        "status": row.get("status"),
        "reason": row.get("reason"),
        "proposed_caption": row.get("proposed_caption"),
        "requested_by": row.get("requested_by"),
        "requested_at": _iso(row.get("requested_at")),
        "decided_by": row.get("decided_by"),
        "decided_at": _iso(row.get("decided_at")),
        "decision_note": row.get("decision_note"),
        "executed_at": _iso(row.get("executed_at")),
        "result_code": row.get("result_code"),
    }


class ContentPostRequests:
    def __init__(self, service: ContentPublish, *, transport: Any = None) -> None:
        self.service = service
        self.transport = transport if transport is not None else getattr(service, "_transport", None)

    def graph(
        self,
        job: Mapping[str, Any] | None = None,
        *,
        target: Mapping[str, Any] | None = None,
    ) -> PublishGraphClient:
        transport = self.transport
        if transport is None and job is not None and target is not None:
            from ptt_meta.content_graph_http import resolve_content_publish_transport

            transport = resolve_content_publish_transport(self.service._environ, job, target)
        return PublishGraphClient(transport=transport, environ=self.service._environ)

    def _row(self, cur: Any) -> dict[str, Any] | None:
        raw = cur.fetchone()
        if raw is None:
            return None
        return dict(zip([d[0] for d in cur.description], raw))

    def _load(self, cur: Any, tenant: str, request_id: str, *, for_update: bool = False) -> dict[str, Any]:
        lock = " FOR UPDATE" if for_update else ""
        cur.execute(
            f"SELECT * FROM content_post_requests WHERE tenant_id = %s::uuid AND id = %s::uuid{lock}",
            (tenant, request_id),
        )
        row = self._row(cur)
        if row is None:
            raise PublishError("not_found", 404)
        return row

    def list_requests(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if not (caps & VIEW_CAPS):
                    raise PublishError("forbidden", 403)
                cur.execute(
                    """
                    SELECT * FROM content_post_requests
                     WHERE tenant_id = %s::uuid
                     ORDER BY requested_at DESC, id
                    """,
                    (tenant,),
                )
                names = [d[0] for d in cur.description]
                rows = [dict(zip(names, raw)) for raw in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        visible = [_public(row) for row in rows if self.service._scope_allows(client_scope, str(row["client_id"]))]
        return {"requests": visible}

    def create(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
               client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        reason = str(payload.get("reason") or "").strip()
        if not reason:
            raise PublishError("reason_required", 400)
        action = str(payload.get("action") or "")
        if action not in ACTIONS:
            raise PublishError("action_invalid", 400)
        job_id = str(payload.get("job_id") or "")
        caption = payload.get("proposed_caption")
        if action == "post_caption_edit" and not str(caption or "").strip():
            raise PublishError("caption_required", 400)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if REQUEST_CAP not in caps:
                    raise PublishError("forbidden", 403)
                job = self.service._load_job(cur, tenant, job_id)
                if not self.service._scope_allows(client_scope, str(job["client_id"])):
                    raise PublishError("not_found", 404)
                if job["state"] != "PUBLISHED" or not job.get("meta_object_id"):
                    raise PublishError("job_not_published", 409)
                self.service._scope(cur, tenant, str(job["client_id"]))
                request_id = str(uuid.uuid4())
                now = _now(self.service._clock)
                cur.execute(
                    """
                    INSERT INTO content_post_requests (
                        id, tenant_id, client_id, job_id, target_id, meta_object_id, action,
                        reason, proposed_caption, requested_by, requested_at, created_at, updated_at
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s,
                        %s, %s, %s, %s, %s, %s
                    )
                    """,
                    (
                        request_id, tenant, str(job["client_id"]), job_id, str(job["target_id"]),
                        str(job["meta_object_id"]), action, reason,
                        str(caption).strip() if caption else None, actor, now, now, now,
                    ),
                )
                self.service._audit(cur, tenant, actor, "content_post.requested", request_id, {
                    "action": action, "job_id": job_id,
                })
                row = self._load(cur, tenant, request_id)
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self.service._db_error(exc) from exc
        finally:
            conn.close()
        return _public(row)

    def decide(self, tenant: str, actor: str, request_id: str, *, approve: bool,
               note: str = "", client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if TAKEDOWN_CAP not in caps:
                    raise PublishError("forbidden", 403)
                row = self._load(cur, tenant, request_id, for_update=True)
                if not self.service._scope_allows(client_scope, str(row["client_id"])):
                    raise PublishError("not_found", 404)
                if row["status"] != "PENDING_APPROVAL":
                    raise PublishError("not_pending", 409)
                if str(row["requested_by"]) == actor:
                    raise PublishError("self_approve_forbidden", 409)
                now = _now(self.service._clock)
                status = "APPROVED" if approve else "REJECTED"
                cur.execute(
                    """
                    UPDATE content_post_requests
                       SET status = %s, decided_by = %s, decided_at = %s, decision_note = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (status, actor, now, note or None, now, tenant, request_id),
                )
                self.service._audit(cur, tenant, actor, f"content_post.{status.lower()}", request_id, {"status": status})
                row = self._load(cur, tenant, request_id)
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self.service._db_error(exc) from exc
        finally:
            conn.close()
        return _public(row)

    def cancel(self, tenant: str, actor: str, request_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if REQUEST_CAP not in caps and TAKEDOWN_CAP not in caps:
                    raise PublishError("forbidden", 403)
                row = self._load(cur, tenant, request_id, for_update=True)
                if not self.service._scope_allows(client_scope, str(row["client_id"])):
                    raise PublishError("not_found", 404)
                if row["status"] not in {"PENDING_APPROVAL", "APPROVED"}:
                    raise PublishError("not_cancellable", 409)
                now = _now(self.service._clock)
                cur.execute(
                    """
                    UPDATE content_post_requests
                       SET status = 'CANCELLED', updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (now, tenant, request_id),
                )
                row = self._load(cur, tenant, request_id)
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        finally:
            conn.close()
        return _public(row)

    def execute(self, tenant: str, actor: str, request_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        if not safety_enabled(self.service._environ):
            raise PublishError("content_safety_disabled", 404)
        conn = self.service._connect()
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                caps = self.service._caps(cur, tenant, actor)
                if EXECUTE_CAP not in caps:
                    raise PublishError("forbidden", 403)
                row = self._load(cur, tenant, request_id, for_update=True)
                if not self.service._scope_allows(client_scope, str(row["client_id"])):
                    raise PublishError("not_found", 404)
                if row["status"] != "APPROVED":
                    raise PublishError("not_approved", 409)
                result = self._execute_row(conn, cur, row, actor)
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self.service._db_error(exc) from exc
        finally:
            conn.close()
        return result

    def execute_approved(self, tenant: str) -> int:
        if not safety_enabled(self.service._environ):
            return 0
        conn = self.service._connect()
        done = 0
        try:
            with conn.cursor() as cur:
                self.service._scope(cur, tenant, None)
                cur.execute(
                    """
                    SELECT id::text FROM content_post_requests
                     WHERE tenant_id = %s::uuid AND status = 'APPROVED'
                     ORDER BY decided_at, id
                    """,
                    (tenant,),
                )
                ids = [row[0] for row in cur.fetchall()]
            conn.commit()
            for request_id in ids:
                with conn.cursor() as cur:
                    self.service._scope(cur, tenant, None)
                    row = self._load(cur, tenant, request_id, for_update=True)
                    if row["status"] != "APPROVED":
                        conn.commit()
                        continue
                    try:
                        self._execute_row(conn, cur, row, "e9-worker")
                    except PublishError as exc:
                        if str(exc.code).startswith("kill_switch_active"):
                            conn.commit()
                            continue
                        raise
                    done += 1
                conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return done

    def _execute_row(self, conn: Any, cur: Any, row: dict[str, Any], actor: str) -> dict[str, Any]:
        result = self._execute_row_body(conn, cur, row, actor)
        from ptt_meta.content_ca1_auto import disable_after_quick_takedown

        disable_after_quick_takedown(self.service, conn, cur, row, result)
        return result

    def _execute_row_body(self, conn: Any, cur: Any, row: dict[str, Any], actor: str) -> dict[str, Any]:
        tenant = str(row["tenant_id"])
        self.service._scope(cur, tenant, str(row["client_id"]))
        kill = evaluate_publish_kill(
            cur, tenant, str(row["client_id"]), str(row["target_id"]), self.service._environ,
            allow_k1_k2_k6=True,
        )
        now = _now(self.service._clock)
        if kill.blocked:
            raise PublishError(kill.reason or "kill_switch_active:K0", 409)
        job = self.service._load_job(cur, tenant, str(row["job_id"]))
        cur.execute(
            "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, str(row["target_id"])),
        )
        target = self.service._row(cur)
        if target is None:
            raise PublishError("not_found", 404)
        if str(target.get("channel")) == "ig" or str(job.get("channel")) == "ig":
            cur.execute(
                """
                UPDATE content_post_requests
                   SET status = 'MANUAL_REQUIRED', result_code = 'ig_manual_required',
                       executed_at = %s, updated_at = %s
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (now, now, tenant, str(row["id"])),
            )
            return _public(self._load(cur, tenant, str(row["id"])))
        graph = self.graph(job, target=target)
        if not graph.available:
            raise PublishError("transport_missing", 409)
        token = self.service.decrypt_blob(target.get("page_token_encrypted"))
        if not token:
            raise PublishError("target_not_ready", 409)
        object_id = str(row["meta_object_id"])
        cur.execute(
            """
            UPDATE content_post_requests SET status = 'EXECUTING', updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (now, tenant, str(row["id"])),
        )
        try:
            before = graph.request("GET", f"/{object_id}", token, query={"fields": "id,message,is_ai_generated,is_published"})
        except PublishGraphError as exc:
            return self._finish(cur, tenant, str(row["id"]), "FAILED", exc.code, now)
        action = str(row["action"])
        try:
            if action == "post_delete":
                if before.get("is_published") is False:
                    return self._finish(cur, tenant, str(row["id"]), "FAILED", "not_published", now)
                try:
                    graph.request("DELETE", f"/{object_id}", token)
                except PublishGraphError as exc:
                    if exc.code != "transport_unknown":
                        return self._finish(cur, tenant, str(row["id"]), "FAILED", exc.code, now)
                gone = self._gone(graph, object_id, token)
                if gone is True:
                    return self._finish(cur, tenant, str(row["id"]), "DONE", "deleted", now)
                if gone is False:
                    return self._finish(cur, tenant, str(row["id"]), "FAILED", "delete_unconfirmed", now)
                return self._finish(cur, tenant, str(row["id"]), "FAILED", "delete_unknown", now)
            if action == "post_caption_edit":
                caption = str(row.get("proposed_caption") or "")
                try:
                    graph.request("POST", f"/{object_id}", token, {"message": caption})
                except PublishGraphError as exc:
                    if exc.code != "transport_unknown":
                        return self._finish(cur, tenant, str(row["id"]), "FAILED", exc.code, now)
                after = graph.request("GET", f"/{object_id}", token, query={"fields": "id,message"})
                if str(after.get("message") or "") == caption:
                    return self._finish(cur, tenant, str(row["id"]), "DONE", "caption_edited", now)
                return self._finish(cur, tenant, str(row["id"]), "FAILED", "caption_unconfirmed", now)
            if action == "ai_disclosure_remove":
                try:
                    graph.request("POST", f"/{object_id}", token, {"is_ai_generated": False})
                except PublishGraphError as exc:
                    if exc.code != "transport_unknown":
                        return self._finish(cur, tenant, str(row["id"]), "FAILED", exc.code, now)
                after = graph.request("GET", f"/{object_id}", token, query={"fields": "id,is_ai_generated"})
                if after.get("is_ai_generated") is False:
                    return self._finish(cur, tenant, str(row["id"]), "DONE", "disclosure_removed", now)
                return self._finish(cur, tenant, str(row["id"]), "FAILED", "disclosure_unconfirmed", now)
        except PublishGraphError as exc:
            return self._finish(cur, tenant, str(row["id"]), "FAILED", exc.code, now)
        return self._finish(cur, tenant, str(row["id"]), "FAILED", "action_invalid", now)

    def _gone(self, graph: PublishGraphClient, object_id: str, token: str) -> bool | None:
        try:
            payload = graph.request("GET", f"/{object_id}", token, query={"fields": "id"})
        except PublishGraphError as exc:
            if graph_object_missing(exc):
                return True
            return None
        if payload.get("id"):
            return False
        return None

    def _finish(self, cur: Any, tenant: str, request_id: str, status: str, code: str, now: Any) -> dict[str, Any]:
        cur.execute(
            """
            UPDATE content_post_requests
               SET status = %s, result_code = %s, executed_at = %s, updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (status, code, now, now, tenant, request_id),
        )
        return _public(self._load(cur, tenant, request_id))
