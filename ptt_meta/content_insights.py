"""Content Agent E10: organic insights reads. Mock Graph only; no default transport.

K0 blocks Graph reads. K6 does not. Missing metrics stay null. Rate-limit and
transport errors keep the previous row. Tokens stay in the Authorization header.
"""
from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Any, Mapping

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_kill import graph_object_missing
from ptt_meta.content_publish import ContentPublish, PublishError, publish_enabled
from ptt_meta.content_publish_graph import PublishGraphClient, PublishGraphError
from ptt_meta.kill_switches import K0_ACTIVE_SQL, k0_env_engaged
from ptt_meta.policy_params import load_content_policy

INSIGHTS_FLAG = "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED"
VIEW_CAP = "content_insights:view"
PROPOSE_CAP = "content_boost:propose"
METRIC_SET_VERSION = "e10-v21-organic"
INSIGHTS_DISABLED = "content_insights_disabled"

# Graph metric names need a live check. Values are stored raw; missing names stay null.
METRIC_MAP = {
    "post": {
        "fb_page": {
            "reach": "post_impressions_unique",
            "engagement": "post_engaged_users",
            "clicks": "post_clicks",
            "video_views": "post_video_views",
        },
        "ig": {
            "reach": "reach",
            "engagement": "engagement",
            "clicks": "profile_visits",
            "video_views": "plays",
        },
    },
    "page": {
        "reach": "page_impressions_unique",
        "engagement": "page_post_engagements",
        "clicks": "page_total_actions",
        "video_views": "page_video_views",
    },
    "ig_account": {
        "reach": "reach",
        "engagement": "accounts_engaged",
        "clicks": "profile_links_taps",
        "video_views": "views",
    },
}


def insights_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(INSIGHTS_FLAG, environ) and publish_enabled(environ)


def require_insights(environ: Mapping[str, str] | None = None) -> None:
    if not insights_enabled(environ):
        raise PublishError(INSIGHTS_DISABLED, 404)


def _now(clock: Any) -> datetime:
    if clock is None:
        return datetime.now(timezone.utc)
    value = clock() if callable(clock) else clock
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        stamp = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return stamp.isoformat()
    return str(value)


def _metric_names(scope: str, channel: str) -> dict[str, str]:
    if scope == "post":
        return dict(METRIC_MAP["post"].get(channel) or {})
    return dict(METRIC_MAP.get(scope) or {})


def parse_insight_metrics(payload: Mapping[str, Any], names: Mapping[str, str]) -> dict[str, Any]:
    raw_rows = payload.get("data") if isinstance(payload.get("data"), list) else []
    by_name: dict[str, Any] = {}
    for row in raw_rows:
        if not isinstance(row, Mapping):
            continue
        name = str(row.get("name") or "")
        values = row.get("values") if isinstance(row.get("values"), list) else []
        value = None
        if values and isinstance(values[0], Mapping):
            value = values[0].get("value")
        elif "value" in row:
            value = row.get("value")
        by_name[name] = value
    metrics: dict[str, Any] = {"_raw": by_name}
    for key, graph_name in names.items():
        metrics[key] = by_name[graph_name] if graph_name in by_name else None
    return metrics


def graph_rate_limited(exc: PublishGraphError) -> bool:
    if exc.http_status in (429,) or (exc.http_status is not None and exc.http_status >= 500):
        return True
    message = (exc.message or "").lower()
    return exc.http_status == 400 and "application request limit reached" in message


class ContentInsights:
    def __init__(
        self,
        connect: Any,
        *,
        clock: Any = None,
        environ: Mapping[str, str] | None = None,
        decrypt: Any = None,
        transport: Any = None,
    ) -> None:
        self._connect = connect
        self._clock = clock
        self._environ = environ
        self._transport = transport
        self._publish = ContentPublish(connect, clock=clock, environ=environ, decrypt=decrypt, transport=transport)
        self._graph = PublishGraphClient(transport=transport, environ=environ)

    def _graph_for(
        self,
        job: Mapping[str, Any] | None = None,
        *,
        target: Mapping[str, Any] | None = None,
    ) -> PublishGraphClient:
        if self._transport is not None:
            return PublishGraphClient(transport=self._transport, environ=self._environ)
        from ptt_meta.content_graph_http import (
            resolve_content_publish_transport,
            resolve_content_publish_transport_optional_target,
        )

        resolved = None
        if job is not None and target is not None:
            resolved = resolve_content_publish_transport(self._environ, job, target, flow="insights")
        else:
            resolved = resolve_content_publish_transport_optional_target(
                self._environ, job=job, target=target, flow="insights",
            )
        return PublishGraphClient(transport=resolved, environ=self._environ)

    def me(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_insights(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, None)
                caps = sorted(self._publish._caps(cur, tenant, actor))
            conn.commit()
        finally:
            conn.close()
        if VIEW_CAP not in caps and PROPOSE_CAP not in caps:
            raise PublishError("forbidden", 403)
        scope: Any = "*" if client_scope == "*" else [str(item) for item in (client_scope or [])]
        return {
            "caps": caps,
            "client_scope": scope,
            "insights_enabled": True,
            "publish_enabled": True,
        }

    def list_posts(
        self, tenant: str, actor: str, query: Mapping[str, str], *, client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._environ)
        client_id = str(query.get("client_id") or "")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._require_view(cur, tenant, actor)
                client_id = self._client(cur, tenant, client_id, client_scope)
                self._publish._scope(cur, tenant, client_id)
                sql = """
                    SELECT id::text, client_id::text, target_id::text, job_id::text, scope, channel,
                           meta_object_id, date::text, metrics, metric_set_version, fetched_at
                      FROM content_insights
                     WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND scope = 'post'
                """
                args: list[Any] = [tenant, client_id]
                if query.get("target_id"):
                    sql += " AND target_id = %s::uuid"
                    args.append(query["target_id"])
                if query.get("from"):
                    sql += " AND date >= %s::date"
                    args.append(query["from"])
                if query.get("to"):
                    sql += " AND date <= %s::date"
                    args.append(query["to"])
                sql += " ORDER BY date DESC, meta_object_id"
                cur.execute(sql, args)
                rows = [self._insight_row(cur, row) for row in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        return {"posts": rows}

    def refresh_tenant(self, tenant: str) -> dict[str, Any]:
        """Worker pass. No transport or K0 means no Graph call and no fake metrics."""
        if not insights_enabled(self._environ):
            return {"ran": False, "reason": INSIGHTS_DISABLED}
        conn = self._connect()
        fetched = skipped = kept = 0
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, None)
                blocked, reason = self._k0_blocks_reads(cur)
                if blocked:
                    conn.commit()
                    return {"ran": True, "skipped": True, "reason": reason, "fetched": 0}
                if self._transport is None:
                    from ptt_meta.content_graph_http import content_real_gate_ok
                    from ptt_meta.content_graph_http import E_PILOT_EMPTY, E_REAL_OFF
                    from ptt_meta.graph_version import GRAPH_VERSION_UNSET

                    gate = content_real_gate_ok(self._environ, "insights")
                    if gate is not None:
                        conn.commit()
                        if gate in {E_REAL_OFF, E_PILOT_EMPTY, GRAPH_VERSION_UNSET, "vault_not_configured"}:
                            gate = "transport_missing"
                        return {"ran": True, "skipped": True, "reason": gate, "fetched": 0}
                jobs = self._published_jobs(cur, tenant)
                targets = self._connected_targets(cur, tenant)
            conn.commit()
            for job in jobs:
                outcome = self._read_post(tenant, job)
                if outcome == "fetched":
                    fetched += 1
                elif outcome == "kept":
                    kept += 1
                else:
                    skipped += 1
            for target in targets:
                outcome = self._read_account(tenant, target)
                if outcome == "fetched":
                    fetched += 1
                elif outcome == "kept":
                    kept += 1
                else:
                    skipped += 1
        finally:
            conn.close()
        return {"ran": True, "fetched": fetched, "kept": kept, "skipped": skipped}

    def _read_post(self, tenant: str, job: Mapping[str, Any]) -> str:
        names = _metric_names("post", str(job["channel"]))
        target = {
            "page_id": job.get("page_id"),
            "ig_user_id": job.get("ig_user_id"),
        }
        return self._fetch_and_store(
            tenant,
            client_id=str(job["client_id"]),
            target_id=str(job["target_id"]),
            job_id=str(job["id"]),
            scope="post",
            channel=str(job["channel"]),
            object_id=str(job["meta_object_id"]),
            token_blob=job.get("token_blob"),
            names=names,
            job=job,
            target=target,
        )

    def _read_account(self, tenant: str, target: Mapping[str, Any]) -> str:
        scope = "page" if target["channel"] == "fb_page" else "ig_account"
        object_id = target.get("page_id") if target["channel"] == "fb_page" else target.get("ig_user_id")
        if not object_id:
            return "skipped"
        return self._fetch_and_store(
            tenant,
            client_id=str(target["client_id"]),
            target_id=str(target["id"]),
            job_id=None,
            scope=scope,
            channel=str(target["channel"]),
            object_id=str(object_id),
            token_blob=target.get("token_blob"),
            names=_metric_names(scope, str(target["channel"])),
            job=None,
            target=target,
        )

    def _fetch_and_store(
        self,
        tenant: str,
        *,
        client_id: str,
        target_id: str,
        job_id: str | None,
        scope: str,
        channel: str,
        object_id: str,
        token_blob: Any,
        names: Mapping[str, str],
        job: Mapping[str, Any] | None = None,
        target: Mapping[str, Any] | None = None,
    ) -> str:
        token = self._publish.decrypt_blob(token_blob)
        if not token:
            return "skipped"
        graph = self._graph_for(job=job, target=target)
        if not graph.available:
            return "transport_missing" if self._transport is None else "skipped"
        metric_q = ",".join(names.values())
        try:
            payload = graph.request(
                "GET", f"/{object_id}/insights", token, query={"metric": metric_q} if metric_q else None,
            )
        except PublishGraphError as exc:
            if graph_object_missing(exc):
                self._mark_unreadable(tenant, client_id, target_id, job_id, scope, channel, object_id)
                return "skipped"
            if exc.http_status == 403 or exc.code == "token_invalid":
                return "skipped"
            if graph_rate_limited(exc) or exc.code == "transport_unknown":
                return "kept"
            return "kept"
        metrics = parse_insight_metrics(payload, names)
        day = _now(self._clock).date()
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, client_id)
                cur.execute(
                    """
                    SELECT metrics FROM content_insights
                     WHERE tenant_id = %s::uuid AND scope = %s AND meta_object_id = %s AND date = %s
                    """,
                    (tenant, scope, object_id, day),
                )
                existing_row = cur.fetchone()
                existing = existing_row[0] if existing_row else None
                if isinstance(existing, str):
                    existing = json.loads(existing)
                raw = metrics.get("_raw") if isinstance(metrics.get("_raw"), dict) else {}
                if not raw:
                    if isinstance(existing, dict):
                        kept = dict(existing)
                        kept["_empty_fetch_at"] = _now(self._clock).isoformat()
                        cur.execute(
                            """
                            UPDATE content_insights
                               SET metrics = %s::jsonb, fetched_at = %s, updated_at = %s
                             WHERE tenant_id = %s::uuid AND scope = %s AND meta_object_id = %s AND date = %s
                            """,
                            (json.dumps(kept), _now(self._clock), _now(self._clock), tenant, scope, object_id, day),
                        )
                    conn.commit()
                    return "kept"
                if isinstance(existing, dict):
                    for key, value in list(metrics.items()):
                        if key.startswith("_"):
                            continue
                        if value is None and existing.get(key) is not None:
                            metrics[key] = existing[key]
                cur.execute(
                    """
                    INSERT INTO content_insights (
                        id, tenant_id, client_id, target_id, job_id, scope, channel, meta_object_id,
                        date, metrics, metric_set_version, fetched_at, updated_at
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s, %s,
                        %s, %s::jsonb, %s, %s, %s
                    )
                    ON CONFLICT (tenant_id, scope, meta_object_id, date) DO UPDATE
                       SET metrics = EXCLUDED.metrics,
                           metric_set_version = EXCLUDED.metric_set_version,
                           fetched_at = EXCLUDED.fetched_at,
                           updated_at = EXCLUDED.updated_at,
                           job_id = COALESCE(EXCLUDED.job_id, content_insights.job_id),
                           target_id = EXCLUDED.target_id,
                           client_id = EXCLUDED.client_id
                    """,
                    (
                        str(uuid.uuid4()), tenant, client_id, target_id, job_id, scope, channel, object_id,
                        day, json.dumps(metrics), METRIC_SET_VERSION, _now(self._clock), _now(self._clock),
                    ),
                )
            conn.commit()
        finally:
            conn.close()
        return "fetched"

    def _mark_unreadable(
        self, tenant: str, client_id: str, target_id: str, job_id: str | None,
        scope: str, channel: str, object_id: str,
    ) -> None:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._publish._scope(cur, tenant, client_id)
                cur.execute(
                    """
                    UPDATE content_insights
                       SET metrics = COALESCE(metrics, '{}'::jsonb) || '{"_unreadable": true}'::jsonb,
                           updated_at = %s
                     WHERE tenant_id = %s::uuid AND scope = %s AND meta_object_id = %s
                    """,
                    (_now(self._clock), tenant, scope, object_id),
                )
                if cur.rowcount == 0:
                    cur.execute(
                        """
                        INSERT INTO content_insights (
                            id, tenant_id, client_id, target_id, job_id, scope, channel, meta_object_id,
                            date, metrics, metric_set_version, fetched_at
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s, %s,
                            %s, '{"_unreadable": true}'::jsonb, %s, %s
                        )
                        ON CONFLICT (tenant_id, scope, meta_object_id, date) DO NOTHING
                        """,
                        (
                            str(uuid.uuid4()), tenant, client_id, target_id, job_id, scope, channel,
                            object_id, _now(self._clock).date(), METRIC_SET_VERSION, _now(self._clock),
                        ),
                    )
            conn.commit()
        finally:
            conn.close()

    def _published_jobs(self, cur: Any, tenant: str) -> list[dict[str, Any]]:
        cur.execute(
            """
            SELECT j.id::text, j.client_id::text, j.target_id::text, j.channel, j.meta_object_id,
                   t.page_id, t.ig_user_id,
                   CASE WHEN j.channel = 'fb_page' THEN t.page_token_encrypted ELSE c.token_encrypted END AS token_blob
              FROM publish_jobs j
              JOIN publish_targets t ON t.tenant_id = j.tenant_id AND t.id = j.target_id
              JOIN meta_connections c ON c.tenant_id = t.tenant_id AND c.id = t.connection_id
             WHERE j.tenant_id = %s::uuid AND j.state = 'PUBLISHED' AND j.meta_object_id IS NOT NULL
               AND t.status = 'connected'
               AND NOT EXISTS (
                    SELECT 1 FROM content_post_requests r
                     WHERE r.tenant_id = j.tenant_id AND r.job_id = j.id
                       AND r.action = 'post_delete' AND r.status = 'DONE'
               )
            """,
            (tenant,),
        )
        return [dict(zip([d[0] for d in cur.description], row)) for row in cur.fetchall()]

    def _connected_targets(self, cur: Any, tenant: str) -> list[dict[str, Any]]:
        cur.execute(
            """
            SELECT t.id::text, t.client_id::text, t.channel, t.page_id, t.ig_user_id,
                   CASE WHEN t.channel = 'fb_page' THEN t.page_token_encrypted ELSE c.token_encrypted END AS token_blob
              FROM publish_targets t
              JOIN meta_connections c ON c.tenant_id = t.tenant_id AND c.id = t.connection_id
             WHERE t.tenant_id = %s::uuid AND t.status = 'connected'
            """,
            (tenant,),
        )
        return [dict(zip([d[0] for d in cur.description], row)) for row in cur.fetchall()]

    def _k0_blocks_reads(self, cur: Any) -> tuple[bool, str]:
        if k0_env_engaged(self._environ):
            return True, "kill_switch_active:K0"
        try:
            cur.execute(K0_ACTIVE_SQL)
            row = cur.fetchone()
        except Exception:
            return True, "kill_state_unknown"
        if row and bool(row[0]):
            return True, "kill_switch_active:K0"
        return False, ""

    def _require_view(self, cur: Any, tenant: str, actor: str) -> set[str]:
        self._publish._scope(cur, tenant, None)
        caps = self._publish._caps(cur, tenant, actor)
        if VIEW_CAP not in caps and PROPOSE_CAP not in caps:
            raise PublishError("forbidden", 403)
        return caps

    def _require_propose(self, cur: Any, tenant: str, actor: str) -> set[str]:
        self._publish._scope(cur, tenant, None)
        caps = self._publish._caps(cur, tenant, actor)
        if PROPOSE_CAP not in caps:
            raise PublishError("forbidden", 403)
        return caps

    def _client(self, cur: Any, tenant: str, client_id: str, client_scope: Any) -> str:
        if not client_id:
            raise PublishError("client_id_required", 400)
        if not self._publish._scope_allows(client_scope, client_id):
            raise PublishError("not_found", 404)
        cur.execute(
            "SELECT 1 FROM clients WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, client_id),
        )
        if cur.fetchone() is None:
            raise PublishError("not_found", 404)
        return client_id

    def _insight_row(self, cur: Any, row: Any) -> dict[str, Any]:
        data = dict(zip([d[0] for d in cur.description], row))
        metrics = data.get("metrics")
        if isinstance(metrics, str):
            metrics = json.loads(metrics)
        data["metrics"] = metrics or {}
        data["fetched_at"] = _iso(data.get("fetched_at"))
        return data

    def policy(self, cur: Any, tenant: str, client_id: str) -> dict[str, Any]:
        return load_content_policy(cur, tenant, client_id)
