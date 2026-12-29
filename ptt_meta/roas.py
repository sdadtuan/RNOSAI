"""Meta ROAS engine (B10) — CRM conversion_value / spend."""
from __future__ import annotations

import os
from datetime import date, datetime, timedelta, timezone
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_meta.tenant_scope import bind_tenant


def _truthy(name: str, default: str = "0") -> bool:
    return os.environ.get(name, default).strip().lower() in {"1", "true", "yes", "on"}


def meta_roas_enabled() -> bool:
    return _truthy("PTT_META_ROAS_ENABLED", "0")


def compute_roas(conversion_value: float, spend: float) -> float | None:
    if spend <= 0 or conversion_value <= 0:
        return None
    return round((conversion_value / spend) * 10000) / 10000


def compute_roas_summary(
    *,
    total_spend: float,
    total_conversion_value: float,
) -> dict[str, Any]:
    roas = compute_roas(total_conversion_value, total_spend)
    return {
        "total_spend": round(total_spend, 2),
        "total_conversion_value": round(total_conversion_value, 2),
        "avg_roas": roas,
        "roas_stub": roas is None and total_spend > 0,
    }


def apply_crm_value_split_display(payload: dict[str, Any], *, platform_conversion_value: float = 0.0) -> dict[str, Any]:
    """When W4.1 is on, label CRM ROAS and never substitute Meta-reported value."""
    from ptt_meta.agent_flags import crm_value_split_enabled

    if not crm_value_split_enabled():
        return payload
    summary = dict(payload.get("summary") or {})
    crm_value = float(summary.get("total_conversion_value") or 0)
    spend = float(summary.get("total_spend") or 0)
    missing = crm_value <= 0 or (
        platform_conversion_value > 0 and abs(crm_value - platform_conversion_value) < 0.0001
    )
    summary["roas_label"] = "ROAS thật (CRM)"
    summary["crm_revenue_available"] = not missing
    summary["crm_revenue_message"] = None if not missing else "chưa có dữ liệu doanh thu CRM"
    if missing:
        summary["avg_roas"] = None
        summary["roas_stub"] = False
    platform_roas = compute_roas(platform_conversion_value, spend)
    payload = dict(payload)
    payload["summary"] = summary
    payload["platform"] = {
        "total_conversion_value": round(platform_conversion_value, 2),
        "avg_roas": platform_roas,
        "roas_label": "ROAS nền tảng (Meta báo)",
    }
    series = []
    for point in payload.get("series") or []:
        item = dict(point)
        item["roas_label"] = "ROAS thật (CRM)"
        crm_point = float(item.get("conversion_value") or 0)
        platform_point = float(item.get("conversion_value_platform") or 0)
        if crm_point <= 0 or (platform_point > 0 and abs(crm_point - platform_point) < 0.0001):
            item["roas"] = None
            item["crm_revenue_message"] = "chưa có dữ liệu doanh thu CRM"
        series.append(item)
    payload["series"] = series
    return payload


def fetch_roas_series(
    *,
    client_id: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    default_days: int = 7,
) -> dict[str, Any]:
    """Aggregate ROAS by day from daily_performance."""
    if not meta_roas_enabled():
        return {"ok": True, "disabled": True, "series": [], "summary": compute_roas_summary(total_spend=0, total_conversion_value=0)}

    if date_to is None:
        date_to = datetime.now(timezone.utc).date() - timedelta(days=1)
    if date_from is None:
        date_from = date_to - timedelta(days=max(1, default_days) - 1)

    client_filter = ""
    params: list[Any] = [date_from, date_to]
    if client_id:
        client_filter = "AND dp.client_id = %s::uuid"
        params.append(client_id)

    from ptt_meta.agent_flags import crm_value_split_enabled

    split_on = crm_value_split_enabled()
    platform_select = ", SUM(dp.conversion_value_platform) AS conversion_value_platform" if split_on else ""

    with pg_connection() as conn:
        with conn.cursor() as cur:
            sql = f"""
                SELECT dp.performance_date::date,
                       SUM(dp.spend) AS spend,
                       SUM(dp.conversion_value) AS conversion_value
                       {platform_select}
                FROM daily_performance dp
                WHERE dp.channel = 'meta'
                  AND dp.performance_date BETWEEN %s::date AND %s::date
                  {client_filter}
                GROUP BY dp.performance_date
                ORDER BY dp.performance_date ASC
                """
            sql, bound = bind_tenant(sql, params, ["dp.tenant_id"])
            cur.execute(sql, bound)
            rows = cur.fetchall()

            sql = f"""
                SELECT COALESCE(SUM(dp.spend) FILTER (WHERE dp.hub_campaign_map_id IS NULL), 0),
                       COALESCE(SUM(dp.spend), 0),
                       MAX(dp.performance_date)::date
                FROM daily_performance dp
                WHERE dp.channel = 'meta'
                  AND dp.performance_date BETWEEN %s::date AND %s::date
                  {client_filter}
                """
            sql, bound = bind_tenant(sql, params, ["dp.tenant_id"])
            cur.execute(sql, bound)
            unmapped_row = cur.fetchone()

    series: list[dict[str, Any]] = []
    total_spend = 0.0
    total_conv = 0.0
    total_platform = 0.0
    for row in rows:
        spend = float(row[1] or 0)
        conv = float(row[2] or 0)
        if split_on:
            total_platform += float(row[3] or 0)
        total_spend += spend
        total_conv += conv
        roas = compute_roas(conv, spend)
        point = {
            "performance_date": str(row[0]),
            "spend": round(spend, 2),
            "conversion_value": round(conv, 2),
            "roas": roas,
            "roas_stub": roas is None and spend > 0,
        }
        if split_on:
            point["conversion_value_platform"] = round(float(row[3] or 0), 2)
        series.append(point)

    unmapped = float(unmapped_row[0] or 0) if unmapped_row else 0.0
    all_spend = float(unmapped_row[1] or 0) if unmapped_row else total_spend
    unmapped_pct = round((unmapped / all_spend) * 1000) / 10 if all_spend > 0 else 0.0

    return apply_crm_value_split_display(
        {
            "ok": True,
            "date_from": date_from.isoformat(),
            "date_to": date_to.isoformat(),
            "series": series,
            "summary": compute_roas_summary(total_spend=total_spend, total_conversion_value=total_conv),
            "unmapped_spend_pct": unmapped_pct,
            "through_date": str(unmapped_row[2]) if unmapped_row and unmapped_row[2] else date_to.isoformat(),
        },
        platform_conversion_value=total_platform,
    )
