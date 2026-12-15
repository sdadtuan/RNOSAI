"""Tenant seasonality calendar. No holidays are installed."""
from __future__ import annotations

from datetime import date
from typing import Any

from ptt_meta.agent_flags import flag_enabled

SEASONALITY_FLAG = "PTT_META_AGENT_SEASONALITY_ENABLED"
MIN_HISTORY_DAYS = 365
SEASON_TAG = "ngày lễ/mùa vụ"


def seasonality_enabled() -> bool:
    return flag_enabled(SEASONALITY_FLAG)


def default_calendar() -> list[dict[str, Any]]:
    return []


def add_entry(
    calendar: list[dict[str, Any]],
    *,
    tenant_id: str,
    date_from: date,
    date_to: date,
    label: str,
    expected_effect: str,
    client_id: str | None = None,
    factor: float | None = None,
    conn: Any | None = None,
) -> dict[str, Any]:
    if expected_effect not in {"tang", "giam"}:
        raise ValueError("expected_effect")
    if date_to < date_from:
        raise ValueError("date_range")
    entry = {
        "tenant_id": tenant_id,
        "client_id": client_id,
        "date_from": date_from,
        "date_to": date_to,
        "label": label.strip(),
        "expected_effect": expected_effect,
        "factor": factor,
    }
    calendar.append(entry)
    if conn is not None:
        from ptt_meta.pg_rows import save_season

        save_season(conn, entry)
    return entry


def annotate_finding(
    finding: dict[str, Any],
    *,
    on_date: date,
    calendar: list[dict[str, Any]],
    history_days: int,
    threshold: float,
) -> dict[str, Any]:
    """Mark a seasonal day. A short history does not change the threshold."""
    copied = dict(finding)
    copied["threshold"] = threshold
    if not seasonality_enabled():
        copied["season_label"] = None
        return copied
    hit = None
    for entry in calendar:
        if entry["date_from"] <= on_date <= entry["date_to"]:
            hit = entry
            break
    if hit is None:
        copied["season_label"] = None
        return copied
    copied["season_label"] = SEASON_TAG
    copied["season_name"] = hit.get("label")
    if history_days < MIN_HISTORY_DAYS:
        copied["threshold"] = threshold
        copied["compared_to_baseline"] = False
        return copied
    factor = hit.get("factor")
    if factor is not None:
        copied["threshold"] = threshold * float(factor)
    copied["compared_to_baseline"] = True
    copied["baseline"] = hit.get("baseline")
    return copied
