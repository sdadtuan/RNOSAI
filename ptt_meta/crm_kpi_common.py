"""Shared GĐ4 4B helpers: lead age, score parsing, date rule. No PII in logs."""
from __future__ import annotations

import math
import re
from datetime import date, datetime, timezone
from typing import Any

LEAD_DATE_RULE = "COALESCE(received_at, created_at)::date"
AGE_RULE = "elapsed time from COALESCE(received_at, created_at); N days means N * 24 hours"
_ASCII_NUMBER = re.compile(r"^[0-9]+(?:\.[0-9]+)?$")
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


def lead_calendar_date(created: datetime | None) -> date | None:
    if created is None:
        return None
    return created.date()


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


def clean_money(raw: Any) -> float | None:
    """Zalo-style digit strip, but only a value >= 0 is accepted."""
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
    digits = re.sub(r"[^0-9]", "", text)
    if not digits:
        return None
    try:
        value = float(digits)
    except ValueError:
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return value
