"""Record manual edits for a later backtest. No recommendations and no LLM."""
from __future__ import annotations

import json
from datetime import date, datetime, timezone
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.entity_sync import detect_manual_edits

DECISION_FLAG = "PTT_META_AGENT_DECISION_LOG_ENABLED"
DAILY_FIELDS = ("budget", "status", "learning_status", "spend", "results", "crm_leads")
CRM_LEAD_COUNT_SQL = """
SELECT COUNT(*)::int FROM crm_leads
WHERE agency_client_id = %s::uuid
  AND campaign_id = %s
  AND DATE(COALESCE(received_at, created_at) AT TIME ZONE 'UTC') = %s
  AND is_duplicate IS NOT TRUE
"""
CRM_DEAL_SQL = """
SELECT COUNT(*)::int,
       COALESCE(SUM(
         NULLIF(regexp_replace(COALESCE(meta_json->>'deal_value_vnd', '0'), '[^0-9.-]', '', 'g'), '')::numeric
       ), 0)
FROM crm_leads
WHERE agency_client_id = %s::uuid
  AND campaign_id = %s
  AND DATE(COALESCE(received_at, created_at) AT TIME ZONE 'UTC') = %s
  AND is_duplicate IS NOT TRUE
  AND LOWER(COALESCE(status, '')) IN ('chot', 'won', 'closed_won', 'closed won')
"""


def decision_log_enabled() -> bool:
    return flag_enabled(DECISION_FLAG)


def _summary(field: str, value: Any) -> str:
    if field == "targeting" and isinstance(value, dict):
        value = {"geo": value.get("geo") or value.get("locations")}
    text = json.dumps(value, default=str, ensure_ascii=False)
    if "@" in text:
        return "redacted"
    return text


def record_human_decisions(
    conn: Any,
    *,
    tenant_id: str,
    previous: dict[str, Any] | None,
    current: dict[str, Any],
    applied_change_requests: list[dict[str, Any]] | None = None,
    actor: str | None = None,
    detected_at: datetime | None = None,
) -> list[str]:
    if not decision_log_enabled():
        return []
    moment = detected_at or datetime.now(timezone.utc)
    written: list[str] = []
    for edit in detect_manual_edits(previous, current, applied_change_requests):
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_human_decisions (
                    id, tenant_id, object_ref, field, old_value, new_value, actor, detected_at, source
                ) VALUES (
                    gen_random_uuid(), %s::uuid, %s, %s, %s, %s, %s, %s, 'manual_snapshot'
                )
                ON CONFLICT (tenant_id, object_ref, field, old_value, new_value) DO NOTHING
                RETURNING id::text
                """,
                (
                    tenant_id,
                    str(current.get("id") or edit["object_id"]),
                    edit["field"],
                    _summary(edit["field"], edit["old"]),
                    _summary(edit["field"], edit["new"]),
                    actor,
                    moment,
                ),
            )
            row = cur.fetchone()
        if row:
            written.append(str(row[0]))
    return written


def fill_daily_crm(conn: Any, *, client_id: str, campaign_id: str, day: date) -> dict[str, Any]:
    """Count CRM leads for one day. Deal rows stay empty when no crm_deal table exists."""
    with conn.cursor() as cur:
        cur.execute("SELECT to_regclass('public.crm_leads')")
        if cur.fetchone()[0] is None:
            return {"crm_leads": None, "crm_deals": None, "lead_source": "missing_table", "deal_source": "absent"}
        cur.execute(CRM_LEAD_COUNT_SQL, (client_id, campaign_id, day))
        leads = int(cur.fetchone()[0] or 0)
        cur.execute(
            """
            SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'crm_leads'
              AND column_name IN ('meta_json', 'status')
            """
        )
        columns = {row[0] for row in cur.fetchall()}
        deals = None
        deal_value = None
        deal_source = "absent"
        if {"meta_json", "status"} <= columns:
            cur.execute(CRM_DEAL_SQL, (client_id, campaign_id, day))
            count, total = cur.fetchone()
            deals = int(count or 0)
            deal_value = float(total or 0)
            deal_source = "crm_leads.meta_json.deal_value_vnd"
    return {
        "crm_leads": leads,
        "crm_deals": deals,
        "crm_deal_value_vnd": deal_value,
        "lead_source": "crm_leads",
        "deal_source": deal_source,
    }


def attach_crm_counts(fields: dict[str, Any], counts: dict[str, Any]) -> dict[str, Any]:
    merged = dict(fields)
    if counts.get("crm_leads") is not None:
        merged["crm_leads"] = counts["crm_leads"]
    return merged


def coverage_report(days: list[dict[str, Any]]) -> dict[str, Any]:
    """Count the current run of snapshot days and name fields that are empty."""
    ordered = sorted(days, key=lambda item: item["date"])
    missing_days = 0
    streak = 0
    if ordered:
        cursor = ordered[0]["date"]
        end = ordered[-1]["date"]
        present = {item["date"] for item in ordered}
        while cursor <= end:
            if cursor in present:
                streak = streak + 1 if cursor == ordered[0]["date"] or (cursor - _one(cursor)) in present else 1
            else:
                missing_days += 1
                streak = 0
            cursor = _one_forward(cursor)
        # streak above counts through the walk; recompute the tail streak
        streak = 0
        cursor = end
        while cursor in present:
            streak += 1
            cursor = _one_back(cursor)
    missing_fields: list[str] = []
    for item in ordered:
        fields = item.get("fields") or {}
        for name in DAILY_FIELDS:
            if fields.get(name) in (None, "") and name not in missing_fields:
                missing_fields.append(name)
    return {"consecutive_days": streak, "missing_days": missing_days, "missing_fields": missing_fields}


def _one_forward(day: date) -> date:
    return date.fromordinal(day.toordinal() + 1)


def _one_back(day: date) -> date:
    return date.fromordinal(day.toordinal() - 1)


def _one(day: date) -> date:
    return _one_back(day)
