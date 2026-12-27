"""Content Agent E10: rank published posts against the same client's median. No LLM."""
from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from statistics import median
from typing import Any, Mapping

from ptt_meta.content_insights import ContentInsights, VIEW_CAP, insights_enabled, require_insights
from ptt_meta.content_publish import PublishError

OBJECTIVE_METRIC = {
    "awareness": "reach",
    "engagement": "engagement",
    "lead": "clicks",
    "sales": "clicks",
}


def _now(clock: Any) -> datetime:
    if clock is None:
        return datetime.now(timezone.utc)
    value = clock() if callable(clock) else clock
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def percentile_of(value: float, sample: list[float]) -> float:
    if not sample:
        return 0.0
    below = sum(1 for item in sample if item < value)
    equal = sum(1 for item in sample if item == value)
    return round(100.0 * (below + 0.5 * equal) / len(sample), 2)


class ContentRanking:
    def __init__(self, insights: ContentInsights) -> None:
        self._insights = insights

    def rank_client(
        self, tenant: str, actor: str, client_id: str, *, channel: str | None = None,
        client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._insights._environ)
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._require_view(cur, tenant, actor)
                client_id = self._insights._client(cur, tenant, client_id, client_scope)
                self._insights._publish._scope(cur, tenant, client_id)
                policy = self._insights.policy(cur, tenant, client_id)
                rows = self._load_posts(cur, tenant, client_id, channel, policy)
            conn.commit()
        finally:
            conn.close()
        return self._rank_rows(rows, policy, client_id, channel)

    def rank_for_worker(self, tenant: str, client_id: str, channel: str | None = None) -> dict[str, Any]:
        if not insights_enabled(self._insights._environ):
            return {"posts": [], "reason": "content_insights_disabled"}
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._publish._scope(cur, tenant, client_id)
                policy = self._insights.policy(cur, tenant, client_id)
                rows = self._load_posts(cur, tenant, client_id, channel, policy)
            conn.commit()
        finally:
            conn.close()
        return self._rank_rows(rows, policy, client_id, channel)

    def _load_posts(
        self, cur: Any, tenant: str, client_id: str, channel: str | None, policy: Mapping[str, Any],
    ) -> list[dict[str, Any]]:
        lookback = policy.get("content.insights_lookback_days")
        days = int(lookback) if lookback not in (None, "") else 28
        since = (_now(self._insights._clock) - timedelta(days=days)).date()
        sql = """
            SELECT j.id::text AS job_id, j.client_id::text, j.target_id::text, j.channel,
                   j.meta_object_id, j.content_item_id::text, i.pillar_id::text, p.objective,
                   ins.metrics, ins.date::text
              FROM publish_jobs j
              JOIN content_items i ON i.tenant_id = j.tenant_id AND i.id = j.content_item_id
              LEFT JOIN content_pillars p ON p.tenant_id = i.tenant_id AND p.id = i.pillar_id
              LEFT JOIN LATERAL (
                    SELECT metrics, date
                      FROM content_insights s
                     WHERE s.tenant_id = j.tenant_id AND s.scope = 'post'
                       AND s.meta_object_id = j.meta_object_id
                     ORDER BY s.date DESC
                     LIMIT 1
              ) ins ON true
             WHERE j.tenant_id = %s::uuid AND j.client_id = %s::uuid
               AND j.state = 'PUBLISHED' AND j.meta_object_id IS NOT NULL
               AND (j.published_at IS NULL OR j.published_at::date >= %s)
        """
        args: list[Any] = [tenant, client_id, since]
        if channel:
            sql += " AND j.channel = %s"
            args.append(channel)
        cur.execute(sql, args)
        rows = []
        for raw in cur.fetchall():
            item = dict(zip([d[0] for d in cur.description], raw))
            metrics = item.get("metrics") or {}
            if isinstance(metrics, str):
                import json
                metrics = json.loads(metrics)
            item["metrics"] = metrics
            rows.append(item)
        return rows

    def _rank_rows(
        self, rows: list[dict[str, Any]], policy: Mapping[str, Any], client_id: str, channel: str | None,
    ) -> dict[str, Any]:
        min_posts = policy.get("content.insights_min_posts_for_ranking")
        top = policy.get("content.top_post_percentile")
        by_channel: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            by_channel.setdefault(str(row["channel"]), []).append(row)
        ranked: list[dict[str, Any]] = []
        reasons: list[str] = []
        if min_posts is None:
            reasons.append("insufficient_data")
        if top is None:
            reasons.append("top_post_percentile_unset")
        for ch, group in by_channel.items():
            samples: dict[str, list[float]] = {"reach": [], "engagement": [], "clicks": []}
            usable = []
            counted: dict[str, int] = {"reach": 0, "engagement": 0, "clicks": 0}
            for row in group:
                metrics = row.get("metrics") or {}
                if metrics.get("_unreadable"):
                    continue
                usable.append(row)
                for key in samples:
                    value = metrics.get(key)
                    if isinstance(value, bool) or not isinstance(value, (int, float)):
                        continue
                    if not math.isfinite(float(value)):
                        continue
                    samples[key].append(float(value))
                    counted[key] += 1
            valid_count = 0
            for row in usable:
                metric = OBJECTIVE_METRIC.get(str(row.get("objective") or ""))
                value = (row.get("metrics") or {}).get(metric) if metric else None
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    continue
                if math.isfinite(float(value)):
                    valid_count += 1
            enough = min_posts is not None and valid_count >= int(min_posts)
            if min_posts is not None and not enough and "insufficient_data" not in reasons:
                reasons.append("insufficient_data")
            for row in usable:
                objective = row.get("objective")
                metric = OBJECTIVE_METRIC.get(str(objective) if objective else "")
                metrics = row.get("metrics") or {}
                value = metrics.get(metric) if metric else None
                item = {
                    "job_id": row["job_id"],
                    "client_id": client_id,
                    "target_id": row["target_id"],
                    "channel": ch,
                    "meta_object_id": row["meta_object_id"],
                    "pillar_id": row.get("pillar_id"),
                    "objective": objective,
                    "rank_metric": metric,
                    "rank_value": value if isinstance(value, (int, float)) else None,
                    "client_median": None,
                    "percentile": None,
                    "sample_size": valid_count,
                    "eligible_for_boost": False,
                    "reason": None,
                }
                if not row.get("pillar_id") or not metric:
                    item["reason"] = "pillar_missing"
                    ranked.append(item)
                    continue
                if not isinstance(value, (int, float)):
                    item["reason"] = "metric_missing"
                    ranked.append(item)
                    continue
                sample = samples.get(metric) or []
                if sample:
                    item["client_median"] = float(median(sample))
                    item["percentile"] = percentile_of(float(value), sample)
                if min_posts is None or not enough:
                    item["reason"] = "insufficient_data"
                elif top is None:
                    item["reason"] = "top_post_percentile_unset"
                elif item["percentile"] is not None and item["percentile"] >= float(top):
                    item["eligible_for_boost"] = True
                else:
                    item["reason"] = "below_top_percentile"
                ranked.append(item)
        return {
            "client_id": client_id,
            "channel": channel,
            "posts": ranked,
            "reasons": reasons,
            "top_post_percentile": top,
            "insights_min_posts_for_ranking": min_posts,
        }
