"""W4.4 lead quality snapshots, leads_qualified, and CPQL. Does not call Meta or AI."""
from __future__ import annotations

import logging
from datetime import date, datetime
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_meta.agent_flags import crm_cpql_enabled, k0_blocks_writes
from ptt_meta.crm_kpi_common import (
    AGE_RULE,
    DEFAULT_MATURITY_DAYS,
    DEFAULT_MIN_SCORE,
    LEAD_DATE_RULE,
    SCORE_SOURCE,
    is_mature,
    lead_age_days_floor,
    lead_calendar_date,
    lead_created_at,
    LeadTimezoneUnavailable,
    load_lead_timezone,
    prepare_lead_date_filter,
    require_lead_timezone,
    reset_lead_timezone_cache,
    parse_meta,
    score_from_meta,
    utcnow,
)
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

logger = logging.getLogger(__name__)


def load_quality_definition(cur: Any, tenant_id: str, client_id: str | None) -> dict[str, Any]:
    if client_id:
        cur.execute(
            """
            SELECT min_lead_score, score_source, maturity_days
              FROM meta_quality_definitions
             WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            """,
            (tenant_id, client_id),
        )
        row = cur.fetchone()
        if row:
            return {"min_lead_score": int(row[0]), "score_source": str(row[1]), "maturity_days": int(row[2])}
    cur.execute(
        """
        SELECT min_lead_score, score_source, maturity_days
          FROM meta_quality_definitions
         WHERE tenant_id = %s::uuid AND client_id IS NULL
        """,
        (tenant_id,),
    )
    row = cur.fetchone()
    if row:
        return {"min_lead_score": int(row[0]), "score_source": str(row[1]), "maturity_days": int(row[2])}
    return {
        "min_lead_score": DEFAULT_MIN_SCORE,
        "score_source": SCORE_SOURCE,
        "maturity_days": DEFAULT_MATURITY_DAYS,
    }


def run_lead_quality(*, tenant_id: str, client_id: str | None = None, now: datetime | None = None) -> dict[str, Any]:
    if k0_blocks_writes():
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_cpql_enabled():
        return {"ok": True, "skipped": True, "reason": "crm_cpql_disabled"}
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}
    moment = utcnow(now)
    reset_lead_timezone_cache()
    counts = {
        "examined": 0,
        "captured": 0,
        "already_captured": 0,
        "too_young": 0,
        "score_missing": 0,
        "qualified": 0,
        "unsupported_score_source": 0,
        "leads_qualified_rows": 0,
    }
    with tenant_context(tenant):
        with pg_connection() as conn:
            apply_connection_scope(conn)
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                try:
                    require_lead_timezone(cur)
                except LeadTimezoneUnavailable as exc:
                    return {"ok": False, "error": str(exc)}
                params: list[Any] = [tenant]
                client_filter = ""
                if client_id:
                    client_filter = "AND l.agency_client_id = %s::uuid"
                    params.append(client_id)
                cur.execute(
                    f"""
                    SELECT l.sqlite_lead_id, l.agency_client_id::text, l.received_at, l.created_at,
                           l.meta_json, l.is_duplicate, c.tenant_id::text
                      FROM crm_leads l
                      JOIN clients c ON c.id = l.agency_client_id
                     WHERE c.tenant_id = %s::uuid
                       AND COALESCE(l.is_duplicate, FALSE) = FALSE
                       {client_filter}
                    """,
                    params,
                )
                cols = [d[0] for d in cur.description]
                leads = [dict(zip(cols, row)) for row in cur.fetchall()]
                for lead in leads:
                    counts["examined"] += 1
                    lead_client = str(lead.get("agency_client_id") or "").strip()
                    definition = load_quality_definition(cur, tenant, lead_client)
                    if definition["score_source"] != SCORE_SOURCE:
                        counts["unsupported_score_source"] += 1
                        continue
                    created = lead_created_at(lead)
                    if not is_mature(created, int(definition["maturity_days"]), moment):
                        counts["too_young"] += 1
                        continue
                    cur.execute(
                        """
                        SELECT 1 FROM meta_lead_quality_snapshots
                         WHERE tenant_id = %s::uuid AND lead_id = %s
                        """,
                        (tenant, lead["sqlite_lead_id"]),
                    )
                    if cur.fetchone():
                        counts["already_captured"] += 1
                        continue
                    meta = parse_meta(lead.get("meta_json"))
                    score = score_from_meta(meta)
                    missing = score is None
                    qualified = (not missing) and score >= float(definition["min_lead_score"])
                    cur.execute(
                        """
                        INSERT INTO meta_lead_quality_snapshots (
                            tenant_id, client_id, lead_id, lead_created_at, lead_score, score_missing,
                            min_lead_score_used, maturity_days_used, is_qualified
                        ) VALUES (
                            %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s
                        )
                        ON CONFLICT (tenant_id, lead_id) DO NOTHING
                        """,
                        (
                            tenant,
                            lead_client,
                            lead["sqlite_lead_id"],
                            created,
                            score,
                            missing,
                            definition["min_lead_score"],
                            definition["maturity_days"],
                            qualified,
                        ),
                    )
                    counts["captured"] += 1
                    if missing:
                        counts["score_missing"] += 1
                    if qualified:
                        counts["qualified"] += 1
                counts["leads_qualified_rows"] = _refresh_leads_qualified(cur, tenant, client_id)
            conn.commit()
    logger.info(
        "lead_quality tenant=%s captured=%s missing=%s qualified=%s",
        tenant,
        counts["captured"],
        counts["score_missing"],
        counts["qualified"],
    )
    return {
        "ok": True,
        "tenant_id": tenant,
        "lead_date_rule": LEAD_DATE_RULE,
        "age_rule": AGE_RULE,
        **counts,
    }


def _refresh_leads_qualified(cur: Any, tenant_id: str, client_id: str | None) -> int:
    params: list[Any] = [tenant_id]
    client_filter = ""
    if client_id:
        client_filter = "AND s.client_id = %s::uuid"
        params.append(client_id)
    cur.execute(
        f"""
        UPDATE daily_performance dp
           SET leads_qualified = 0
          FROM clients c
         WHERE c.id = dp.client_id
           AND c.tenant_id = %s::uuid
           AND dp.channel = 'meta'
           {("AND dp.client_id = %s::uuid" if client_id else "")}
        """,
        params,
    )
    cur.execute(
        f"""
        SELECT s.client_id::text, s.lead_created_at, a.campaign_id, a.adset_id, a.ad_id, a.match_level
          FROM meta_lead_quality_snapshots s
          JOIN meta_lead_attribution a
            ON a.tenant_id = s.tenant_id AND a.lead_id = s.lead_id
         WHERE s.tenant_id = %s::uuid
           AND s.is_qualified = TRUE
           AND a.match_method <> 'unmatched'
           {client_filter}
        """,
        params,
    )
    tallies: dict[tuple[str, str, str, str, str], int] = {}
    for client, created, campaign_id, adset_id, ad_id, match_level in cur.fetchall():
        tz_name = load_lead_timezone(cur, tenant_id, str(client or ""), str(campaign_id or "") or None)
        day = lead_calendar_date(created if isinstance(created, datetime) else None, tz_name)
        if day is None:
            continue
        day_s = day.isoformat()
        camp = str(campaign_id or "").strip()
        adset = str(adset_id or "").strip()
        ad = str(ad_id or "").strip()
        level = str(match_level or "")
        if camp:
            key = (str(client), day_s, "campaign", camp, "")
            tallies[key] = tallies.get(key, 0) + 1
        if level in {"adset", "ad"} and adset:
            key = (str(client), day_s, "adset", camp, adset)
            tallies[key] = tallies.get(key, 0) + 1
        if level == "ad" and ad:
            key = (str(client), day_s, "ad", camp, ad)
            tallies[key] = tallies.get(key, 0) + 1
    updated = 0
    for (client, day_s, level, camp, extra), n in tallies.items():
        if level == "campaign":
            cur.execute(
                """
                UPDATE daily_performance
                   SET leads_qualified = %s
                 WHERE client_id = %s::uuid AND channel = 'meta' AND performance_date = %s::date
                   AND external_campaign_id = %s
                   AND COALESCE(insight_level, 'campaign') IN ('campaign', '')
                   AND COALESCE(external_ad_id, '') = ''
                """,
                (n, client, day_s, camp),
            )
        elif level == "adset":
            cur.execute(
                """
                UPDATE daily_performance
                   SET leads_qualified = %s
                 WHERE client_id = %s::uuid AND channel = 'meta' AND performance_date = %s::date
                   AND insight_level = 'adset' AND external_adset_id = %s
                """,
                (n, client, day_s, extra),
            )
        else:
            cur.execute(
                """
                UPDATE daily_performance
                   SET leads_qualified = %s
                 WHERE client_id = %s::uuid AND channel = 'meta' AND performance_date = %s::date
                   AND insight_level = 'ad' AND external_ad_id = %s
                """,
                (n, client, day_s, extra),
            )
        updated += cur.rowcount or 0
    return updated


def cpql_report(
    *,
    tenant_id: str,
    client_id: str | None = None,
    date_from: date | str | None = None,
    date_to: date | str | None = None,
    level: str = "campaign",
    now: datetime | None = None,
) -> dict[str, Any]:
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}
    grain = level if level in {"ad", "adset", "campaign"} else "campaign"
    moment = utcnow(now)
    with tenant_context(tenant):
        with pg_connection() as conn:
            apply_connection_scope(conn)
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                clauses = ["c.tenant_id = %s::uuid", "COALESCE(l.is_duplicate, FALSE) = FALSE"]
                params: list[Any] = [tenant]
                if client_id:
                    clauses.append("l.agency_client_id = %s::uuid")
                    params.append(client_id)
                with_sql = ""
                join_sql = ""
                try:
                    if date_from or date_to:
                        with_sql, join_sql, date_sql, cte_params = prepare_lead_date_filter(cur, tenant, "l")
                        params = cte_params + params
                    else:
                        date_sql = None
                except LeadTimezoneUnavailable as exc:
                    return {"ok": False, "error": str(exc)}
                if date_from:
                    clauses.append(f"{date_sql} >= %s::date")
                    params.append(str(date_from))
                if date_to:
                    clauses.append(f"{date_sql} <= %s::date")
                    params.append(str(date_to))
                cur.execute(
                    f"""
                    {with_sql}
                    SELECT l.sqlite_lead_id, l.agency_client_id::text, l.received_at, l.created_at, l.meta_json,
                           a.campaign_id, a.adset_id, a.ad_id, a.match_level, a.match_method,
                           s.lead_score, s.is_qualified, s.score_missing, s.min_lead_score_used
                      FROM crm_leads l
                      JOIN clients c ON c.id = l.agency_client_id
                      LEFT JOIN meta_lead_attribution a
                        ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
                      LEFT JOIN meta_lead_quality_snapshots s
                        ON s.lead_id = l.sqlite_lead_id AND s.tenant_id = c.tenant_id
                      {join_sql}
                     WHERE {' AND '.join(clauses)}
                    """,
                    params,
                )
                cols = [d[0] for d in cur.description]
                rows = [dict(zip(cols, row)) for row in cur.fetchall()]
                spend_clauses = ["dp.channel = 'meta'", "c.tenant_id = %s::uuid"]
                spend_params: list[Any] = [tenant]
                if client_id:
                    spend_clauses.append("dp.client_id = %s::uuid")
                    spend_params.append(client_id)
                if date_from:
                    spend_clauses.append("dp.performance_date >= %s::date")
                    spend_params.append(str(date_from))
                if date_to:
                    spend_clauses.append("dp.performance_date <= %s::date")
                    spend_params.append(str(date_to))
                if grain == "campaign":
                    spend_clauses.append("COALESCE(dp.insight_level, 'campaign') IN ('campaign', '')")
                    object_expr = "dp.external_campaign_id"
                elif grain == "adset":
                    spend_clauses.append("dp.insight_level = 'adset'")
                    object_expr = "dp.external_adset_id"
                else:
                    spend_clauses.append("dp.insight_level = 'ad'")
                    object_expr = "dp.external_ad_id"
                cur.execute(
                    f"""
                    SELECT {object_expr} AS object_id, COALESCE(SUM(dp.spend), 0) AS spend
                      FROM daily_performance dp
                      JOIN clients c ON c.id = dp.client_id
                     WHERE {' AND '.join(spend_clauses)}
                     GROUP BY 1
                    """,
                    spend_params,
                )
                spend_map = {str(object_id or ""): float(spend or 0) for object_id, spend in cur.fetchall()}
                definitions: dict[str, dict[str, Any]] = {}

                def definition_for(lead_client: str) -> dict[str, Any]:
                    key = lead_client or ""
                    if key not in definitions:
                        definitions[key] = load_quality_definition(cur, tenant, lead_client or None)
                    return definitions[key]

                objects: dict[str, dict[str, Any]] = {}
                for row in rows:
                    if row.get("match_method") in (None, "unmatched"):
                        continue
                    if grain == "ad":
                        object_id = str(row.get("ad_id") or "")
                        if row.get("match_level") != "ad" or not object_id:
                            continue
                    elif grain == "adset":
                        object_id = str(row.get("adset_id") or "")
                        if row.get("match_level") not in {"ad", "adset"} or not object_id:
                            continue
                    else:
                        object_id = str(row.get("campaign_id") or "")
                        if not object_id:
                            continue
                    bucket = objects.setdefault(
                        object_id,
                        {
                            "object_id": object_id,
                            "spend": spend_map.get(object_id, 0.0),
                            "leads_matched": 0,
                            "leads_qualified": 0,
                            "leads_qualified_provisional": 0,
                            "score_missing": 0,
                        },
                    )
                    bucket["leads_matched"] += 1
                    created = lead_created_at(row)
                    lead_client = str(row.get("agency_client_id") or "")
                    definition = definition_for(lead_client)
                    definition_min = int(row.get("min_lead_score_used") or definition["min_lead_score"])
                    maturity_days = int(definition["maturity_days"])
                    if row.get("is_qualified") is True:
                        bucket["leads_qualified"] += 1
                    elif row.get("score_missing"):
                        bucket["score_missing"] += 1
                    if not is_mature(created, maturity_days, moment):
                        current = score_from_meta(parse_meta(row.get("meta_json")))
                        if current is not None and current >= definition_min:
                            bucket["leads_qualified_provisional"] += 1

    items = []
    for object_id, bucket in sorted(objects.items()):
        official = int(bucket["leads_qualified"])
        spend = float(bucket["spend"])
        cpql = None if official <= 0 else round(spend / official, 2)
        provisional_n = int(bucket["leads_qualified_provisional"])
        provisional_den = official + provisional_n
        # Provisional CPQL uses the same spend over official + still-young qualified leads.
        provisional = None if provisional_n <= 0 or provisional_den <= 0 else round(spend / provisional_den, 2)
        items.append(
            {
                **bucket,
                "cpql": cpql,
                "cpql_label": None if official > 0 else "chưa có lead đạt",
                "cpql_provisional": provisional,
                "cpql_provisional_label": "chưa chín" if provisional_n > 0 or official == 0 else None,
                "cpql_provisional_formula": "spend / (leads_qualified + leads_qualified_provisional)",
            }
        )
    return {
        "ok": True,
        "tenant_id": tenant,
        "client_id": client_id,
        "level": grain,
        "lead_date_rule": LEAD_DATE_RULE,
        "age_rule": AGE_RULE,
        "cpql_provisional_formula": "spend / (leads_qualified + leads_qualified_provisional)",
        "objects": items,
    }
