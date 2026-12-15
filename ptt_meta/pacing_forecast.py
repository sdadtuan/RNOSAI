"""Month pacing from the existing point forecast. No alert threshold is set.

`allocation.pacing_alert_pct` is null, so the projection is shown and no
alert is raised. forecast.py does not return a band, so the interval stays
unset instead of inventing a width.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.forecast import build_forecast
from ptt_meta.policy_params import policy_param

FLAG = "PTT_META_AGENT_PACING_FORECAST_ENABLED"


def project_month_pacing(
    *,
    daily_rows: list[dict[str, Any]],
    month_budget: float,
    days_in_month: int,
    days_elapsed: int,
    currency: str,
) -> dict[str, Any]:
    if not flag_enabled(FLAG):
        return {"computed": False, "currency": currency}
    remaining = max(0, days_in_month - days_elapsed)
    forecast = build_forecast(historical=daily_rows, projection_days=remaining)
    spent = sum(float(row.get("value") or 0) for row in daily_rows)
    projected_rest = sum(float(row["projected_value"]) for row in forecast["projection"])
    point = spent + projected_rest
    alert_pct = policy_param("allocation.pacing_alert_pct").value
    return {
        "computed": True,
        "currency": currency,
        "point": point,
        "interval": None,
        "interval_note": "forecast.py trả một điểm, không trả khoảng; không tự đặt độ rộng",
        "alert": None if alert_pct is None else abs(point - month_budget) / month_budget * 100 > float(alert_pct),
        "month_budget": month_budget,
        "projection": forecast["projection"],
    }
