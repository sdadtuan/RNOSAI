"""Month pacing from the existing point forecast.

Spent uses only rows whose civil date, in UTC+7, falls in the current month.
Earlier rows stay in the forecast so the recent rhythm is still visible.
`days_elapsed` counts complete days of that month. A row dated today counts
only when `complete` is true; an unfinished today is left out and the
remaining-day count still includes it. `days_in_month` is the calendar
length of the current UTC+7 month. Caller values for those two fields are
not used.

`allocation.pacing_alert_pct` is null, so no alert is raised. A month budget
of 0 also leaves the alert unset and records why, instead of dividing by
zero. forecast.py returns a point, not a band, so the interval stays unset.
"""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta, timezone
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.forecast import build_forecast
from ptt_meta.policy_params import policy_param

FLAG = "PTT_META_AGENT_PACING_FORECAST_ENABLED"
ICT = timezone(timedelta(hours=7))


def project_month_pacing(
    *,
    daily_rows: list[dict[str, Any]],
    month_budget: int | float,
    currency: str,
    now: datetime | None = None,
    days_in_month: int | None = None,
    days_elapsed: int | None = None,
) -> dict[str, Any]:
    del days_in_month, days_elapsed
    if not flag_enabled(FLAG):
        return {"computed": False, "currency": currency}
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    today = moment.astimezone(ICT).date()
    normalized = [_dated(row) for row in daily_rows]
    in_month = [row for row in normalized if row["day"].year == today.year and row["day"].month == today.month]
    spent = sum(int(row["value"]) for row in in_month)
    complete_days = {
        row["day"]
        for row in in_month
        if row["day"] < today or (row["day"] == today and row["complete"] is True)
    }
    elapsed = len(complete_days)
    month_length = calendar.monthrange(today.year, today.month)[1]
    remaining = max(0, month_length - elapsed)
    forecast = build_forecast(
        historical=[{"performance_date": row["day"].isoformat(), "value": row["value"]} for row in normalized],
        projection_days=remaining,
    )
    projected_rest = sum(int(row["projected_value"]) for row in forecast["projection"]) if remaining else 0
    point = spent + projected_rest
    alert_pct = policy_param("allocation.pacing_alert_pct").value
    alert, alert_reason = _alert(point, month_budget, alert_pct)
    return {
        "computed": True,
        "currency": currency,
        "point": point,
        "spent": spent,
        "days_elapsed": elapsed,
        "days_in_month": month_length,
        "today_ict": today.isoformat(),
        "interval": None,
        "interval_note": "forecast.py trả một điểm, không trả khoảng; không tự đặt độ rộng",
        "alert": alert,
        "alert_reason": alert_reason,
        "month_budget": month_budget,
        "projection": forecast["projection"],
    }


def _dated(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "day": _civil_date(row.get("performance_date")),
        "value": row.get("value") or 0,
        "complete": row.get("complete"),
    }


def _civil_date(value: Any) -> date:
    if isinstance(value, datetime):
        stamp = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return stamp.astimezone(ICT).date()
    if isinstance(value, date):
        return value
    text = str(value)
    if "T" in text or text.endswith("Z") or "+" in text[10:]:
        stamp = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        return stamp.astimezone(ICT).date()
    return date.fromisoformat(text[:10])


def _alert(point: int, month_budget: int | float, alert_pct: Any) -> tuple[bool | None, str | None]:
    if month_budget == 0:
        return None, "ngân sách tháng bằng 0, không tính lệch"
    if alert_pct is None:
        return None, None
    return abs(point - month_budget) / month_budget * 100 > float(alert_pct), None
