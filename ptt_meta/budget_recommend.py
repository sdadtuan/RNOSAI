"""Meta budget recommendations (B10) — read-only heuristics."""
from __future__ import annotations

import os
from datetime import date, datetime, timedelta, timezone
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_meta.roas import compute_roas
from ptt_meta.tenant_scope import bind_tenant


def _truthy(name: str, default: str = "0") -> bool:
    return os.environ.get(name, default).strip().lower() in {"1", "true", "yes", "on"}


def meta_budget_recommend_enabled() -> bool:
    return _truthy("PTT_META_ROAS_ENABLED", "0") or _truthy("PTT_META_ANOMALY_ENABLED", "0")


def _decrease_pct() -> float:
    raw = os.environ.get("PTT_META_BUDGET_RECOMMEND_DECREASE_PCT", "15").strip()
    try:
        return max(1.0, float(raw))
    except ValueError:
        return 15.0


def _increase_pct() -> float:
    raw = os.environ.get("PTT_META_BUDGET_RECOMMEND_INCREASE_PCT", "10").strip()
    try:
        return max(1.0, float(raw))
    except ValueError:
        return 10.0


def _cpl_over_target_ratio() -> float:
    raw = os.environ.get("PTT_META_BUDGET_RECOMMEND_CPL_OVER", "1.15").strip()
    try:
        return max(1.0, float(raw))
    except ValueError:
        return 1.15


def _cpl_under_target_ratio() -> float:
    raw = os.environ.get("PTT_META_BUDGET_RECOMMEND_CPL_UNDER", "0.85").strip()
    try:
        return max(0.1, float(raw))
    except ValueError:
        return 0.85


def recommend_budget_change(
    *,
    avg_daily_spend: float,
    cpl: float | None,
    target_cpl: float | None,
    leads: int,
    roas: float | None,
    decrease_pct: float,
    increase_pct: float,
    cpl_over_ratio: float,
    cpl_under_ratio: float,
) -> dict[str, Any] | None:
    """Pure recommendation logic for one campaign window."""
    if avg_daily_spend <= 0 or cpl is None or target_cpl is None or target_cpl <= 0:
        return None

    if cpl > target_cpl * cpl_over_ratio and leads >= 2:
        suggested = round(avg_daily_spend * (1.0 - decrease_pct / 100.0))
        return {
            "recommendation_type": "decrease_budget",
            "change_pct": -decrease_pct,
            "suggested_daily_budget_vnd": max(0, suggested),
            "rationale": f"CPL {cpl:,.0f} VND vượt target {target_cpl:,.0f} — giảm ngân sách {decrease_pct:.0f}%",
            "write_request": {
                "change_type": "daily_budget",
                "daily_budget_vnd": max(0, suggested),
            },
        }

    if cpl < target_cpl * cpl_under_ratio and leads >= 3 and (roas is None or roas >= 1.0):
        suggested = round(avg_daily_spend * (1.0 + increase_pct / 100.0))
        return {
            "recommendation_type": "increase_budget",
            "change_pct": increase_pct,
            "suggested_daily_budget_vnd": suggested,
            "rationale": f"CPL {cpl:,.0f} VND dưới target {target_cpl:,.0f} — tăng ngân sách {increase_pct:.0f}%",
            "write_request": {
                "change_type": "daily_budget",
                "daily_budget_vnd": suggested,
            },
        }

    return None


def fetch_budget_recommendations(
    *,
    client_id: str | None = None,
    window_days: int = 7,
    store: Any = None,
    tenant_id: str | None = None,
) -> dict[str, Any]:
    """`store` (a RecommendationStore) and `tenant_id` are optional: with both, the rows are published while the
    connection is still open, so the current daily budget comes from the tenant's latest structure snapshot."""
    if not meta_budget_recommend_enabled():
        return {"ok": True, "disabled": True, "recommendations": [], "count": 0}

    date_to = datetime.now(timezone.utc).date() - timedelta(days=1)
    date_from = date_to - timedelta(days=max(1, window_days) - 1)

    client_filter = ""
    params: list[Any] = [date_from, date_to]
    if client_id:
        client_filter = "AND dp.client_id = %s::uuid"
        params.append(client_id)

    decrease_pct = _decrease_pct()
    increase_pct = _increase_pct()
    cpl_over = _cpl_over_target_ratio()
    cpl_under = _cpl_under_target_ratio()

    split_on = False
    try:
        from ptt_meta.agent_flags import crm_value_split_enabled

        split_on = crm_value_split_enabled()
    except Exception:
        split_on = False
    platform_select = ", SUM(dp.conversion_value_platform) AS conversion_value_platform" if split_on else ""

    with pg_connection() as conn:
        with conn.cursor() as cur:
            sql = f"""
                SELECT dp.client_id::text,
                       c.code,
                       c.name,
                       dp.external_campaign_id,
                       MAX(hcm.external_campaign_name) AS campaign_name,
                       SUM(dp.spend) AS spend,
                       SUM(dp.leads_crm) AS leads_crm,
                       SUM(dp.conversion_value) AS conversion_value,
                       MAX(hcm.target_cpl_vnd) AS target_cpl_vnd,
                       COUNT(DISTINCT dp.performance_date) AS day_count
                       {platform_select}
                FROM daily_performance dp
                JOIN clients c ON c.id = dp.client_id
                LEFT JOIN hub_campaign_map hcm ON hcm.id = dp.hub_campaign_map_id
                WHERE dp.channel = 'meta'
                  AND dp.performance_date BETWEEN %s::date AND %s::date
                  {client_filter}
                GROUP BY dp.client_id, c.code, c.name, dp.external_campaign_id
                HAVING SUM(dp.spend) > 0
                """
            sql, bound = bind_tenant(sql, params, ["dp.tenant_id", "c.tenant_id"])
            cur.execute(sql, bound)
            rows = cur.fetchall()
            mature = _mature_kpi_map(cur, client_id, date_from, date_to, split_on=split_on) if _kpi_recommend_on() else None
            mature_cpql = _mature_cpql_map(cur, client_id, date_from, date_to) if _kpi_recommend_on() else None
        recommendations = _recommendations(
            rows, decrease_pct, increase_pct, cpl_over, cpl_under, mature_roas=mature, mature_cpql=mature_cpql
        )
        payload = {
            "ok": True,
            "date_from": date_from.isoformat(),
            "date_to": date_to.isoformat(),
            "recommendations": recommendations,
            "count": len(recommendations),
            "read_only": True,
        }
        from ptt_meta.recommendations import publish_budget_source

        if store is None:
            publish_budget_source(payload)
        else:
            from ptt_meta.tenant_scope import current_tenant_id

            publish_budget_source(payload, store, tenant_id=tenant_id or current_tenant_id() or "", conn=conn)
    return payload


def publish_budget_recommendations_from_fetch(
    store: Any,
    tenant_id: str,
    *,
    client_id: str | None = None,
    window_days: int = 7,
) -> dict[str, Any]:
    """Internal save path (review D9 Q-A2): the read-only GET never saves; a server job of this tenant calls this to
    fetch and publish in one connection, so action.old is the daily budget of the tenant's latest structure snapshot
    (None without one). Not wired to any route or worker; the D13 job is expected to call it per tenant."""
    from ptt_meta.tenant_scope import tenant_context

    tenant = str(tenant_id or "").strip()
    if store is None or not tenant:
        raise ValueError("store_and_tenant_required")
    with tenant_context(tenant):
        return fetch_budget_recommendations(client_id=client_id, window_days=window_days, store=store, tenant_id=tenant)


def _mature_cutoff(cur: Any, client_id: str | None, days: int) -> date:
    """Today in the lead timezone, minus N calendar days. Age itself stays N * 24h."""
    from ptt_meta.crm_kpi_common import (
        gd4_lead_date_enabled,
        lead_calendar_date,
        load_lead_timezone,
        utcnow,
    )
    from ptt_meta.tenant_scope import current_tenant_id

    if not gd4_lead_date_enabled():
        return utcnow().date() - timedelta(days=days)
    tenant = current_tenant_id()
    tz_name = load_lead_timezone(cur, tenant, client_id, None)
    today = lead_calendar_date(utcnow(), tz_name)
    if today is None:
        today = utcnow().date()
    return today - timedelta(days=days)


def _kpi_recommend_on() -> bool:
    try:
        from ptt_meta.agent_flags import crm_kpi_recommend_enabled

        return crm_kpi_recommend_enabled()
    except Exception:
        return False


def _mature_kpi_map(
    cur: Any,
    client_id: str | None,
    date_from: date,
    date_to: date,
    *,
    split_on: bool = False,
) -> dict[str, dict[str, Any]]:
    """ROAS from days whose leads are already 30 days old, inside the recommend window."""
    cutoff = _mature_cutoff(cur, client_id, 30)
    mature_to = min(date_to, cutoff)
    params: list[Any] = [date_from, mature_to]
    extra = ""
    if client_id:
        extra = "AND dp.client_id = %s::uuid"
        params.append(client_id)
    conv_expr = (
        """COALESCE(SUM(CASE
                      WHEN COALESCE(dp.conversion_value_platform, 0) > 0
                       AND ABS(COALESCE(dp.conversion_value, 0) - dp.conversion_value_platform) < 0.0001
                      THEN 0
                      ELSE dp.conversion_value
                    END), 0)"""
        if split_on
        else "COALESCE(SUM(dp.conversion_value), 0)"
    )
    sql = f"""
        SELECT dp.external_campaign_id,
               COALESCE(SUM(dp.spend), 0),
               {conv_expr}
          FROM daily_performance dp
          JOIN clients c ON c.id = dp.client_id
         WHERE dp.channel = 'meta'
           AND COALESCE(dp.insight_level, 'campaign') IN ('campaign', '')
           AND dp.performance_date BETWEEN %s::date AND %s::date
           {extra}
         GROUP BY dp.external_campaign_id
        """
    sql, bound = bind_tenant(sql, params, ["dp.tenant_id", "c.tenant_id"])
    cur.execute(sql, bound)
    out: dict[str, dict[str, Any]] = {}
    for campaign_id, spend, conv in cur.fetchall():
        spend_f = float(spend or 0)
        conv_f = float(conv or 0)
        out[str(campaign_id or "")] = {
            "spend": spend_f,
            "conversion_value": conv_f,
            "roas": None if spend_f <= 0 or conv_f <= 0 else round(conv_f / spend_f, 4),
            "has_mature": spend_f > 0,
        }
    return out


def _mature_cpql_map(
    cur: Any,
    client_id: str | None,
    date_from: date,
    date_to: date,
) -> dict[str, dict[str, Any]]:
    """Official CPQL from leads already 7 days old, inside the recommend window."""
    cutoff = _mature_cutoff(cur, client_id, 7)
    mature_to = min(date_to, cutoff)
    params: list[Any] = [date_from, mature_to]
    extra = ""
    if client_id:
        extra = "AND dp.client_id = %s::uuid"
        params.append(client_id)
    sql = f"""
        SELECT dp.external_campaign_id,
               COALESCE(SUM(dp.spend), 0),
               COALESCE(SUM(dp.leads_qualified), 0)
          FROM daily_performance dp
          JOIN clients c ON c.id = dp.client_id
         WHERE dp.channel = 'meta'
           AND COALESCE(dp.insight_level, 'campaign') IN ('campaign', '')
           AND dp.performance_date BETWEEN %s::date AND %s::date
           {extra}
         GROUP BY dp.external_campaign_id
        """
    sql, bound = bind_tenant(sql, params, ["dp.tenant_id", "c.tenant_id"])
    cur.execute(sql, bound)
    out: dict[str, dict[str, Any]] = {}
    for campaign_id, spend, qualified in cur.fetchall():
        spend_f = float(spend or 0)
        qualified_n = int(qualified or 0)
        out[str(campaign_id or "")] = {
            "spend": spend_f,
            "leads_qualified": qualified_n,
            "cpql": None if qualified_n <= 0 else round(spend_f / qualified_n, 2),
            "target_cpql": None,
        }
    try:
        target_sql = """
            SELECT client_id::text, external_id, target_cpl
              FROM meta_kpi_targets
             WHERE UPPER(COALESCE(metric, '')) = 'CPQL'
               AND target_cpl IS NOT NULL
            """
        target_sql, target_bound = bind_tenant(target_sql, [], ["tenant_id"])
        cur.execute(target_sql, target_bound)
        targets = cur.fetchall()
    except Exception:
        targets = []
    client_targets: dict[str, float] = {}
    object_targets: dict[str, float] = {}
    for _client, external_id, target in targets:
        if external_id:
            object_targets[str(external_id)] = float(target)
        elif _client:
            client_targets[str(_client)] = float(target)
    if client_id and client_id in client_targets:
        for item in out.values():
            item["target_cpql"] = client_targets[client_id]
    for campaign_id, item in out.items():
        if campaign_id in object_targets:
            item["target_cpql"] = object_targets[campaign_id]
    return out


def _recommendations(
    rows: list[Any],
    decrease_pct: float,
    increase_pct: float,
    cpl_over: float,
    cpl_under: float,
    mature_roas: dict[str, dict[str, Any]] | None = None,
    mature_cpql: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    recommendations: list[dict[str, Any]] = []
    kpi_on = _kpi_recommend_on()
    for row in rows:
        spend = float(row[5] or 0)
        leads = int(row[6] or 0)
        conv = float(row[7] or 0)
        target = row[8]
        day_count = int(row[9] or 1)
        if target is None or leads <= 0:
            continue
        cpl = spend / leads
        if kpi_on:
            camp_id = str(row[3] or "")
            official = (mature_cpql or {}).get(camp_id) or {}
            if official.get("cpql") is not None and official.get("target_cpql") is not None:
                cpl = float(official["cpql"])
                target = official["target_cpql"]
        target_f = float(target)
        avg_daily = spend / max(day_count, 1)
        from ptt_meta.agent_flags import crm_value_split_enabled

        # W4.1: conversion_value is CRM revenue. Missing CRM revenue must not use Meta-reported value.
        split_on = crm_value_split_enabled()
        platform = float(row[10] or 0) if split_on and len(row) > 10 else 0.0
        missing_crm = conv <= 0 or (platform > 0 and abs(conv - platform) < 0.0001)
        roas = None if split_on and missing_crm else compute_roas(conv, spend)
        crm_kpi_status = None
        if kpi_on:
            camp_id = str(row[3] or "")
            mature = (mature_roas or {}).get(camp_id) or {}
            if mature.get("has_mature") and mature.get("roas") is not None:
                roas = mature.get("roas")
                crm_kpi_status = "mature"
            else:
                roas = None
                crm_kpi_status = "provisional" if conv > 0 else "unavailable"
        rec = recommend_budget_change(
            avg_daily_spend=avg_daily,
            cpl=cpl,
            target_cpl=target_f,
            leads=leads,
            roas=roas,
            decrease_pct=decrease_pct,
            increase_pct=increase_pct,
            cpl_over_ratio=cpl_over,
            cpl_under_ratio=cpl_under,
        )
        if not rec:
            continue
        camp_id = str(row[3] or "")
        write_req = dict(rec["write_request"])
        write_req["external_campaign_id"] = camp_id
        recommendations.append(
            {
                "client_id": str(row[0]),
                "client_code": row[1],
                "client_name": row[2],
                "external_campaign_id": camp_id or None,
                "external_campaign_name": row[4],
                "recommendation_type": rec["recommendation_type"],
                "current_daily_spend_vnd": round(avg_daily, 2),
                "suggested_daily_budget_vnd": rec["suggested_daily_budget_vnd"],
                "change_pct": rec["change_pct"],
                "rationale": rec["rationale"],
                "write_request": write_req,
                **({"crm_kpi_status": crm_kpi_status} if kpi_on else {}),
            }
        )
    return recommendations
