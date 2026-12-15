"""Read-only signal quality (T1.18). Fixtures only. No browser collection."""
from __future__ import annotations

import re
from datetime import date
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.alert_dispatch import MemoryDispatchStore, OutboxRow

SIGNAL_FLAG = "PTT_META_AGENT_SIGNAL_QUALITY_ENABLED"
MISSING = "không có dữ liệu"
INTERNAL_LABEL = "chỉ số nội bộ, không phải EMQ của Meta"
COVERAGE_GOAL_PCT = 75
UNSET_THRESHOLD = "chưa đặt ngưỡng"
_HEX64 = re.compile(r"^[0-9a-fA-F]{64}$")
_FBC = re.compile(r"^fb\.\d+\.\d+\.[A-Za-z0-9_\-]+$")
_ACTIONS = {
    "email",
    "website",
    "app",
    "phone_call",
    "chat",
    "physical_store",
    "system_generated",
    "business_messaging",
    "other",
}
_MATCH_KEYS = ("em", "ph", "external_id", "fbc", "fbp")
_WEB_KEYS = _MATCH_KEYS + ("client_ip_address", "client_user_agent")


def signal_quality_enabled() -> bool:
    return flag_enabled(SIGNAL_FLAG)


def collect_browser_signals(_request: Any = None) -> dict[str, Any]:
    """Owner has not approved collection. Never reads cookies or addresses."""
    return {"ok": True, "skipped": True, "reason": "owner_not_confirmed", "values": {}}


def _first(user: dict[str, Any], key: str) -> str:
    raw = user.get(key)
    if isinstance(raw, list):
        raw = raw[0] if raw else ""
    if raw is None:
        return ""
    return str(raw)


def _pct(value: Any) -> float | None:
    if isinstance(value, dict):
        value = value.get("percentage")
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def parse_dataset_quality(body: dict[str, Any], *, tenant_id: str, dataset_id: str, snapshot_date: date) -> list[dict[str, Any]]:
    rows = body.get("data") if isinstance(body.get("data"), list) else [body]
    parsed: list[dict[str, Any]] = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        quality = item.get("event_match_quality") if isinstance(item.get("event_match_quality"), dict) else None
        coverage = _pct(item.get("event_coverage"))
        match_keys: dict[str, float] = {}
        if quality:
            for key in quality.get("match_key_feedback") or []:
                if not isinstance(key, dict):
                    continue
                name = str(key.get("identifier") or "")
                percent = _pct(key.get("coverage"))
                if name and percent is not None:
                    match_keys[name] = percent
        score = quality.get("composite_score") if quality else None
        parsed.append(
            {
                "tenant_id": tenant_id,
                "dataset_id": dataset_id,
                "event_name": str(item.get("event_name") or ""),
                "snapshot_date": snapshot_date.isoformat(),
                "emq_score": None if score is None else float(score),
                "emq_label": None if score is not None else MISSING,
                "match_keys": match_keys,
                "event_coverage_pct": coverage,
                "coverage_label": None if coverage is not None else MISSING,
                "dedupe": item.get("dedupe_key_feedback") if item.get("dedupe_key_feedback") is not None else None,
                "freshness": item.get("data_freshness") if item.get("data_freshness") is not None else None,
                "freshness_label": None if item.get("data_freshness") is not None else MISSING,
                "source": "api",
                "writes_meta": False,
            }
        )
    return parsed


def internal_coverage(*, sent_ok: int, crm_count: int, event_name: str) -> dict[str, Any]:
    pct = None if crm_count <= 0 else (sent_ok / crm_count) * 100.0
    return {
        "event_name": event_name,
        "event_coverage_pct": pct,
        "emq_score": None,
        "emq_label": MISSING,
        "source": "internal",
        "label": INTERNAL_LABEL,
        "writes_meta": False,
    }


def match_key_coverage(events: list[dict[str, Any]], *, web: bool) -> dict[str, Any]:
    keys = _WEB_KEYS if web else _MATCH_KEYS
    total = len(events)
    percents: dict[str, float | None] = {}
    for key in keys:
        if total == 0:
            percents[key] = None
            continue
        present = 0
        for event in events:
            user = event.get("user_data") if isinstance(event.get("user_data"), dict) else event
            if isinstance(user, dict) and _first(user, key):
                present += 1
        percents[key] = present / total * 100.0
    return {"percents": percents, "label": INTERNAL_LABEL, "source": "internal", "stored_values": False}


def check_event_params(event: dict[str, Any]) -> dict[str, Any]:
    user = event.get("user_data") if isinstance(event.get("user_data"), dict) else {}
    action = str(event.get("action_source") or "")
    fbc = _first(user, "fbc")
    checks = {
        "em_hashed": bool(_HEX64.match(_first(user, "em"))) if _first(user, "em") else False,
        "ph_hashed": bool(_HEX64.match(_first(user, "ph"))) if _first(user, "ph") else False,
        "fbc_not_hashed": not bool(_HEX64.match(fbc)) if fbc else True,
        "fbp_not_hashed": not bool(_HEX64.match(_first(user, "fbp"))) if _first(user, "fbp") else True,
        "ip_not_hashed": not bool(_HEX64.match(_first(user, "client_ip_address"))) if _first(user, "client_ip_address") else True,
        "ua_not_hashed": not bool(_HEX64.match(_first(user, "client_user_agent"))) if _first(user, "client_user_agent") else True,
        "fbc_format": bool(_FBC.match(fbc)) if fbc else False,
        "action_source_ok": action in _ACTIONS,
        "event_source_url": bool(str(event.get("event_source_url") or "").strip()) if action == "website" else True,
    }
    return {"checks": checks, "ok": all(checks.values()), "writes_meta": False, "blocks_send": False}


def evaluate_signal_rules(
    snapshot: dict[str, Any],
    *,
    emq_alert: float | None = None,
    coverage_goal_pct: float = COVERAGE_GOAL_PCT,
) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    score = snapshot.get("emq_score")
    if emq_alert is None:
        found.append({"code": "AUD-30", "skipped": True, "note": UNSET_THRESHOLD, "writes_meta": False})
    elif score is not None and float(score) < emq_alert:
        found.append({"code": "AUD-30", "severity": "high", "skipped": False, "writes_meta": False, "blocks": False})
    coverage = snapshot.get("event_coverage_pct")
    if coverage is not None and float(coverage) < coverage_goal_pct:
        found.append({"code": "AUD-31", "severity": "high", "writes_meta": False, "blocks": False})
    checks = snapshot.get("param_checks") or {}
    if checks and not checks.get("ok", True):
        found.append({"code": "AUD-32", "severity": "medium", "writes_meta": False, "blocks": False})
    return found


def queue_signal_alerts(findings: list[dict[str, Any]], store: MemoryDispatchStore, *, tenant_id: str) -> int:
    added = 0
    for row in findings:
        if row.get("skipped") or row.get("code") not in {"AUD-30", "AUD-31", "AUD-32"}:
            continue
        if "severity" not in row:
            continue
        store.add(
            OutboxRow(
                id="",
                tenant_id=tenant_id,
                channel="in_app_ops",
                recipient="ops",
                payload_text=row["code"],
                dedupe_key=row["code"],
                group_key=f"signal:{row['code']}",
                severity=str(row["severity"]),
            )
        )
        added += 1
    return added
