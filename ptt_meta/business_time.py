"""Business-hour arithmetic for Content Agent E6 CA3 SLA.

Times are stored in UTC and counted in the tenant timezone. There is no 24/7 fallback,
no Monday-Friday fallback, and no server-timezone fallback. An unconfigured calendar
or an unconfirmed holiday year is refused by the caller before these functions run.
Saturday is closed unless weekly_hours includes a valid Saturday window.
"""
from __future__ import annotations

import math
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Iterable, Mapping, Sequence
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

WEEKDAY_KEYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
_WEEKDAY_INDEX = {name: index for index, name in enumerate(WEEKDAY_KEYS)}


class BusinessTimeError(Exception):
    def __init__(self, code: str, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.extra = extra


def valid_timezone(name: Any) -> str:
    text = str(name or "").strip()
    if not text:
        raise BusinessTimeError("timezone_invalid")
    try:
        ZoneInfo(text)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise BusinessTimeError("timezone_invalid") from exc
    return text


def _parse_hhmm(value: Any) -> time:
    text = str(value or "").strip()
    parts = text.split(":")
    if len(parts) != 2:
        raise BusinessTimeError("weekly_hours_invalid")
    try:
        hour = int(parts[0])
        minute = int(parts[1])
    except ValueError as exc:
        raise BusinessTimeError("weekly_hours_invalid") from exc
    if hour < 0 or hour > 23 or minute < 0 or minute > 59:
        raise BusinessTimeError("weekly_hours_invalid")
    return time(hour, minute)


def normalize_weekly_hours(raw: Any) -> dict[str, list[tuple[time, time]]]:
    if not isinstance(raw, Mapping):
        raise BusinessTimeError("weekly_hours_invalid")
    windows: dict[str, list[tuple[time, time]]] = {key: [] for key in WEEKDAY_KEYS}
    found = False
    for key, value in raw.items():
        name = str(key).strip().lower()
        if name not in _WEEKDAY_INDEX:
            raise BusinessTimeError("weekly_hours_invalid")
        if value in (None, [], ()):
            continue
        if not isinstance(value, Sequence) or isinstance(value, (str, bytes)):
            raise BusinessTimeError("weekly_hours_invalid")
        parsed: list[tuple[time, time]] = []
        for slot in value:
            if not isinstance(slot, Sequence) or isinstance(slot, (str, bytes)) or len(slot) != 2:
                raise BusinessTimeError("weekly_hours_invalid")
            start = _parse_hhmm(slot[0])
            end = _parse_hhmm(slot[1])
            if start >= end:
                raise BusinessTimeError("weekly_hours_invalid")
            parsed.append((start, end))
        parsed.sort()
        for index in range(1, len(parsed)):
            if parsed[index][0] < parsed[index - 1][1]:
                raise BusinessTimeError("weekly_hours_overlap")
        windows[name] = parsed
        if parsed:
            found = True
    if not found:
        raise BusinessTimeError("weekly_hours_empty")
    return windows


def calendar_configured(row: Mapping[str, Any] | None) -> bool:
    if not row or row.get("configured_at") is None or not str(row.get("configured_by") or "").strip():
        return False
    try:
        valid_timezone(row.get("timezone"))
        normalize_weekly_hours(row.get("weekly_hours"))
    except BusinessTimeError:
        return False
    return True


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _local(moment: datetime, tz: ZoneInfo) -> datetime:
    return _as_utc(moment).astimezone(tz)


def _holiday_set(holidays: Iterable[Any]) -> set[date]:
    found: set[date] = set()
    for item in holidays:
        if isinstance(item, datetime):
            found.add(item.date())
        elif isinstance(item, date):
            found.add(item)
        else:
            found.add(date.fromisoformat(str(item)[:10]))
    return found


def _confirmed(years: Any) -> set[int]:
    if years is None:
        return set()
    if isinstance(years, str):
        import json
        years = json.loads(years or "[]")
    if not isinstance(years, Sequence) or isinstance(years, (bytes,)):
        raise BusinessTimeError("holiday_year_unconfirmed")
    found: set[int] = set()
    for item in years:
        try:
            found.add(int(item))
        except (TypeError, ValueError) as exc:
            raise BusinessTimeError("holiday_year_unconfirmed") from exc
    return found


def _windows_for(day: date, weekly: Mapping[str, list[tuple[time, time]]], holidays: set[date],
                 confirmed: set[int]) -> list[tuple[time, time]]:
    if day.year not in confirmed:
        raise BusinessTimeError("holiday_year_unconfirmed", year=day.year)
    if day in holidays:
        return []
    return list(weekly.get(WEEKDAY_KEYS[day.weekday()], []))


def _combine(day: date, clock: time, tz: ZoneInfo) -> datetime:
    return datetime(day.year, day.month, day.day, clock.hour, clock.minute, tzinfo=tz)


def add_business_hours(start: datetime, hours: float, *, timezone_name: str, weekly_hours: Any,
                       holidays: Iterable[Any], confirmed_years: Any) -> datetime:
    """Return the UTC instant that is `hours` business hours after `start`."""
    if isinstance(hours, bool) or not isinstance(hours, (int, float)) or not math.isfinite(float(hours)) or hours < 0:
        raise BusinessTimeError("business_hours_invalid")
    tz = ZoneInfo(valid_timezone(timezone_name))
    weekly = normalize_weekly_hours(weekly_hours)
    closed = _holiday_set(holidays)
    confirmed = _confirmed(confirmed_years)
    remaining = float(hours) * 3600.0
    cursor = _local(start, tz)
    guard = 0
    while remaining > 1e-9:
        guard += 1
        if guard > 20000:
            raise BusinessTimeError("business_calendar_unconfigured")
        windows = _windows_for(cursor.date(), weekly, closed, confirmed)
        progressed = False
        for begin, end in windows:
            open_at = _combine(cursor.date(), begin, tz)
            close_at = _combine(cursor.date(), end, tz)
            if cursor >= close_at:
                continue
            if cursor < open_at:
                cursor = open_at
            available = (close_at - cursor).total_seconds()
            if available <= 0:
                continue
            if remaining <= available + 1e-9:
                cursor = cursor + timedelta(seconds=remaining)
                remaining = 0
                progressed = True
                break
            remaining -= available
            cursor = close_at
            progressed = True
        if remaining <= 1e-9:
            break
        if not progressed or cursor.time() >= time(23, 59) or not windows:
            next_day = cursor.date() + timedelta(days=1)
            cursor = datetime(next_day.year, next_day.month, next_day.day, tzinfo=tz)
    return cursor.astimezone(timezone.utc)


def business_hours_between(start: datetime, end: datetime, *, timezone_name: str, weekly_hours: Any,
                           holidays: Iterable[Any], confirmed_years: Any) -> float:
    """Business hours from start to end. Negative when end is before start."""
    if _as_utc(end) < _as_utc(start):
        return -business_hours_between(
            end, start, timezone_name=timezone_name, weekly_hours=weekly_hours,
            holidays=holidays, confirmed_years=confirmed_years,
        )
    tz = ZoneInfo(valid_timezone(timezone_name))
    weekly = normalize_weekly_hours(weekly_hours)
    closed = _holiday_set(holidays)
    confirmed = _confirmed(confirmed_years)
    cursor = _local(start, tz)
    finish = _local(end, tz)
    total = 0.0
    guard = 0
    while cursor < finish:
        guard += 1
        if guard > 20000:
            raise BusinessTimeError("business_calendar_unconfigured")
        windows = _windows_for(cursor.date(), weekly, closed, confirmed)
        day_end = datetime(cursor.date().year, cursor.date().month, cursor.date().day, tzinfo=tz) + timedelta(days=1)
        slice_end = finish if finish < day_end else day_end
        for begin, close in windows:
            open_at = _combine(cursor.date(), begin, tz)
            close_at = _combine(cursor.date(), close, tz)
            left = max(cursor, open_at)
            right = min(slice_end, close_at)
            if right > left:
                total += (right - left).total_seconds() / 3600.0
        cursor = slice_end
    return total


def earliest_publish_at(start: datetime, lead_hours: float, *, timezone_name: str, weekly_hours: Any,
                        holidays: Iterable[Any], confirmed_years: Any) -> datetime:
    return add_business_hours(
        start, lead_hours, timezone_name=timezone_name, weekly_hours=weekly_hours,
        holidays=holidays, confirmed_years=confirmed_years,
    )
