"""Read-only ad account health (T1.13, FR-15.1, FR-15.10).

Does not change the account, payment method, admins, or verification.
Account Quality, Page feedback, business verification, and admin 2FA
are not requested from Graph.
"""
from __future__ import annotations

import os
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.alert_dispatch import MemoryDispatchStore, OutboxRow
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.message_sanitize import sanitize_untrusted

HEALTH_FLAG = "PTT_META_AGENT_ACCOUNT_HEALTH_ENABLED"
SPEND_CAP_WARN_PCT = (80, 95)
SPIKE_COUNT_24H = 3
SPIKE_RATE_PCT = 20
REJECTED_STATUSES = {"DISAPPROVED", "WITH_ISSUES"}
CHECKLIST_ITEMS = ("business_verified", "admins_with_2fa", "backup_payment", "dedicated_ad_account")
ACCOUNT_STATUS = {
    1: "ACTIVE",
    2: "DISABLED",
    3: "UNSETTLED",
    7: "PENDING_RISK_REVIEW",
    8: "PENDING_SETTLEMENT",
    9: "IN_GRACE_PERIOD",
    100: "PENDING_CLOSURE",
    101: "CLOSED",
    201: "ANY_ACTIVE",
    202: "ANY_CLOSED",
}
DISABLE_REASON = {
    0: "NONE",
    1: "ADS_INTEGRITY_POLICY",
    3: "RISK_PAYMENT",
    15: "COMPROMISED_AD_ACCOUNT",
}
_DIGITS = re.compile(r"\d{12,19}")
_FUNDING_DROP = {"display_string", "last4", "card_number", "account_number", "id", "credential"}
Reader = Callable[[dict[str, Any]], dict[str, Any]]


def account_health_enabled() -> bool:
    return flag_enabled(HEALTH_FLAG)


def map_account_status(value: Any) -> str:
    if isinstance(value, str) and value in ACCOUNT_STATUS.values():
        return value
    try:
        code = int(value)
    except (TypeError, ValueError):
        return "UNKNOWN"
    return ACCOUNT_STATUS.get(code, f"UNKNOWN_{code}")


def map_disable_reason(value: Any) -> str:
    if isinstance(value, str) and value in DISABLE_REASON.values():
        return value
    try:
        code = int(value)
    except (TypeError, ValueError):
        return "UNKNOWN"
    return DISABLE_REASON.get(code, f"UNKNOWN_{code}")


def funding_view(details: dict[str, Any] | None) -> dict[str, Any]:
    """Keep a method type and a boolean. Drop card numbers and display text."""
    if not isinstance(details, dict):
        return {"funding_ok": None, "method_type": None}
    method = details.get("type") or details.get("method_type")
    method_text = ""
    if isinstance(method, str):
        method_text = _DIGITS.sub("", method).strip()[:32]
    ok = details.get("funding_ok")
    return {"funding_ok": None if ok is None else bool(ok), "method_type": method_text or None}


def _aware(moment: datetime) -> datetime:
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _rejected_at(ad: dict[str, Any]) -> datetime | None:
    raw = ad.get("rejected_at")
    if isinstance(raw, datetime):
        return _aware(raw)
    if isinstance(raw, str) and raw.strip():
        try:
            return _aware(datetime.fromisoformat(raw.replace("Z", "+00:00")))
        except ValueError:
            return None
    return None


def count_rejected(ads: list[dict[str, Any]], *, now: datetime, days: int) -> int:
    start = _aware(now) - timedelta(days=days)
    total = 0
    for ad in ads:
        status = str(ad.get("effective_status") or "").upper()
        if status not in REJECTED_STATUSES:
            continue
        when = _rejected_at(ad)
        if when is not None and start <= when <= _aware(now):
            total += 1
    return total


def build_snapshot(account: dict[str, Any], body: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    moment = _aware(now or datetime.now(timezone.utc))
    ads = list(body.get("ads") or [])
    funding = funding_view(body.get("funding_source_details") if isinstance(body.get("funding_source_details"), dict) else None)
    spend_cap = body.get("spend_cap")
    amount_spent = body.get("amount_spent")
    used_pct = None
    if spend_cap not in (None, 0, "0") and amount_spent is not None:
        try:
            cap = float(spend_cap)
            spent = float(amount_spent)
        except (TypeError, ValueError):
            cap = 0
            spent = 0
        if cap > 0:
            used_pct = spent / cap * 100.0
    feedback_count = 0
    for ad in ads:
        feedback = ad.get("ad_review_feedback")
        if feedback:
            feedback_count += 1
    snapshot = {
        "tenant_id": str(account.get("tenant_id") or ""),
        "ad_account_id": str(account.get("external_account_id") or body.get("id") or ""),
        "account_status": map_account_status(body.get("account_status")),
        "disable_reason": map_disable_reason(body.get("disable_reason")),
        "spend_cap": spend_cap,
        "amount_spent": amount_spent,
        "balance": body.get("balance"),
        "age": body.get("age"),
        "is_prepay": body.get("is_prepay_account"),
        "funding_ok": funding["funding_ok"],
        "method_type": funding["method_type"],
        "spend_cap_used_pct": used_pct,
        "rejected_ads_7d": count_rejected(ads, now=moment, days=7),
        "rejected_ads_30d": count_rejected(ads, now=moment, days=30),
        "rejected_ads_24h": count_rejected(ads, now=moment, days=1),
        "ads_seen": len(ads),
        "review_feedback_count": feedback_count,
        "captured_at": moment.isoformat(),
        "writes_meta": False,
    }
    blob = str(snapshot)
    if _DIGITS.search(blob) or "display_string" in blob:
        snapshot["method_type"] = None
    return snapshot


def _already(store: MemoryDispatchStore, group_key: str) -> bool:
    return any(row.group_key == group_key and row.status == "pending" for row in store.rows)


def _queue(store: MemoryDispatchStore, *, tenant_id: str, severity: str, group_key: str, text: str) -> int:
    if _already(store, group_key):
        return 0
    added = 0
    for channel in ("in_app_ops", "zalo"):
        store.add(
            OutboxRow(
                id="",
                tenant_id=tenant_id,
                channel=channel,
                recipient="ops",
                payload_text=sanitize_untrusted(text, limit=180),
                dedupe_key=group_key,
                group_key=group_key,
                severity=severity,
            )
        )
        added += 1
    return added


def raise_alerts(snapshot: dict[str, Any], store: MemoryDispatchStore) -> list[str]:
    """Critical or High notices only. Does not open CB-07 or CB-08."""
    codes: list[str] = []
    tenant = str(snapshot.get("tenant_id") or "")
    account = str(snapshot.get("ad_account_id") or "")
    status = str(snapshot.get("account_status") or "")
    reason = str(snapshot.get("disable_reason") or "")
    if status != "ACTIVE":
        key = f"health:{account}:status:{status}"
        if _queue(store, tenant_id=tenant, severity="critical", group_key=key, text=f"Ad account {status}. Chỉ đọc, chưa chặn ghi."):
            codes.append("account_status")
    if reason != "NONE":
        key = f"health:{account}:reason:{reason}"
        if _queue(store, tenant_id=tenant, severity="critical", group_key=key, text=f"disable_reason {reason}. Chỉ đọc."):
            codes.append("disable_reason")
    used = snapshot.get("spend_cap_used_pct")
    if used is not None:
        for pct in SPEND_CAP_WARN_PCT:
            if used >= pct:
                key = f"health:{account}:cap:{pct}"
                if _queue(store, tenant_id=tenant, severity="high", group_key=key, text=f"Chi đạt {pct}% trần."):
                    codes.append(f"spend_cap_{pct}")
    rejected_24h = int(snapshot.get("rejected_ads_24h") or 0)
    seen = int(snapshot.get("ads_seen") or 0)
    rate = (rejected_24h / seen * 100.0) if seen else 0
    if rejected_24h >= SPIKE_COUNT_24H or (seen and rate > SPIKE_RATE_PCT):
        key = f"health:{account}:rejected_spike"
        if _queue(store, tenant_id=tenant, severity="high", group_key=key, text="Ad bị từ chối tăng. Chỉ cảnh báo."):
            codes.append("rejected_spike")
    return codes


def confirm_checklist(
    *,
    tenant_id: str,
    item: str,
    actor_id: str,
    value: Any,
    sink: AuditSink,
    conn: Any | None = None,
) -> dict[str, Any]:
    if item not in CHECKLIST_ITEMS:
        return {"ok": False, "error": "unknown_item", "writes_meta": False}
    if item == "admins_with_2fa" and value is not None and int(value) < 2:
        stored = {"value": int(value), "meets_minimum": False}
    else:
        stored = {"value": value, "meets_minimum": True}
    if conn is not None:
        from ptt_meta.pg_rows import save_checklist

        save_checklist(conn, tenant_id=tenant_id, item=item, value=value, actor_id=actor_id)
    event = record_audit(
        AuditEvent(
            action="onboarding_checklist_confirm",
            actor=actor_id,
            object_ref=item,
            tenant_id=tenant_id,
            after={**stored, "writes_meta": False},
        ),
        sink=sink,
    )
    return {"ok": True, "audit_action": event.action, "actor": event.actor, "item": event.object_ref, "writes_meta": False}


def read_account_health(
    account: dict[str, Any],
    *,
    reader: Reader | None = None,
    now: datetime | None = None,
    conn: Any | None = None,
) -> dict[str, Any]:
    if not account_health_enabled():
        return {"ok": True, "skipped": True, "reason": "account_health_disabled", "snapshot": None, "writes_meta": False}
    if reader is not None:
        body = reader({"id": account.get("external_account_id")})
    elif os.environ.get("PTT_META_AGENT_GATEWAY_ENABLED", "0").strip().lower() not in {"1", "true", "yes", "on"}:
        return {"ok": False, "skipped": True, "reason": "gateway_required", "snapshot": None, "writes_meta": False}
    else:
        from ptt_meta.gateway import read_graph

        body, _record = read_graph(
            account=account,
            ad_account_id=str(account.get("external_account_id") or ""),
            path=str(account.get("external_account_id") or ""),
            params={"fields": "account_status,disable_reason,spend_cap,amount_spent,balance,age,is_prepay_account,funding_source_details"},
            purpose="account_health",
        )
    snapshot = build_snapshot(account, body, now=now)
    if conn is not None:
        from ptt_meta.pg_rows import save_health_snapshot

        save_health_snapshot(conn, snapshot)
    return {"ok": True, "skipped": False, "snapshot": snapshot, "writes_meta": False}


def portal_shared_text(snapshot: dict[str, Any]) -> str | None:
    """Client portal only receives the shared ad-rejection count."""
    count = int(snapshot.get("rejected_ads_7d") or 0)
    if count <= 0:
        return None
    return f"Ad bị từ chối 7 ngày: {count}."
