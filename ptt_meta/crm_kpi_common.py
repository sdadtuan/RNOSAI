"""Shared GĐ4 4B helpers: lead age, score parsing, date rule. No PII in logs."""
from __future__ import annotations

import math
import re
from datetime import date, datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# Lead calendar date follows daily_performance.performance_date, which is Meta
# date_start in the ad-account timezone.
# Fallback order:
# 1. client_channel_accounts.timezone_name of the matched attribution account
# 2. the client's Meta account timezone_name
# 3. tenants.timezone when that column exists
# 4. Asia/Ho_Chi_Minh
# Unknown or empty IANA names are skipped. Age stays elapsed N * 24 hours.
DEFAULT_LEAD_TIMEZONE = "Asia/Ho_Chi_Minh"
LEAD_TIMEZONE = DEFAULT_LEAD_TIMEZONE
LEAD_DATE_RULE = (
    "calendar date of COALESCE(received_at, created_at) in the matched ad-account "
    "timezone; else tenant timezone if present; else Asia/Ho_Chi_Minh"
)
AGE_RULE = "elapsed time from COALESCE(received_at, created_at); N days means N * 24 hours"
_ASCII_NUMBER = re.compile(r"^[0-9]+(?:\.[0-9]+)?$")
_MONEY_ALLOWED = re.compile(r"^[0-9.,\s]+$")
WON_STATUSES = frozenset({"chot", "won", "post_sale"})
SCORE_SOURCE = "crm_leads.lead_score"
DEFAULT_MIN_SCORE = 80
DEFAULT_MATURITY_DAYS = 7
ROAS_MATURITY_DAYS = 30
REVENUE_WINDOW_DAYS = 90


def utcnow(now: datetime | None = None) -> datetime:
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def as_utc(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    text = str(value).strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def lead_created_at(row: dict[str, Any]) -> datetime | None:
    return as_utc(row.get("received_at")) or as_utc(row.get("created_at"))


def lead_age_seconds(created: datetime | None, now: datetime | None = None) -> float | None:
    if created is None:
        return None
    return (utcnow(now) - created).total_seconds()


def lead_age_days_floor(created: datetime | None, now: datetime | None = None) -> int | None:
    seconds = lead_age_seconds(created, now)
    if seconds is None:
        return None
    return max(0, int(seconds // 86400))


def is_mature(created: datetime | None, days: int, now: datetime | None = None) -> bool:
    seconds = lead_age_seconds(created, now)
    if seconds is None:
        return False
    return seconds >= float(days) * 86400.0


LEAD_TIMEZONE_MISSING = "ptt_meta_lead_timezone missing; apply gd4-4b-cpql-rev"
_LEAD_TZ_CACHE: dict[tuple[str, str, str, str], str] = {}
_LEAD_TZ_READY: bool | None = None


class LeadTimezoneUnavailable(RuntimeError):
    """GĐ4 lead dates need the 4B timezone helper."""


def resolve_lead_timezone(*candidates: Any) -> str:
    """Return the first valid IANA name, else Asia/Ho_Chi_Minh."""
    for raw in candidates:
        name = str(raw or "").strip()
        if not name:
            continue
        try:
            ZoneInfo(name)
        except (ZoneInfoNotFoundError, Exception):
            continue
        return name
    return DEFAULT_LEAD_TIMEZONE


def gd4_lead_date_enabled() -> bool:
    try:
        from ptt_meta.agent_flags import (
            crm_attribution_enabled,
            crm_cpql_enabled,
            crm_kpi_recommend_enabled,
            crm_revenue_sync_enabled,
        )

        return (
            crm_attribution_enabled()
            or crm_cpql_enabled()
            or crm_revenue_sync_enabled()
            or crm_kpi_recommend_enabled()
        )
    except Exception:
        return False


def reset_lead_timezone_cache() -> None:
    global _LEAD_TZ_READY
    _LEAD_TZ_CACHE.clear()
    _LEAD_TZ_READY = None


def require_lead_timezone(cur: Any) -> None:
    """Fail closed when GĐ4 flags are on and the 4B helper is missing."""
    global _LEAD_TZ_READY
    if _LEAD_TZ_READY is True:
        return
    cur.execute(
        "SELECT to_regprocedure('public.ptt_meta_lead_timezone(uuid,uuid,text,text)') IS NOT NULL"
    )
    row = cur.fetchone()
    if not row or not row[0]:
        _LEAD_TZ_READY = False
        raise LeadTimezoneUnavailable(LEAD_TIMEZONE_MISSING)
    _LEAD_TZ_READY = True


def load_lead_timezone(
    cur: Any,
    tenant_id: str | None,
    client_id: str | None,
    campaign_id: str | None = None,
    account_id: str | None = None,
) -> str:
    """Resolve timezone with the same SQL helper used by lead_date_sql."""
    key = (
        str(tenant_id or ""),
        str(client_id or ""),
        str(campaign_id or ""),
        str(account_id or ""),
    )
    cached = _LEAD_TZ_CACHE.get(key)
    if cached:
        return cached
    require_lead_timezone(cur)
    cur.execute(
        "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, %s, %s)",
        (tenant_id or None, client_id or None, campaign_id, account_id),
    )
    row = cur.fetchone()
    zone = resolve_lead_timezone(None if not row else row[0])
    _LEAD_TZ_CACHE[key] = zone
    return zone


def lead_calendar_date(created: datetime | None, tz_name: str | None = None) -> date | None:
    moment = as_utc(created)
    if moment is None:
        return None
    zone = resolve_lead_timezone(tz_name)
    return moment.astimezone(ZoneInfo(zone)).date()


def lead_date_sql(
    alias: str = "l",
    *,
    tenant_sql: str = "c.tenant_id",
    client_sql: str = "l.agency_client_id",
    campaign_sql: str = "a.campaign_id",
    account_sql: str = "NULL",
) -> str:
    """SQL expression for the same lead calendar date as lead_calendar_date."""
    prefix = f"{alias}." if alias else ""
    tz_sql = f"ptt_meta_lead_timezone({tenant_sql}, {client_sql}, {campaign_sql}, {account_sql})"
    return f"(COALESCE({prefix}received_at, {prefix}created_at) AT TIME ZONE {tz_sql})::date"


def lead_date_sql_utc(alias: str = "l") -> str:
    prefix = f"{alias}." if alias else ""
    return f"(COALESCE({prefix}received_at, {prefix}created_at) AT TIME ZONE 'UTC')::date"


def query_lead_date_sql(cur: Any, alias: str = "l", **kwargs: Any) -> str:
    """UTC when every GĐ4 flag is off; otherwise the account-timezone rule."""
    if not gd4_lead_date_enabled():
        return lead_date_sql_utc(alias)
    require_lead_timezone(cur)
    return lead_date_sql(alias, **kwargs)


LEAD_TZ_JOIN = """
LEFT JOIN lead_tz
  ON lead_tz.client_id = l.agency_client_id
 AND lead_tz.campaign_id IS NOT DISTINCT FROM a.campaign_id
"""


def lead_date_sql_joined(alias: str = "l") -> str:
    prefix = f"{alias}." if alias else ""
    return (
        f"(COALESCE({prefix}received_at, {prefix}created_at) "
        f"AT TIME ZONE COALESCE(lead_tz.tz, '{DEFAULT_LEAD_TIMEZONE}'))::date"
    )


def lead_tz_with_sql() -> str:
    """Resolve timezone once per (client, campaign) for a tenant-scoped lead scan."""
    return """
    WITH lead_campaigns AS (
      SELECT DISTINCT c.tenant_id,
             l.agency_client_id AS client_id,
             a.campaign_id
        FROM crm_leads l
        JOIN clients c ON c.id = l.agency_client_id
        LEFT JOIN meta_lead_attribution a
          ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
       WHERE c.tenant_id = %s::uuid
    ),
    lead_tz AS (
      SELECT client_id, campaign_id,
             ptt_meta_lead_timezone(tenant_id, client_id, campaign_id) AS tz
        FROM lead_campaigns
    )
    """


def prepare_lead_date_filter(cur: Any, tenant_id: str, alias: str = "l") -> tuple[str, str, str, list[Any]]:
    """Return WITH clause, JOIN clause, date SQL, and extra leading params."""
    if not gd4_lead_date_enabled():
        return "", "", lead_date_sql_utc(alias), []
    require_lead_timezone(cur)
    return lead_tz_with_sql(), LEAD_TZ_JOIN, lead_date_sql_joined(alias), [tenant_id]


def parse_lead_score(raw: Any) -> float | None:
    """Accept only a finite ASCII number in 0–100. Unicode digits and letters are missing."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        value = float(raw)
    else:
        text = str(raw).strip()
        if not text or not _ASCII_NUMBER.fullmatch(text):
            return None
        value = float(text)
    if not math.isfinite(value) or value < 0 or value > 100:
        return None
    return value


def parse_meta(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    if raw in (None, ""):
        return {}
    try:
        import json

        data = json.loads(raw)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def score_from_meta(meta: dict[str, Any]) -> float | None:
    return parse_lead_score(meta.get("lead_score"))


def _thousands_join(parts: list[str]) -> float | None:
    if not parts or not parts[0].isdigit() or parts[0] == "":
        return None
    if any((not part.isdigit()) or len(part) != 3 for part in parts[1:]):
        return None
    return float("".join(parts))


def _parse_money_text(text: str) -> float | None:
    compact = re.sub(r"\s+", "", text)
    if not compact or not _MONEY_ALLOWED.fullmatch(text):
        return None
    if compact.startswith("0.") and compact[2:].isdigit():
        return float(compact)
    if compact.count(".") + compact.count(",") == 0:
        return float(compact) if compact.isdigit() else None
    if "." in compact and "," in compact:
        last_dot = compact.rfind(".")
        last_comma = compact.rfind(",")
        if last_comma > last_dot:
            whole, frac = compact.rsplit(",", 1)
            if not frac.isdigit() or not (1 <= len(frac) <= 2):
                return None
            joined = _thousands_join(whole.split(".")) if "." in whole else (float(whole) if whole.isdigit() else None)
            if joined is None:
                return None
            return float(f"{int(joined)}.{frac}")
        whole, frac = compact.rsplit(".", 1)
        if not frac.isdigit() or not (1 <= len(frac) <= 2):
            return None
        joined = _thousands_join(whole.split(",")) if "," in whole else (float(whole) if whole.isdigit() else None)
        if joined is None:
            return None
        return float(f"{int(joined)}.{frac}")
    if compact.count(".") > 1:
        return _thousands_join(compact.split("."))
    if compact.count(",") > 1:
        return _thousands_join(compact.split(","))
    sep = "." if "." in compact else ","
    left, right = compact.split(sep)
    if not left.isdigit() or not right.isdigit():
        return None
    if len(right) == 3:
        return float(left + right)
    if 1 <= len(right) <= 2:
        return float(f"{left}.{right}")
    return None


def clean_money(raw: Any) -> float | None:
    """Parse a non-negative amount. Negatives and unknown characters are missing."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        value = float(raw)
        if not math.isfinite(value) or value < 0:
            return None
        return value
    text = str(raw).strip()
    if not text:
        return None
    if text[0] in {"-", "−", "("}:
        return None
    value = _parse_money_text(text)
    if value is None or not math.isfinite(value) or value < 0:
        return None
    return value
