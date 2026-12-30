"""Match CRM leads to Meta ads and compute lead-match coverage (W4.3).

Does not call Meta. fbclid is stored on the lead and never used for matching.
"""
from __future__ import annotations

import json
import logging
from datetime import date, datetime
from typing import Any

from ptt_crm.utm_capture import extract_lead_utm, normalize_meta_id, normalize_utm_text
from ptt_jobs.db import pg_connection
from ptt_meta.agent_flags import crm_attribution_enabled, kill_k0_engaged
from ptt_meta.crm_kpi_common import (
    LEAD_DATE_RULE,
    LeadTimezoneUnavailable,
    prepare_lead_date_filter,
)
from ptt_meta.log_mask import mask_text
from ptt_meta.tenant_scope import apply_connection_scope, current_tenant_id, tenant_context

logger = logging.getLogger(__name__)

LEAD_ADS_CHANNELS = {"meta", "facebook"}


def _parse_meta(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    try:
        data = json.loads(raw or "{}")
    except (json.JSONDecodeError, TypeError):
        data = {}
    return data if isinstance(data, dict) else {}


def classify_lead_source(channel: str | None, source: str | None, extracted: dict[str, Any], meta: dict[str, Any]) -> str:
    leadgen = extracted.get("meta_leadgen_id") or normalize_meta_id(meta.get("facebook_leadgen_id"))
    ch = str(channel or "").strip().lower()
    src = str(source or "").strip().lower()
    if leadgen or ch in LEAD_ADS_CHANNELS or src in {"facebook", "meta", "lead_ads"}:
        return "lead_ads"
    if ch in {"website", "form", "web"} or src in {"website", "form", "web"}:
        return "website"
    return "other"


def match_lead(
    *,
    extracted: dict[str, Any],
    lead_source: str,
    ads: dict[str, dict[str, str]],
    adsets: dict[str, dict[str, str]],
    campaigns: dict[str, str],
    campaign_names: dict[str, list[str]],
) -> dict[str, Any]:
    """Return match fields. Does not use fbclid."""
    leadgen = extracted.get("meta_leadgen_id")
    ad_id = extracted.get("meta_ad_id")
    adset_id = extracted.get("meta_adset_id")
    campaign_id = extracted.get("meta_campaign_id")
    utm_campaign = extracted.get("utm_campaign")

    if lead_source == "lead_ads" and leadgen:
        if not ad_id:
            return _unmatched("lead_ads_missing_ad_id")
        found = ads.get(ad_id)
        if not found:
            return _unmatched("ad_not_in_client")
        return {
            "campaign_id": found.get("campaign_id") or campaign_id,
            "adset_id": found.get("adset_id") or adset_id,
            "ad_id": ad_id,
            "match_method": "lead_ads_id",
            "match_level": "ad",
            "confidence": 1.0,
            "unmatched_reason": None,
        }

    if ad_id and ad_id in ads:
        found = ads[ad_id]
        return {
            "campaign_id": found.get("campaign_id") or campaign_id,
            "adset_id": found.get("adset_id") or adset_id,
            "ad_id": ad_id,
            "match_method": "utm_id",
            "match_level": "ad",
            "confidence": 0.9,
            "unmatched_reason": None,
        }
    if adset_id and adset_id in adsets:
        found = adsets[adset_id]
        return {
            "campaign_id": found.get("campaign_id") or campaign_id,
            "adset_id": adset_id,
            "ad_id": None,
            "match_method": "utm_id",
            "match_level": "adset",
            "confidence": 0.8,
            "unmatched_reason": None,
        }
    if campaign_id and campaign_id in campaigns:
        return {
            "campaign_id": campaign_id,
            "adset_id": None,
            "ad_id": None,
            "match_method": "utm_id",
            "match_level": "campaign",
            "confidence": 0.7,
            "unmatched_reason": None,
        }

    if utm_campaign:
        key = utm_campaign.strip().lower()
        hits = campaign_names.get(key) or []
        unique = list(dict.fromkeys(hits))
        if len(unique) == 1:
            return {
                "campaign_id": unique[0],
                "adset_id": None,
                "ad_id": None,
                "match_method": "utm_name",
                "match_level": "campaign",
                "confidence": 0.5,
                "unmatched_reason": None,
            }
        if len(unique) > 1:
            return _unmatched("ambiguous_name")
        return _unmatched("no_match")

    if ad_id or adset_id or campaign_id:
        return _unmatched("no_match")
    return _unmatched("no_signal")


def _unmatched(reason: str) -> dict[str, Any]:
    return {
        "campaign_id": None,
        "adset_id": None,
        "ad_id": None,
        "match_method": "unmatched",
        "match_level": None,
        "confidence": None,
        "unmatched_reason": reason,
    }


def _same_result(existing: dict[str, Any], nxt: dict[str, Any]) -> bool:
    keys = ("campaign_id", "adset_id", "ad_id", "match_method", "match_level", "unmatched_reason")
    for key in keys:
        left = existing.get(key)
        right = nxt.get(key)
        if (left or None) != (right or None):
            return False
    left_c = existing.get("confidence")
    right_c = nxt.get("confidence")
    if left_c is None and right_c is None:
        return True
    try:
        return abs(float(left_c) - float(right_c)) < 0.0005
    except (TypeError, ValueError):
        return False


def _load_client_ads(cur: Any, client_id: str) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, str]], dict[str, str], dict[str, list[str]]]:
    ads: dict[str, dict[str, str]] = {}
    adsets: dict[str, dict[str, str]] = {}
    campaigns: dict[str, str] = {}
    names: dict[str, list[str]] = {}
    cur.execute(
        """
        SELECT external_ad_id, external_adset_id, external_campaign_id, external_campaign_name
          FROM daily_performance
         WHERE client_id = %s::uuid
           AND channel = 'meta'
        """,
        (client_id,),
    )
    for ad_id, adset_id, campaign_id, campaign_name in cur.fetchall():
        camp = str(campaign_id or "").strip()
        adset = str(adset_id or "").strip()
        ad = str(ad_id or "").strip()
        if camp:
            campaigns[camp] = camp
            label = str(campaign_name or "").strip().lower()
            if label:
                names.setdefault(label, []).append(camp)
        if adset:
            adsets[adset] = {"campaign_id": camp, "adset_id": adset}
        if ad:
            ads[ad] = {"campaign_id": camp, "adset_id": adset, "ad_id": ad}
    cur.execute(
        """
        SELECT external_campaign_id, external_campaign_name
          FROM hub_campaign_map
         WHERE client_id = %s::uuid
        """,
        (client_id,),
    )
    for campaign_id, campaign_name in cur.fetchall():
        camp = str(campaign_id or "").strip()
        if camp:
            campaigns[camp] = camp
            label = str(campaign_name or "").strip().lower()
            if label:
                names.setdefault(label, []).append(camp)
    return ads, adsets, campaigns, names


def backfill_lead_columns(cur: Any, lead: dict[str, Any]) -> dict[str, Any]:
    meta = _parse_meta(lead.get("meta_json"))
    extracted = extract_lead_utm({"meta": meta, **{k: lead.get(k) for k in lead}})
    updates: dict[str, Any] = {}
    mapping = {
        "utm_source": extracted.get("utm_source") or normalize_utm_text(meta.get("utm_source"), lower=True),
        "utm_medium": extracted.get("utm_medium"),
        "utm_campaign": extracted.get("utm_campaign") or normalize_utm_text(meta.get("utm_campaign")),
        "utm_content": extracted.get("utm_content"),
        "utm_term": extracted.get("utm_term"),
        "fbclid": extracted.get("fbclid"),
        "meta_campaign_id": extracted.get("meta_campaign_id") or normalize_meta_id(meta.get("campaign_id")),
        "meta_adset_id": extracted.get("meta_adset_id") or normalize_meta_id(meta.get("adset_id") or meta.get("adgroup_id")),
        "meta_ad_id": extracted.get("meta_ad_id") or normalize_meta_id(meta.get("ad_id")),
        "meta_leadgen_id": extracted.get("meta_leadgen_id") or normalize_meta_id(meta.get("facebook_leadgen_id")),
    }
    for column, value in mapping.items():
        if lead.get(column) in (None, "") and value:
            updates[column] = value
            lead[column] = value
    if updates:
        assignments = ", ".join(f"{col} = COALESCE({col}, %s)" for col in updates)
        cur.execute(
            f"UPDATE crm_leads SET {assignments}, utm_captured_at = COALESCE(utm_captured_at, NOW()) WHERE sqlite_lead_id = %s",
            [*updates.values(), lead["sqlite_lead_id"]],
        )
    return lead


def run_lead_attribution(*, tenant_id: str, client_id: str | None = None) -> dict[str, Any]:
    if kill_k0_engaged():
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_attribution_enabled():
        return {"ok": True, "skipped": True, "reason": "crm_attribution_disabled"}
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}

    counts = {
        "matched": 0,
        "unmatched": 0,
        "unchanged": 0,
        "skipped_duplicate": 0,
        "no_tenant": 0,
        "backfilled": 0,
    }
    with tenant_context(tenant):
        with pg_connection() as conn:
            apply_connection_scope(conn)
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                params: list[Any] = [tenant]
                client_filter = ""
                if client_id:
                    client_filter = "AND l.agency_client_id = %s::uuid"
                    params.append(client_id)
                cur.execute(
                    f"""
                    SELECT l.sqlite_lead_id, l.agency_client_id::text, l.channel, l.source,
                           l.is_duplicate, l.created_at, l.received_at, l.meta_json,
                           l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.utm_term,
                           l.fbclid, l.meta_campaign_id, l.meta_adset_id, l.meta_ad_id, l.meta_leadgen_id,
                           c.tenant_id::text
                      FROM crm_leads l
                      JOIN clients c ON c.id = l.agency_client_id
                     WHERE c.tenant_id = %s::uuid
                       {client_filter}
                    """,
                    params,
                )
                cols = [d[0] for d in cur.description]
                rows = [dict(zip(cols, row)) for row in cur.fetchall()]
                ads_cache: dict[str, tuple] = {}
                for lead in rows:
                    if lead.get("is_duplicate"):
                        counts["skipped_duplicate"] += 1
                        continue
                    lead_client = str(lead.get("agency_client_id") or "").strip()
                    lead_tenant = str(lead.get("tenant_id") or "").strip()
                    if not lead_client or not lead_tenant:
                        counts["no_tenant"] += 1
                        continue
                    if lead_tenant != tenant:
                        counts["no_tenant"] += 1
                        continue
                    before = dict(lead)
                    lead = backfill_lead_columns(cur, lead)
                    if lead != before:
                        counts["backfilled"] += 1
                    meta = _parse_meta(lead.get("meta_json"))
                    extracted = extract_lead_utm({**lead, "meta": meta})
                    for key in (
                        "utm_source",
                        "utm_medium",
                        "utm_campaign",
                        "utm_content",
                        "utm_term",
                        "fbclid",
                        "meta_campaign_id",
                        "meta_adset_id",
                        "meta_ad_id",
                        "meta_leadgen_id",
                    ):
                        if lead.get(key):
                            extracted[key] = lead.get(key) if key != "utm_source" else extracted.get(key) or lead.get(key)
                    lead_source = classify_lead_source(lead.get("channel"), lead.get("source"), extracted, meta)
                    if lead_client not in ads_cache:
                        ads_cache[lead_client] = _load_client_ads(cur, lead_client)
                    ads, adsets, campaigns, names = ads_cache[lead_client]
                    result = match_lead(
                        extracted=extracted,
                        lead_source=lead_source,
                        ads=ads,
                        adsets=adsets,
                        campaigns=campaigns,
                        campaign_names=names,
                    )
                    cur.execute(
                        """
                        SELECT campaign_id, adset_id, ad_id, match_method, match_level, confidence, unmatched_reason
                          FROM meta_lead_attribution
                         WHERE tenant_id = %s::uuid AND lead_id = %s
                        """,
                        (tenant, lead["sqlite_lead_id"]),
                    )
                    existing_row = cur.fetchone()
                    if existing_row:
                        existing = {
                            "campaign_id": existing_row[0],
                            "adset_id": existing_row[1],
                            "ad_id": existing_row[2],
                            "match_method": existing_row[3],
                            "match_level": existing_row[4],
                            "confidence": existing_row[5],
                            "unmatched_reason": existing_row[6],
                        }
                        if existing.get("match_method") == "manual":
                            counts["unchanged"] += 1
                            continue
                        if _same_result(existing, result):
                            counts["unchanged"] += 1
                            continue
                    created = lead.get("received_at") or lead.get("created_at")
                    cur.execute(
                        """
                        INSERT INTO meta_lead_attribution (
                            tenant_id, client_id, lead_id, lead_source, lead_created_at,
                            campaign_id, adset_id, ad_id, match_method, match_level,
                            confidence, unmatched_reason, matched_at, created_at, updated_at
                        ) VALUES (
                            %s::uuid, %s::uuid, %s, %s, %s,
                            %s, %s, %s, %s, %s,
                            %s, %s, CASE WHEN %s = 'unmatched' THEN NULL ELSE NOW() END, NOW(), NOW()
                        )
                        ON CONFLICT (tenant_id, lead_id) DO UPDATE SET
                            client_id = EXCLUDED.client_id,
                            lead_source = EXCLUDED.lead_source,
                            lead_created_at = EXCLUDED.lead_created_at,
                            campaign_id = EXCLUDED.campaign_id,
                            adset_id = EXCLUDED.adset_id,
                            ad_id = EXCLUDED.ad_id,
                            match_method = EXCLUDED.match_method,
                            match_level = EXCLUDED.match_level,
                            confidence = EXCLUDED.confidence,
                            unmatched_reason = EXCLUDED.unmatched_reason,
                            matched_at = EXCLUDED.matched_at,
                            updated_at = NOW()
                        WHERE meta_lead_attribution.match_method IS DISTINCT FROM 'manual'
                        """,
                        (
                            tenant,
                            lead_client,
                            lead["sqlite_lead_id"],
                            lead_source,
                            created,
                            result["campaign_id"],
                            result["adset_id"],
                            result["ad_id"],
                            result["match_method"],
                            result["match_level"],
                            result["confidence"],
                            result["unmatched_reason"],
                            result["match_method"],
                        ),
                    )
                    if result["match_method"] == "unmatched":
                        counts["unmatched"] += 1
                    else:
                        counts["matched"] += 1
            conn.commit()
    logger.info(
        "meta_lead_attribution tenant=%s matched=%s unmatched=%s no_tenant=%s",
        mask_text(tenant),
        counts["matched"],
        counts["unmatched"],
        counts["no_tenant"],
    )
    return {"ok": True, "tenant_id": tenant, **counts}


def coverage_report(
    *,
    tenant_id: str,
    client_id: str | None = None,
    date_from: date | str | None = None,
    date_to: date | str | None = None,
) -> dict[str, Any]:
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}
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
                    SELECT COALESCE(a.lead_source,
                                    CASE
                                      WHEN COALESCE(l.meta_leadgen_id, l.meta_json->>'facebook_leadgen_id', '') <> ''
                                        OR lower(COALESCE(l.channel, '')) IN ('meta', 'facebook')
                                      THEN 'lead_ads'
                                      WHEN lower(COALESCE(l.channel, '')) IN ('website', 'form', 'web')
                                      THEN 'website'
                                      ELSE 'other'
                                    END) AS lead_source,
                           a.match_level,
                           a.match_method,
                           a.unmatched_reason,
                           COUNT(*) AS n
                      FROM crm_leads l
                      JOIN clients c ON c.id = l.agency_client_id
                      LEFT JOIN meta_lead_attribution a
                        ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
                      {join_sql}
                     WHERE {' AND '.join(clauses)}
                     GROUP BY 1, 2, 3, 4
                    """,
                    params,
                )
                rows = cur.fetchall()
    return {
        "ok": True,
        "tenant_id": tenant,
        "client_id": client_id,
        "lead_date_rule": LEAD_DATE_RULE,
        **_coverage_from_rows(rows),
    }


def _empty_bucket() -> dict[str, Any]:
    return {
        "total": 0,
        "matched_ad": 0,
        "matched_adset": 0,
        "matched_campaign": 0,
        "unmatched": 0,
        "unmatched_reasons": {},
        "coverage_pct": None,
    }


def _coverage_from_rows(rows: list[Any]) -> dict[str, Any]:
    buckets = {"lead_ads": _empty_bucket(), "website": _empty_bucket(), "other": _empty_bucket()}
    for lead_source, match_level, match_method, unmatched_reason, n in rows:
        source = lead_source if lead_source in buckets else "other"
        bucket = buckets[source]
        count = int(n or 0)
        bucket["total"] += count
        if match_level == "ad":
            bucket["matched_ad"] += count
        elif match_level == "adset":
            bucket["matched_adset"] += count
        elif match_level == "campaign":
            bucket["matched_campaign"] += count
        else:
            bucket["unmatched"] += count
            reason = unmatched_reason or ("unmatched" if match_method == "unmatched" else "pending")
            bucket["unmatched_reasons"][reason] = bucket["unmatched_reasons"].get(reason, 0) + count
    for bucket in buckets.values():
        if bucket["total"] <= 0:
            bucket["coverage_pct"] = None
        else:
            bucket["coverage_pct"] = round((bucket["matched_ad"] / bucket["total"]) * 1000) / 10
    lead_ads = buckets["lead_ads"]
    return {
        "lead_ads": lead_ads,
        "website": buckets["website"],
        "other": buckets["other"],
        "lead_ads_total": lead_ads["total"],
        "lead_ads_matched_ad": lead_ads["matched_ad"],
        "coverage_pct": lead_ads["coverage_pct"],
    }


def parse_iso_date(value: str | None) -> date | None:
    text = str(value or "").strip()
    if not text:
        return None
    return datetime.strptime(text[:10], "%Y-%m-%d").date()
