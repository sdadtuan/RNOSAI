"""S2-3: L1 pilot limits for real Meta writes (ptt_meta/campaign_write.real_write_mode).

Checked by the executor's pilot gates (claim / resume_held) and again by GraphWriteTransport right before each send.
Every check fails closed: a value, a day or a row that cannot be read refuses the write.

- fields: only cr_server_inputs.WRITE_FIELDS; status only PAUSED / ACTIVE; draft (D11) and audience (D12) actions never;
- budgets: |new - current| / current <= 10 % (current unreadable or <= 0 refuses); a rollback is exempt from the 10 %;
- at most 5 real-write CRs per ad account per day of the CR's account_timezone: CRs with executed_at that day, the
  ones whose execution finished that day without executed_at (an unknown outcome, a failure) and the ones executing
  now; rollbacks are not counted (and not limited);
- access_tier of the ad account from meta_ad_account_settings: only limited / full, anything else -> limited.
"""
from __future__ import annotations

import logging
from datetime import datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, Callable, Mapping
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

logger = logging.getLogger(__name__)

DAILY_REAL_CR_LIMIT = 5
BUDGET_MAX_CHANGE_PCT = 10
L1_STATUS_VALUES = frozenset({"PAUSED", "ACTIVE"})
TIER_LIMITED = "limited"
TIER_FULL = "full"

E_PILOT_DAILY_LIMIT = "pilot_daily_limit_reached"
E_PILOT_DAY_UNKNOWN = "pilot_day_unknown"
E_PILOT_COUNT_FAILED = "pilot_daily_count_failed"
E_L1_ACTION = "l1_action_not_allowed"
E_L1_FIELD = "l1_field_not_allowed"
E_L1_STATUS = "l1_status_not_allowed"
E_L1_BUDGET_STEP = "l1_budget_change_over_limit"
E_L1_BUDGET_UNREADABLE = "l1_budget_current_unreadable"

_REFUSED_ACTION_PARTS = ("draft", "audience")

DAILY_COUNT_SQL = """
SELECT COUNT(*) FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s::uuid AND external_account_id = ANY(%(accounts)s)
  AND id::text <> %(cr_id)s AND COALESCE(source, '') <> 'rollback'
  AND (status = 'EXECUTING' OR (executed_at >= %(day_start)s AND executed_at < %(day_end)s)
       OR (NULLIF(meta_response -> 'execution' ->> 'finished_at', '')::timestamptz >= %(day_start)s
           AND NULLIF(meta_response -> 'execution' ->> 'finished_at', '')::timestamptz < %(day_end)s))
"""
TIER_SQL = """
SELECT s.access_tier
FROM client_channel_accounts a
JOIN meta_ad_account_settings s ON s.client_channel_account_id = a.id AND s.tenant_id = a.tenant_id
WHERE a.tenant_id = %(tenant_id)s::uuid AND s.tenant_id = %(tenant_id)s::uuid AND a.channel = 'meta'
  AND a.external_account_id = ANY(%(accounts)s)
"""


def account_candidates(ad_account_id: Any) -> list[str]:
    """The stored forms of one ad account: as given, act_<digits> and <digits>."""
    text = str(ad_account_id or "").strip()
    digits = "".join(ch for ch in text if ch.isdigit())
    out = [text] if text else []
    if digits:
        out += [f"act_{digits}", digits]
    return list(dict.fromkeys(out))


def _decimal(value: Any) -> Decimal | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = Decimal(str(value).strip())
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() else None


def l1_refusal(*, field: str, value: Any, source: str | None, action: str | None,
               current: Callable[[], tuple[bool, Any]]) -> str | None:
    """None when the L1 pilot allows this write; otherwise the refusal code. `current` reads the live value and is
    only called for a budget change that is not a rollback."""
    from ptt_meta.cr_server_inputs import BUDGET_FIELDS, WRITE_FIELDS

    name = str(action or "").lower()
    if any(part in name for part in _REFUSED_ACTION_PARTS):
        return E_L1_ACTION
    if field not in WRITE_FIELDS:
        return E_L1_FIELD
    if field == "status" and str(value or "").strip().upper() not in L1_STATUS_VALUES:
        return E_L1_STATUS
    if field in BUDGET_FIELDS and str(source or "") != "rollback":
        target = _decimal(value)
        try:
            found, raw = current()
        except Exception as exc:
            logger.warning("l1 budget read failed: %s", exc.__class__.__name__)
            return E_L1_BUDGET_UNREADABLE
        now = _decimal(raw) if found else None
        if target is None or now is None or now <= 0:
            return E_L1_BUDGET_UNREADABLE
        if abs(target - now) * 100 > now * BUDGET_MAX_CHANGE_PCT:
            return E_L1_BUDGET_STEP
    return None


def account_day(account_timezone: Any, moment: datetime) -> tuple[datetime, datetime] | None:
    """[start, end) of the account's local day holding `moment`, in UTC; None without a valid IANA zone."""
    name = str(account_timezone or "").strip()
    if not name:
        return None
    try:
        zone = ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return None
    local = moment.astimezone(zone).date()
    start = datetime.combine(local, time(0), tzinfo=zone)
    end = datetime.combine(local + timedelta(days=1), time(0), tzinfo=zone)
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def _as_utc(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip())
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def real_crs_today(unit: Any, row: Mapping[str, Any], moment: datetime) -> int | None:
    """Real-write CRs of the row's ad account in its local day (executed that day or executing now), the row itself and
    rollbacks left out. None when the day is unknown. A database error propagates."""
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls

    day = account_day(row.get("account_timezone"), moment)
    if day is None:
        return None
    accounts = account_candidates(row.get("external_account_id"))
    cr = str(row.get("id") or "")
    if isinstance(unit, _InMemoryUnit):
        count = 0
        for (owner, other), stored in unit.store.rows.items():
            if owner != unit.tenant or str(other) == cr or str(stored.get("source") or "") == "rollback":
                continue
            if str(stored.get("external_account_id") or "") not in accounts:
                continue
            execution = (stored.get("meta_response") or {}).get("execution") or {}
            stamps = [_as_utc(stored.get("executed_at")), _as_utc(execution.get("finished_at"))]
            if stored.get("status") == "EXECUTING" or any(s is not None and day[0] <= s < day[1] for s in stamps):
                count += 1
        return count
    cur = unit.cur
    cur.execute("SAVEPOINT s23_daily")
    try:
        legacy_rls(cur, unit.tenant)
        cur.execute(DAILY_COUNT_SQL, {"tenant_id": unit.tenant, "accounts": accounts, "cr_id": cr,
                                      "day_start": day[0], "day_end": day[1]})
        count = int(cur.fetchone()[0])
        cur.execute("RELEASE SAVEPOINT s23_daily")
    except Exception:
        cur.execute("ROLLBACK TO SAVEPOINT s23_daily")
        raise
    return count


def daily_limit_refusal(unit: Any, row: Mapping[str, Any], moment: datetime) -> str | None:
    """None when this CR may run today; a rollback is never limited. A database error propagates."""
    if str(row.get("source") or "") == "rollback":
        return None
    count = real_crs_today(unit, row, moment)
    if count is None:
        return E_PILOT_DAY_UNKNOWN
    return E_PILOT_DAILY_LIMIT if count >= DAILY_REAL_CR_LIMIT else None


def pilot_hold_reason(unit: Any, row: Mapping[str, Any], moment: datetime,
                      environ: Mapping[str, str] | None) -> str | None:
    """The executor's extra pilot gate in real mode (claim and resume_held): None outside real mode."""
    from ptt_meta.campaign_write import real_write_mode

    if not real_write_mode(environ):
        return None
    try:
        return daily_limit_refusal(unit, row, moment)
    except Exception as exc:
        logger.warning("pilot daily count failed: %s", exc.__class__.__name__)
        return E_PILOT_COUNT_FAILED


def access_tier(unit: Any, ad_account_id: str) -> str:
    """limited / full from meta_ad_account_settings through client_channel_accounts.id. Missing, unknown, mixed or
    unreadable -> limited. Read under a savepoint so a refusal does not abort the caller's transaction."""
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls

    if isinstance(unit, _InMemoryUnit):
        return TIER_LIMITED
    cur = unit.cur
    try:
        cur.execute("SAVEPOINT s23_tier")
    except Exception as exc:
        logger.warning("access tier read failed: %s", exc.__class__.__name__)
        return TIER_LIMITED
    try:
        legacy_rls(cur, unit.tenant)
        cur.execute(TIER_SQL, {"tenant_id": unit.tenant, "accounts": account_candidates(ad_account_id)})
        tiers = {str(r[0] or "").strip().lower() for r in cur.fetchall()}
        cur.execute("RELEASE SAVEPOINT s23_tier")
    except Exception as exc:
        logger.warning("access tier read failed: %s", exc.__class__.__name__)
        cur.execute("ROLLBACK TO SAVEPOINT s23_tier")
        return TIER_LIMITED
    return TIER_FULL if tiers == {TIER_FULL} else TIER_LIMITED
