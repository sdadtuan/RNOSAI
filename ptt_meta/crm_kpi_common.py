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


def load_lead_timezone(
    cur: Any,
    tenant_id: str | None,
    client_id: str | None,
    campaign_id: str | None = None,
) -> str:
    """Resolve timezone with the same SQL helper used by lead_date_sql."""
    try:
        cur.execute(
            "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, %s)",
            (tenant_id or None, client_id or None, campaign_id),
        )
        row = cur.fetchone()
        return resolve_lead_timezone(None if not row else row[0])
    except Exception:
        return DEFAULT_LEAD_TIMEZONE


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
) -> str:
    """SQL expression for the same lead calendar date as lead_calendar_date."""
    prefix = f"{alias}." if alias else ""
    tz_sql = f"ptt_meta_lead_timezone({tenant_sql}, {client_sql}, {campaign_sql})"
    return f"(COALESCE({prefix}received_at, {prefix}created_at) AT TIME ZONE {tz_sql})::date"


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
