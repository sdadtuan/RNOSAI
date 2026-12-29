"""W4.5 CRM revenue → lead → ad, then daily_performance.conversion_value for channel=meta."""
from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_meta.agent_flags import crm_revenue_sync_enabled, crm_value_split_enabled, k0_blocks_writes
from ptt_meta.crm_kpi_common import (
    AGE_RULE,
    LEAD_DATE_RULE,
    REVENUE_WINDOW_DAYS,
    WON_STATUSES,
    clean_money,
    is_mature,
    lead_age_days_floor,
    lead_calendar_date,
    lead_created_at,
    LeadTimezoneUnavailable,
    load_lead_timezone,
    parse_meta,
    require_lead_timezone,
    reset_lead_timezone_cache,
    utcnow,
)
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

logger = logging.getLogger(__name__)


def compute_lead_revenue(
    *,
    contracts: list[dict[str, Any]],
    case: dict[str, Any] | None,
    lead_status: str | None,
    meta: dict[str, Any],
    case_owner_lead_id: int | None,
    lead_id: int,
) -> dict[str, Any]:
    """One source only. Contracts win; then chot case; then lead meta on won statuses."""
    if contracts:
        active = [row for row in contracts if str(row.get("status") or "") == "active"]
        if not active:
            return {
                "source_type": "none",
                "source_id": None,
                "amount_vnd": 0.0,
                "status": "no_revenue",
                "reason": "no_active_contract",
                "non_one_off": 0,
            }
        total = 0.0
        missing = False
        non_one_off = 0
        source_id = None
        for row in active:
            amount = float(row.get("amount_vnd") or 0)
            if amount <= 0:
                missing = True
            else:
                total += amount
            if str(row.get("billing_type") or "one_off") != "one_off":
                non_one_off += 1
            if source_id is None:
                source_id = row.get("id")
        if missing and total <= 0:
            return {
                "source_type": "contract",
                "source_id": source_id,
                "amount_vnd": 0.0,
                "status": "missing_value",
                "reason": "missing_value",
                "non_one_off": non_one_off,
            }
        return {
            "source_type": "contract",
            "source_id": source_id,
            "amount_vnd": total,
            "status": "counted" if total > 0 else "missing_value",
            "reason": None if total > 0 else "missing_value",
            "non_one_off": non_one_off,
        }

    if case and str(case.get("pipeline_stage") or "") == "chot":
        deal = float(case.get("deal_value_vnd") or 0)
        if deal > 0:
            if case_owner_lead_id is not None and int(case_owner_lead_id) != int(lead_id):
                return {
                    "source_type": "none",
                    "source_id": case.get("id"),
                    "amount_vnd": 0.0,
                    "status": "no_revenue",
                    "reason": "case_counted_for_other_lead",
                    "non_one_off": 0,
                }
            return {
                "source_type": "case",
                "source_id": case.get("id"),
                "amount_vnd": deal,
                "status": "counted",
                "reason": None,
                "non_one_off": 0,
            }

    status = str(lead_status or "").strip().lower()
    if status in WON_STATUSES:
        for key in ("deal_value_vnd", "deal_value", "value_vnd"):
            amount = clean_money(meta.get(key))
            if amount is not None and amount > 0:
                return {
                    "source_type": "lead_meta",
                    "source_id": None,
                    "amount_vnd": amount,
                    "status": "counted",
                    "reason": None,
                    "non_one_off": 0,
                }
        return {
            "source_type": "lead_meta",
            "source_id": None,
            "amount_vnd": 0.0,
            "status": "missing_value",
            "reason": "missing_value",
            "non_one_off": 0,
        }
    return {
        "source_type": "none",
        "source_id": None,
        "amount_vnd": 0.0,
        "status": "no_revenue",
        "reason": "no_revenue",
        "non_one_off": 0,
    }


def run_revenue_sync(*, tenant_id: str, client_id: str | None = None, now: datetime | None = None) -> dict[str, Any]:
    if k0_blocks_writes():
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_revenue_sync_enabled():
        return {"ok": True, "skipped": True, "reason": "crm_revenue_sync_disabled"}
    if not crm_value_split_enabled():
        return {"ok": True, "skipped": True, "reason": "value_split_disabled"}
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}
    moment = utcnow(now)
    now_day = lead_calendar_date(moment)
    if now_day is None:
        return {"ok": False, "error": "now_required"}
    reset_lead_timezone_cache()
    window_start_date = now_day - timedelta(days=REVENUE_WINDOW_DAYS)
    counts = {
        "leads_examined": 0,
        "revenue_computed": 0.0,
        "revenue_written": 0.0,
        "source_contract": 0,
        "source_case": 0,
        "source_lead_meta": 0,
        "source_none": 0,
        "unmatched_ad": 0,
        "missing_value": 0,
        "contract_without_lead": 0,
        "no_tenant": 0,
        "frozen": 0,
        "missing_performance_row": 0,
        "non_vnd_currency": 0,
        "non_one_off_contracts": 0,
        "client_tenant_mismatch": 0,
        "case_counted_for_other_lead": 0,
        "rows_updated": 0,
        "revenue_written_by_level": {"campaign": 0.0, "adset": 0.0, "ad": 0.0},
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
                cur.execute(
                    """
                    SELECT COUNT(*) FROM crm_contracts ct
                     WHERE ct.lead_id IS NULL
                       AND ct.status = 'active'
                       AND (
                         EXISTS (
                           SELECT 1 FROM clients c
                            WHERE c.tenant_id = %s::uuid
                              AND c.id::text = NULLIF(BTRIM(ct.agency_client_id), '')
                         )
                         OR EXISTS (
                           SELECT 1
                             FROM crm_leads l
                             JOIN clients c ON c.id = l.agency_client_id
                            WHERE c.tenant_id = %s::uuid
                              AND ct.case_id IS NOT NULL
                              AND l.converted_case_id = ct.case_id
                         )
                       )
                    """,
                    (tenant, tenant),
                )
                counts["contract_without_lead"] = int(cur.fetchone()[0] or 0)
                cur.execute(
                    """
                    SELECT COUNT(*) FROM crm_leads l
                     WHERE (
                       l.agency_client_id IS NULL
                       AND EXISTS (
                         SELECT 1
                           FROM crm_contracts ct
                           JOIN clients c ON c.id::text = NULLIF(BTRIM(ct.agency_client_id), '')
                          WHERE ct.lead_id = l.sqlite_lead_id
                            AND c.tenant_id = %s::uuid
                       )
                     )
                     OR EXISTS (
                       SELECT 1 FROM clients c
                        WHERE c.id = l.agency_client_id
                          AND c.tenant_id IS NULL
                          AND EXISTS (
                            SELECT 1 FROM crm_contracts ct
                             WHERE ct.lead_id = l.sqlite_lead_id
                               AND NULLIF(BTRIM(ct.agency_client_id), '') = c.id::text
                          )
                     )
                    """,
                    (tenant,),
                )
                counts["no_tenant"] = int(cur.fetchone()[0] or 0)

                params: list[Any] = [tenant]
                client_filter = ""
                if client_id:
                    client_filter = "AND l.agency_client_id = %s::uuid"
                    params.append(client_id)
                cur.execute(
                    f"""
                    SELECT l.sqlite_lead_id, l.agency_client_id::text, l.status, l.meta_json,
                           l.received_at, l.created_at, l.converted_case_id, c.tenant_id::text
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
                case_owners = _case_owner_map(cur, tenant)
                before_values = _current_conversion_values(cur, tenant, client_id)

                for lead in leads:
                    created = lead_created_at(lead)
                    age_days = lead_age_days_floor(created, moment)
                    lead_client = str(lead.get("agency_client_id") or "")
                    if created is None:
                        continue
                    attr = _attribution_for_lead(cur, tenant, int(lead["sqlite_lead_id"]))
                    campaign_id = None if not attr else attr.get("campaign_id")
                    lead_tz = load_lead_timezone(cur, tenant, lead_client, None if not campaign_id else str(campaign_id))
                    lead_day = lead_calendar_date(created, lead_tz)
                    client_now = lead_calendar_date(moment, lead_tz)
                    client_window = None if client_now is None else client_now - timedelta(days=REVENUE_WINDOW_DAYS)
                    if client_window is not None:
                        window_start_date = client_window
                    if lead_day is None or client_window is None or lead_day < client_window:
                        _freeze_lead(
                            cur, tenant, lead_client, int(lead["sqlite_lead_id"]), created, age_days, lead_tz
                        )
                        counts["frozen"] += 1
                        continue
                    counts["leads_examined"] += 1
                    contracts = _contracts_for_lead(cur, int(lead["sqlite_lead_id"]))
                    case = _case_for_lead(cur, lead, contracts)
                    owner = None
                    if case and case.get("id") is not None:
                        owner = case_owners.get(int(case["id"]))
                    computed = compute_lead_revenue(
                        contracts=contracts,
                        case=case,
                        lead_status=str(lead.get("status") or ""),
                        meta=parse_meta(lead.get("meta_json")),
                        case_owner_lead_id=owner,
                        lead_id=int(lead["sqlite_lead_id"]),
                    )
                    counts["non_one_off_contracts"] += int(computed.get("non_one_off") or 0)
                    if computed.get("reason") == "case_counted_for_other_lead":
                        counts["case_counted_for_other_lead"] += 1
                    status = computed["status"]
                    reason = computed.get("reason")
                    write_client = lead_client
                    if attr:
                        attr_client = str(attr.get("client_id") or "")
                        if attr_client and attr_client != lead_client:
                            attr_tenant = _client_tenant(cur, attr_client)
                            if attr_tenant != tenant:
                                counts["client_tenant_mismatch"] += 1
                                continue
                    unmatched = (not attr) or str(attr.get("match_method") or "") == "unmatched"
                    if unmatched and float(computed.get("amount_vnd") or 0) > 0:
                        status = "unmatched_ad"
                        reason = "unmatched_ad"
                    if status == "counted":
                        counts["revenue_computed"] += float(computed["amount_vnd"])
                        counts[f"source_{computed['source_type']}"] = counts.get(f"source_{computed['source_type']}", 0) + 1
                    elif status == "unmatched_ad":
                        counts["unmatched_ad"] += 1
                    elif status == "missing_value":
                        counts["missing_value"] += 1
                    else:
                        counts["source_none"] += 1
                    _upsert_revenue_row(
                        cur,
                        tenant=tenant,
                        client_id=write_client,
                        lead_id=int(lead["sqlite_lead_id"]),
                        computed=computed,
                        status=status,
                        reason=reason,
                        created=created,
                        age_days=age_days,
                        attr=attr,
                        tz_name=lead_tz,
                    )
                written, written_by_level, missing_rows, non_vnd, rows_updated = _rewrite_conversion_value(
                    cur, tenant, client_id, moment
                )
                counts["revenue_written"] = written
                counts["revenue_written_by_level"] = written_by_level
                counts["missing_performance_row"] = missing_rows
                counts["non_vnd_currency"] = non_vnd
                counts["rows_updated"] = rows_updated
                after_values = _current_conversion_values(cur, tenant, client_id)
                _audit_change(tenant, before_values, after_values, rows_updated)
            conn.commit()
    logger.info(
        "revenue_sync tenant=%s examined=%s written_rows=%s unmatched=%s",
        tenant,
        counts["leads_examined"],
        counts["rows_updated"],
        counts["unmatched_ad"],
    )
    counts["revenue_computed"] = round(float(counts["revenue_computed"]), 2)
    counts["revenue_written"] = round(float(counts["revenue_written"]), 2)
    counts["revenue_written_by_level"] = {
        level: round(float(amount), 2) for level, amount in dict(counts.get("revenue_written_by_level") or {}).items()
    }
    return {
        "ok": True,
        "tenant_id": tenant,
        "lead_date_rule": LEAD_DATE_RULE,
        "age_rule": AGE_RULE,
        "window_start_date": window_start_date.isoformat(),
        **counts,
    }


def _contracts_for_lead(cur: Any, lead_id: int) -> list[dict[str, Any]]:
    cur.execute(
        """
        SELECT id, status, amount_vnd, billing_type, case_id
          FROM crm_contracts
         WHERE lead_id = %s
        """,
        (lead_id,),
    )
    return [
        {"id": row[0], "status": row[1], "amount_vnd": row[2], "billing_type": row[3], "case_id": row[4]}
        for row in cur.fetchall()
    ]


def _case_for_lead(cur: Any, lead: dict[str, Any], contracts: list[dict[str, Any]]) -> dict[str, Any] | None:
    case_id = lead.get("converted_case_id")
    if not case_id:
        for row in contracts:
            if row.get("case_id"):
                case_id = row["case_id"]
                break
    if not case_id:
        return None
    cur.execute(
        "SELECT id, pipeline_stage, deal_value_vnd, stage_entered_at FROM crm_cases WHERE id = %s",
        (case_id,),
    )
    row = cur.fetchone()
    if not row:
        return None
    return {"id": row[0], "pipeline_stage": row[1], "deal_value_vnd": row[2], "stage_entered_at": row[3]}


def _case_owner_map(cur: Any, tenant_id: str) -> dict[int, int]:
    cur.execute(
        """
        SELECT COALESCE(l.converted_case_id, ct.case_id) AS case_id,
               l.sqlite_lead_id,
               COALESCE(l.received_at, l.created_at) AS created_at,
               cs.stage_entered_at
          FROM crm_leads l
          JOIN clients c ON c.id = l.agency_client_id
          LEFT JOIN crm_contracts ct ON ct.lead_id = l.sqlite_lead_id
          JOIN crm_cases cs ON cs.id = COALESCE(l.converted_case_id, ct.case_id)
         WHERE c.tenant_id = %s::uuid
           AND COALESCE(l.is_duplicate, FALSE) = FALSE
        """,
        (tenant_id,),
    )
    best: dict[int, tuple[datetime, int]] = {}
    for case_id, lead_id, created, stage_entered in cur.fetchall():
        if case_id is None:
            continue
        created_at = created
        if stage_entered is not None and created_at is not None and created_at > stage_entered:
            continue
        key = int(case_id)
        stamp = created_at or datetime.min
        current = best.get(key)
        if current is None or stamp > current[0] or (stamp == current[0] and int(lead_id) > current[1]):
            best[key] = (stamp, int(lead_id))
    return {case_id: lead_id for case_id, (_stamp, lead_id) in best.items()}


def _attribution_for_lead(cur: Any, tenant_id: str, lead_id: int) -> dict[str, Any] | None:
    cur.execute(
        """
        SELECT client_id::text, campaign_id, adset_id, ad_id, match_level, match_method
          FROM meta_lead_attribution
         WHERE tenant_id = %s::uuid AND lead_id = %s
        """,
        (tenant_id, lead_id),
    )
    row = cur.fetchone()
    if not row:
        return None
    return {
        "client_id": row[0],
        "campaign_id": row[1],
        "adset_id": row[2],
        "ad_id": row[3],
        "match_level": row[4],
        "match_method": row[5],
    }


def _client_tenant(cur: Any, client_id: str) -> str | None:
    cur.execute("SELECT tenant_id::text FROM clients WHERE id = %s::uuid", (client_id,))
    row = cur.fetchone()
    return str(row[0]) if row and row[0] else None


def _upsert_revenue_row(
    cur: Any,
    *,
    tenant: str,
    client_id: str,
    lead_id: int,
    computed: dict[str, Any],
    status: str,
    reason: str | None,
    created: datetime,
    age_days: int | None,
    attr: dict[str, Any] | None,
    tz_name: str | None = None,
) -> None:
    source_type = computed["source_type"]
    source_id = computed.get("source_id")
    cur.execute(
        """
        DELETE FROM meta_revenue_attribution
         WHERE tenant_id = %s::uuid AND lead_id = %s
        """,
        (tenant, lead_id),
    )
    cur.execute(
        """
        INSERT INTO meta_revenue_attribution (
            tenant_id, client_id, lead_id, source_type, source_id, amount_vnd, revenue_date,
            lead_created_at, campaign_id, adset_id, ad_id, match_level, status, reason,
            lead_age_days_at_sync, updated_at
        ) VALUES (
            %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW()
        )
        """,
        (
            tenant,
            client_id,
            lead_id,
            source_type,
            source_id,
            computed.get("amount_vnd") or 0,
            lead_calendar_date(created, tz_name),
            created,
            None if not attr else attr.get("campaign_id"),
            None if not attr else attr.get("adset_id"),
            None if not attr else attr.get("ad_id"),
            None if not attr else attr.get("match_level"),
            status,
            reason,
            age_days,
        ),
    )


def _freeze_lead(
    cur: Any,
    tenant: str,
    client_id: str,
    lead_id: int,
    created: datetime,
    age_days: int | None,
    tz_name: str | None = None,
) -> None:
    cur.execute(
        """
        UPDATE meta_revenue_attribution
           SET status = 'frozen', reason = 'frozen', lead_age_days_at_sync = %s, updated_at = NOW()
         WHERE tenant_id = %s::uuid AND lead_id = %s
        """,
        (age_days, tenant, lead_id),
    )
    if cur.rowcount:
        return
    cur.execute(
        """
        INSERT INTO meta_revenue_attribution (
            tenant_id, client_id, lead_id, source_type, amount_vnd, revenue_date, lead_created_at,
            status, reason, lead_age_days_at_sync
        ) VALUES (%s::uuid, %s::uuid, %s, 'none', 0, %s, %s, 'frozen', 'frozen', %s)
        """,
        (tenant, client_id, lead_id, lead_calendar_date(created, tz_name), created, age_days),
    )


def _rewrite_conversion_value(
    cur: Any, tenant: str, client_id: str | None, moment: datetime
) -> tuple[float, dict[str, float], int, int, int]:
    frozen_params: list[Any] = [tenant]
    params: list[Any] = [tenant, moment]
    client_filter = ""
    if client_id:
        client_filter = "AND client_id = %s::uuid"
        frozen_params.append(client_id)
        params.append(client_id)
    cur.execute(
        f"""
        SELECT client_id::text, revenue_date
          FROM meta_revenue_attribution
         WHERE tenant_id = %s::uuid
           AND status = 'frozen'
           AND revenue_date IS NOT NULL
           {client_filter}
        """,
        frozen_params,
    )
    frozen_days = {(str(client), str(day)) for client, day in cur.fetchall()}
    cur.execute(
        f"""
        SELECT client_id::text, revenue_date, campaign_id, adset_id, ad_id, match_level, SUM(amount_vnd)
          FROM meta_revenue_attribution
         WHERE tenant_id = %s::uuid
           AND status IN ('counted', 'frozen')
           AND revenue_date >= (
             ((%s::timestamptz) AT TIME ZONE ptt_meta_lead_timezone(tenant_id, client_id, campaign_id, NULL))::date
             - 90
           )
           {client_filter}
         GROUP BY 1, 2, 3, 4, 5, 6
        """,
        params,
    )
    tallies: dict[tuple[str, str, str, str, str], float] = {}
    for client, revenue_date, campaign_id, adset_id, ad_id, match_level, amount in cur.fetchall():
        day = str(revenue_date)
        if (str(client), day) in frozen_days:
            continue
        camp = str(campaign_id or "").strip()
        adset = str(adset_id or "").strip()
        ad = str(ad_id or "").strip()
        level = str(match_level or "")
        value = float(amount or 0)
        if camp:
            key = (str(client), day, "campaign", camp, "")
            tallies[key] = tallies.get(key, 0.0) + value
        if level in {"adset", "ad"} and adset:
            key = (str(client), day, "adset", camp, adset)
            tallies[key] = tallies.get(key, 0.0) + value
        if level == "ad" and ad:
            key = (str(client), day, "ad", camp, ad)
            tallies[key] = tallies.get(key, 0.0) + value

    reset_params: list[Any] = [tenant, moment]
    reset_filter = ""
    if client_id:
        reset_filter = "AND client_id = %s::uuid"
        reset_params.append(client_id)
    cur.execute(
        f"""
        WITH dp_keys AS (
          SELECT DISTINCT dp.client_id,
                 NULLIF(BTRIM(dp.external_campaign_id), '') AS campaign_id,
                 NULLIF(BTRIM(dp.external_account_id), '') AS account_id,
                 c.tenant_id
            FROM daily_performance dp
            JOIN clients c ON c.id = dp.client_id
           WHERE c.tenant_id = %s::uuid
             AND dp.channel = 'meta'
             {reset_filter.replace("client_id", "dp.client_id")}
        ),
        dp_tz AS (
          SELECT client_id, campaign_id, account_id,
                 ptt_meta_lead_timezone(tenant_id, client_id, campaign_id, account_id) AS tz
            FROM dp_keys
        )
        UPDATE daily_performance dp
           SET conversion_value = 0
          FROM clients c, dp_tz
         WHERE c.id = dp.client_id
           AND c.tenant_id = %s::uuid
           AND dp.channel = 'meta'
           AND dp_tz.client_id = dp.client_id
           AND dp_tz.campaign_id IS NOT DISTINCT FROM NULLIF(BTRIM(dp.external_campaign_id), '')
           AND dp_tz.account_id IS NOT DISTINCT FROM NULLIF(BTRIM(dp.external_account_id), '')
           AND dp.performance_date >= (
             ((%s::timestamptz) AT TIME ZONE dp_tz.tz)::date
             - 90
           )
           AND UPPER(COALESCE(dp.currency, 'VND')) = 'VND'
           AND NOT EXISTS (
             SELECT 1 FROM meta_revenue_attribution r
              WHERE r.tenant_id = c.tenant_id
                AND r.client_id = dp.client_id
                AND r.revenue_date = dp.performance_date
                AND r.status = 'frozen'
           )
           {reset_filter.replace("client_id", "dp.client_id")}
        """,
        [tenant, *reset_params[2:], tenant, moment, *reset_params[2:]],
    )

    written_by_level = {"campaign": 0.0, "adset": 0.0, "ad": 0.0}
    missing = 0
    non_vnd = 0
    updated = 0
    for (client, day, level, camp, extra), amount in tallies.items():
        if level == "campaign":
            cur.execute(
                """
                SELECT id, currency FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND performance_date = %s::date
                   AND external_campaign_id = %s
                   AND COALESCE(insight_level, 'campaign') IN ('campaign', '')
                   AND COALESCE(external_ad_id, '') = ''
                """,
                (client, day, camp),
            )
        elif level == "adset":
            cur.execute(
                """
                SELECT id, currency FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND performance_date = %s::date
                   AND insight_level = 'adset' AND external_adset_id = %s
                """,
                (client, day, extra),
            )
        else:
            cur.execute(
                """
                SELECT id, currency FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND performance_date = %s::date
                   AND insight_level = 'ad' AND external_ad_id = %s
                """,
                (client, day, extra),
            )
        rows = cur.fetchall()
        if not rows:
            missing += 1
            continue
        for row_id, currency in rows:
            if str(currency or "VND").upper() != "VND":
                non_vnd += 1
                continue
            cur.execute(
                """
                UPDATE daily_performance
                   SET conversion_value = %s
                 WHERE id = %s AND channel = 'meta'
                   AND UPPER(COALESCE(currency, 'VND')) = 'VND'
                """,
                (amount, row_id),
            )
            if cur.rowcount:
                updated += cur.rowcount
                written_by_level[level] = written_by_level.get(level, 0.0) + amount
    written = written_by_level.get("campaign", 0.0)
    return written, written_by_level, missing, non_vnd, updated


def _current_conversion_values(cur: Any, tenant: str, client_id: str | None) -> dict[str, float]:
    params: list[Any] = [tenant]
    extra = ""
    if client_id:
        extra = "AND client_id = %s::uuid"
        params.append(client_id)
    cur.execute(
        f"""
        SELECT COALESCE(SUM(dp.conversion_value), 0)
          FROM daily_performance dp
          JOIN clients c ON c.id = dp.client_id
         WHERE c.tenant_id = %s::uuid AND dp.channel = 'meta' {extra.replace("client_id", "dp.client_id")}
        """,
        params,
    )
    return {"conversion_value_sum": float(cur.fetchone()[0] or 0)}


def _audit_change(tenant: str, before: dict[str, float], after: dict[str, float], rows: int) -> None:
    try:
        from ptt_meta.audit_log import append_audit_event, audit_log_enabled
        from ptt_meta.audit_stub import AuditEvent

        if not audit_log_enabled():
            logger.info("revenue_sync audit skipped tenant=%s rows=%s", tenant, rows)
            return
        append_audit_event(
            AuditEvent(
                action="crm_revenue_sync",
                actor="meta_revenue_attribution_sync",
                object_ref="daily_performance.conversion_value",
                tenant_id=tenant,
                before=before,
                after={**after, "rows_updated": rows},
            )
        )
    except Exception:
        logger.info("revenue_sync audit unavailable tenant=%s rows=%s", tenant, rows)


def revenue_reconciliation(
    *,
    tenant_id: str,
    client_id: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict[str, Any]:
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}
    with tenant_context(tenant):
        with pg_connection() as conn:
            apply_connection_scope(conn)
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                clauses = ["tenant_id = %s::uuid"]
                params: list[Any] = [tenant]
                if client_id:
                    clauses.append("client_id = %s::uuid")
                    params.append(client_id)
                if date_from:
                    clauses.append("revenue_date >= %s::date")
                    params.append(date_from)
                if date_to:
                    clauses.append("revenue_date <= %s::date")
                    params.append(date_to)
                cur.execute(
                    f"""
                    SELECT source_type, status, COUNT(*)::int, COALESCE(SUM(amount_vnd), 0)
                      FROM meta_revenue_attribution
                     WHERE {' AND '.join(clauses)}
                     GROUP BY 1, 2
                    """,
                    params,
                )
                rows = [
                    {"source_type": r[0], "status": r[1], "count": r[2], "amount_vnd": float(r[3] or 0)}
                    for r in cur.fetchall()
                ]
    return {"ok": True, "tenant_id": tenant, "client_id": client_id, "rows": rows, "lead_date_rule": LEAD_DATE_RULE}
