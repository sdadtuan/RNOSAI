"""Ad account currency and timezone for insights (T0.3, FR-2.6, FR-1.3).

Meta field names ``currency`` and ``timezone_name`` are the ones Appendix E
lists as checked. Section 3.12 still says those names need checking; this
module does not guess any other field.

``daily_performance.currency`` is VARCHAR(3) NOT NULL, so a missing currency
cannot be stored as the label UNKNOWN. Callers skip the write instead of
substituting VND.
"""
from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.tenant_scope import bind_tenant

CURRENCY_FLAG = "PTT_META_AGENT_ACCOUNT_CURRENCY_ENABLED"
_CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
UTC_DATE_SOURCE = "utc_yesterday"
ACCOUNT_DATE_SOURCE = "account_timezone_yesterday"


def account_currency_enabled(environ: dict[str, str] | None = None) -> bool:
    if environ is None:
        return flag_enabled(CURRENCY_FLAG)
    return flag_enabled(CURRENCY_FLAG, environ)


def _meta_dict(account: dict[str, Any]) -> dict[str, Any]:
    meta = account.get("meta")
    if isinstance(meta, dict):
        return meta
    return {}


def _first_text(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def normalize_currency_code(raw: str) -> str | None:
    code = raw.strip().upper()
    if _CURRENCY_RE.fullmatch(code):
        return code
    return None


def account_currency_code(account: dict[str, Any]) -> str | None:
    """ISO currency from the account row, its ``meta`` JSON, or a fixture.

    ``None`` means the checked field is missing or not a 3-letter code.
    """
    meta = _meta_dict(account)
    raw = _first_text(account.get("currency"), meta.get("currency"))
    if not raw:
        return None
    return normalize_currency_code(raw)


def account_timezone_name(account: dict[str, Any]) -> str | None:
    """IANA name from ``timezone_name``, or None when missing or unknown to the OS."""
    meta = _meta_dict(account)
    raw = _first_text(account.get("timezone_name"), meta.get("timezone_name"))
    if not raw:
        return None
    try:
        ZoneInfo(raw)
    except ZoneInfoNotFoundError:
        return None
    return raw


def utc_yesterday(now: datetime) -> date:
    moment = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).date() - timedelta(days=1)


def insights_performance_date(
    account: dict[str, Any],
    now: datetime,
    *,
    enabled: bool,
) -> tuple[date, str]:
    """Yesterday in the ad account timezone when the flag is on and the zone is known.

    Flag off, or a missing/unknown zone, keeps the previous UTC-yesterday date.
    The zone is never filled in with Asia/Ho_Chi_Minh.
    """
    if not enabled:
        return utc_yesterday(now), UTC_DATE_SOURCE
    zone_name = account_timezone_name(account)
    if zone_name is None:
        return utc_yesterday(now), UTC_DATE_SOURCE
    moment = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    local_day = moment.astimezone(ZoneInfo(zone_name)).date()
    return local_day - timedelta(days=1), ACCOUNT_DATE_SOURCE


def cache_account_locale(account_id: str, currency: str | None, timezone_name: str | None) -> None:
    """Write known values onto the new nullable columns. Missing columns are ignored."""
    if not account_id or (currency is None and timezone_name is None):
        return
    try:
        from ptt_jobs.db import pg_connection

        with pg_connection() as conn:
            with conn.cursor() as cur:
                sql = """
                    UPDATE client_channel_accounts
                    SET currency = COALESCE(%s, currency),
                        timezone_name = COALESCE(%s, timezone_name),
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    """
                sql, bound = bind_tenant(sql, (currency, timezone_name, account_id), ["tenant_id"])
                cur.execute(sql, bound)
    except Exception:
        return


def insight_currency(account: dict[str, Any], *, enabled: bool) -> str | None:
    """``VND`` when the flag is off. A code when it is on. ``None`` when it is on and unknown."""
    if not enabled:
        return "VND"
    return account_currency_code(account)
