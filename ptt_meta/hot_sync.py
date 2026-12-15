"""Hot insights sync (T1.4–T1.6). Flag off leaves the hourly schedule alone.

Interval default is 15 minutes and the floor is 10, from the B8 prompt.
Stale age default is 30 minutes from spec data_freshness.max_hot_sync_age_minutes.
Account or env values override those defaults. Missing optional percents stay unset.
"""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from ptt_meta.anomaly import (
    ad_rejected,
    cpa_exceeds_target,
    delivery_dropped,
    frequency_high,
    pacing_off_plan,
    safe_cpa,
    spend_without_leads,
)
from ptt_meta.tracking_health import capi_is_silent

HOT_SYNC_FLAG = "PTT_META_AGENT_HOT_SYNC_ENABLED"
DEFAULT_INTERVAL_MINUTES = 15
MIN_INTERVAL_MINUTES = 10
SPEC_MAX_HOT_SYNC_AGE_MINUTES = 30
SPEC_FREQUENCY_7D = 3.0
SPEC_MIN_IMPRESSIONS = 5000
SPEC_ZERO_LEAD_MULTIPLE = 2.0

_held: set[str] = set()
_freshness: dict[str, datetime] = {}


def _truthy(name: str) -> bool:
    return os.environ.get(name, "0").strip().lower() in {"1", "true", "yes", "on"}


def hot_sync_enabled() -> bool:
    return _truthy(HOT_SYNC_FLAG)


def reset_hot_sync_state() -> None:
    _held.clear()
    _freshness.clear()


def hot_sync_interval_minutes(raw: str | None = None) -> int:
    text = raw if raw is not None else os.environ.get("PTT_META_HOT_SYNC_INTERVAL_MINUTES", "")
    text = (text or "").strip()
    if not text:
        return DEFAULT_INTERVAL_MINUTES
    try:
        value = int(text)
    except ValueError:
        return DEFAULT_INTERVAL_MINUTES
    return max(MIN_INTERVAL_MINUTES, value)


def max_hot_sync_age_minutes(raw: str | None = None) -> int:
    text = raw if raw is not None else os.environ.get("PTT_META_ALERT_MAX_HOT_SYNC_AGE_MINUTES", "")
    text = (text or "").strip()
    if not text:
        return SPEC_MAX_HOT_SYNC_AGE_MINUTES
    try:
        return max(1, int(text))
    except ValueError:
        return SPEC_MAX_HOT_SYNC_AGE_MINUTES


def optional_float(name: str) -> float | None:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def lock_key(tenant_id: str, ad_account_id: str) -> str:
    return f"{tenant_id}:{ad_account_id}"


def advisory_lock_sql() -> str:
    return "SELECT pg_try_advisory_lock(hashtext(%s), hashtext(%s))"


def try_db_lock(conn: Any, tenant_id: str, ad_account_id: str) -> bool:
    """Session lock shared by every worker. A second process gets False."""
    with conn.cursor() as cur:
        cur.execute(advisory_lock_sql(), (tenant_id, ad_account_id))
        row = cur.fetchone()
    return bool(row and row[0])


def release_db_lock(conn: Any, tenant_id: str, ad_account_id: str) -> None:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT pg_advisory_unlock(hashtext(%s), hashtext(%s))",
            (tenant_id, ad_account_id),
        )


def save_freshness(conn: Any, tenant_id: str, ad_account_id: str, object_id: str, moment: datetime) -> None:
    """Persist last_synced_at so a restart does not forget the watermark."""
    when = moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_hot_sync_freshness (tenant_id, ad_account_id, object_id, last_synced_at)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (tenant_id, ad_account_id, object_id)
            DO UPDATE SET last_synced_at = EXCLUDED.last_synced_at
            """,
            (tenant_id, ad_account_id, object_id, when),
        )


def load_freshness(conn: Any, tenant_id: str, ad_account_id: str, object_id: str) -> datetime | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT last_synced_at FROM meta_hot_sync_freshness
            WHERE tenant_id = %s AND ad_account_id = %s AND object_id = %s
            """,
            (tenant_id, ad_account_id, object_id),
        )
        row = cur.fetchone()
    if not row or row[0] is None:
        return None
    seen = row[0]
    return seen if seen.tzinfo else seen.replace(tzinfo=timezone.utc)


def try_begin(tenant_id: str, ad_account_id: str) -> bool:
    key = lock_key(tenant_id, ad_account_id)
    if key in _held:
        return False
    _held.add(key)
    return True


def finish(tenant_id: str, ad_account_id: str) -> None:
    _held.discard(lock_key(tenant_id, ad_account_id))


def mark_synced(object_id: str, now: datetime) -> None:
    moment = now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    _freshness[object_id] = moment


def last_synced_at(object_id: str) -> datetime | None:
    return _freshness.get(object_id)


def is_stale(object_id: str, now: datetime, max_age_minutes: int | None = None) -> bool:
    seen = last_synced_at(object_id)
    if seen is None:
        return True
    limit = SPEC_MAX_HOT_SYNC_AGE_MINUTES if max_age_minutes is None else max_age_minutes
    current = now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    return current - seen > timedelta(minutes=limit)


def evaluate_hot_rules(snapshot: dict[str, Any]) -> list[dict[str, str]]:
    """Return alert codes. Thresholds come from the snapshot or spec defaults."""
    found: list[dict[str, str]] = []
    spend = float(snapshot.get("spend") or 0)
    conversions = snapshot.get("conversions")
    leads = int(snapshot.get("leads") or 0)
    if cpa_exceeds_target(spend, conversions, snapshot.get("target_cpa"), snapshot.get("cpa_multiple")):
        found.append({"code": "cpa_high", "object_id": str(snapshot.get("object_id") or "")})
    zero_multiple = snapshot.get("zero_lead_multiple")
    if zero_multiple is None:
        zero_multiple = SPEC_ZERO_LEAD_MULTIPLE
    if spend_without_leads(
        spend,
        leads,
        snapshot.get("target_cpa") or snapshot.get("target_cpl"),
        zero_multiple,
        hours_since_start=snapshot.get("hours_since_start"),
        min_hours_since_start=float(snapshot.get("min_hours_since_start") or 24),
        is_last_active_adset=bool(snapshot.get("is_last_active_adset")),
        skip_last_active_adset=snapshot.get("skip_last_active_adset", True) is not False,
    ):
        found.append({"code": "spend_no_leads", "object_id": str(snapshot.get("object_id") or "")})
    if pacing_off_plan(snapshot.get("forecast_spend"), snapshot.get("month_budget"), snapshot.get("pacing_alert_pct")):
        found.append({"code": "pacing_off", "object_id": str(snapshot.get("object_id") or "")})
    if delivery_dropped(snapshot.get("delivery"), snapshot.get("delivery_previous"), snapshot.get("delivery_drop_pct")):
        found.append({"code": "delivery_drop", "object_id": str(snapshot.get("object_id") or "")})
    if frequency_high(
        snapshot.get("frequency"),
        int(snapshot.get("impressions") or 0),
        limit=float(snapshot.get("frequency_limit") if snapshot.get("frequency_limit") is not None else SPEC_FREQUENCY_7D),
        min_impressions=int(snapshot.get("min_impressions") if snapshot.get("min_impressions") is not None else SPEC_MIN_IMPRESSIONS),
        audience=snapshot.get("audience_temperature"),
        warm_limit=snapshot.get("frequency_7d_warm"),
    ):
        found.append({"code": "frequency_high", "object_id": str(snapshot.get("object_id") or "")})
    if ad_rejected(snapshot.get("ad_status")):
        found.append({"code": "ad_rejected", "object_id": str(snapshot.get("object_id") or "")})
    if capi_is_silent(snapshot.get("capi_last_sent_at"), snapshot.get("now") or datetime.now(timezone.utc), snapshot.get("capi_silent_minutes")):
        found.append({"code": "capi_silent", "object_id": str(snapshot.get("object_id") or "")})
    return found


def run_hot_sync(
    accounts: list[dict[str, Any]],
    runner: Callable[[dict[str, Any]], dict[str, Any]],
    conn: Any | None = None,
) -> dict[str, Any]:
    if not hot_sync_enabled():
        return {"ok": True, "skipped": True, "reason": "hot_sync_disabled", "ran": 0}
    ran = 0
    skipped = 0
    for account in accounts:
        tenant_id = str(account.get("tenant_id") or "")
        ad_account_id = str(account.get("external_account_id") or "")
        if conn is not None:
            locked = try_db_lock(conn, tenant_id, ad_account_id)
        else:
            locked = try_begin(tenant_id, ad_account_id)
        if not locked:
            skipped += 1
            continue
        try:
            outcome = runner(account)
            now = outcome.get("synced_at") or datetime.now(timezone.utc)
            mark_synced(ad_account_id, now)
            if conn is not None:
                save_freshness(conn, tenant_id, ad_account_id, ad_account_id, now)
            for object_id in outcome.get("object_ids") or []:
                mark_synced(str(object_id), now)
                if conn is not None:
                    save_freshness(conn, tenant_id, ad_account_id, str(object_id), now)
            ran += 1
        finally:
            if conn is not None:
                release_db_lock(conn, tenant_id, ad_account_id)
            else:
                finish(tenant_id, ad_account_id)
    return {"ok": True, "ran": ran, "skipped": skipped}


def read_hot_slice(account: dict[str, Any]) -> dict[str, Any]:
    """One read through the gateway. Does not open its own HTTP client."""
    from ptt_meta.gateway import gateway_enabled
    from ptt_meta.graph_insights import fetch_campaign_insights

    if not gateway_enabled():
        return {"ok": False, "error": "gateway_required"}
    rows, err = fetch_campaign_insights(
        ad_account_id=str(account.get("external_account_id") or ""),
        access_token="",
        since=str(account.get("since") or ""),
        until=str(account.get("until") or ""),
        account=account,
        level="campaign",
    )
    if err:
        return {"ok": False, "error": err, "rows": rows}
    return {
        "ok": True,
        "rows": rows,
        "object_ids": [row.get("external_campaign_id") for row in rows if row.get("external_campaign_id")],
        "synced_at": datetime.now(timezone.utc),
    }
