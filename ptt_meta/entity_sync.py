"""Read-only structure sync and learning status (T1.9, T1.12, FR-7.24).

Does not create, update, or pause anything on Meta. Missing learning fields
are stored as UNKNOWN and are not treated as exited learning.
"""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from ptt_meta.agent_flags import flag_enabled

LEARNING_FLAG = "PTT_META_AGENT_LEARNING_SYNC_ENABLED"
AUDIT_FLAG = "PTT_META_AGENT_AUDIT_RULES_ENABLED"
KNOWN_STATUSES = {"LEARNING", "SUCCESS", "FAIL"}
COOLDOWN_DAYS = 7
Reader = Callable[[dict[str, Any]], dict[str, Any]]


def learning_sync_enabled() -> bool:
    return flag_enabled(LEARNING_FLAG)


def audit_rules_enabled() -> bool:
    return flag_enabled(AUDIT_FLAG)


def _aware(moment: datetime) -> datetime:
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def parse_learning_stage(
    raw: dict[str, Any] | None,
    *,
    running: bool,
    dynamic_creative: bool,
    account_eligible: bool = True,
) -> dict[str, Any]:
    """Map Graph learning_stage_info. A missing field stays UNKNOWN."""
    if not running or dynamic_creative or not account_eligible or not isinstance(raw, dict):
        return {"learning_status": "UNKNOWN", "learning_conversions": None, "last_significant_edit_at": None, "cooldown_until": None}
    status = str(raw.get("status") or "").strip().upper()
    if status not in KNOWN_STATUSES:
        status = "UNKNOWN"
    conversions = raw.get("conversions")
    edited = raw.get("last_sig_edit_ts")
    parsed: datetime | None = None
    if isinstance(edited, datetime):
        parsed = _aware(edited)
    elif isinstance(edited, str) and edited.strip():
        try:
            parsed = _aware(datetime.fromisoformat(edited.replace("Z", "+00:00")))
        except ValueError:
            parsed = None
    cooldown = parsed + timedelta(days=COOLDOWN_DAYS) if parsed else None
    return {
        "learning_status": status,
        "learning_conversions": conversions,
        "last_significant_edit_at": parsed.isoformat() if parsed else None,
        "cooldown_until": cooldown.isoformat() if cooldown else None,
    }


def detect_manual_edits(
    previous: dict[str, Any] | None,
    current: dict[str, Any],
    applied_change_requests: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Compare a stored snapshot with the latest read. Does not write to Meta."""
    if not previous:
        return []
    applied_fields = set()
    for change in applied_change_requests or []:
        if str(change.get("object_id") or "") == str(current.get("id") or ""):
            applied_fields.add(str(change.get("field") or ""))
    found: list[dict[str, Any]] = []
    for field in ("daily_budget", "status", "bid", "targeting"):
        if previous.get(field) == current.get(field):
            continue
        if field in applied_fields:
            continue
        found.append(
            {
                "code": "manual_edit",
                "object_id": str(current.get("id") or ""),
                "field": field,
                "old": previous.get(field),
                "new": current.get(field),
                "writes_meta": False,
            }
        )
    return found


def persist_manual_edits(
    conn: Any,
    *,
    tenant_id: str,
    previous: dict[str, Any] | None,
    current: dict[str, Any],
    applied_change_requests: list[dict[str, Any]] | None = None,
    actor: str | None = None,
) -> list[str]:
    from ptt_meta.human_decisions import record_human_decisions

    return record_human_decisions(
        conn,
        tenant_id=tenant_id,
        previous=previous,
        current=current,
        applied_change_requests=applied_change_requests,
        actor=actor,
    )


def sync_entities(
    account: dict[str, Any],
    adsets: list[dict[str, Any]],
    *,
    reader: Reader | None = None,
    conn: Any | None = None,
) -> dict[str, Any]:
    """Store learning fields from a read. Flag off does not call the reader."""
    if not learning_sync_enabled():
        return {"ok": True, "skipped": True, "reason": "learning_sync_disabled", "entities": [], "snapshots": []}
    entities: list[dict[str, Any]] = []
    snapshots: list[dict[str, Any]] = []
    for adset in adsets:
        body = adset
        if reader is not None:
            body = reader({"id": adset.get("id"), "account_id": account.get("external_account_id")})
        elif os.environ.get("PTT_META_AGENT_GATEWAY_ENABLED", "0").strip().lower() not in {"1", "true", "yes", "on"}:
            return {"ok": False, "skipped": True, "reason": "gateway_required", "entities": [], "snapshots": []}
        else:
            from ptt_meta.gateway import read_graph

            safe, _record = read_graph(
                account=account,
                ad_account_id=str(account.get("external_account_id") or ""),
                path=f"{adset.get('id')}",
                params={"fields": "learning_stage_info,effective_status"},
                purpose="learning_stage_info",
            )
            body = {**adset, **safe}
        parsed = parse_learning_stage(
            body.get("learning_stage_info") if isinstance(body.get("learning_stage_info"), dict) else None,
            running=str(body.get("effective_status") or adset.get("effective_status") or "") == "ACTIVE",
            dynamic_creative=bool(body.get("dynamic_creative") or adset.get("dynamic_creative")),
            account_eligible=account.get("learning_eligible", True) is not False,
        )
        entity = {
            "tenant_id": str(account.get("tenant_id") or ""),
            "external_id": str(adset.get("id") or ""),
            "entity_type": "adset",
            "writes_meta": False,
            **parsed,
        }
        entities.append(entity)
        snapshots.append({"tenant_id": entity["tenant_id"], "external_id": entity["external_id"], **parsed})
    if conn is not None:
        from ptt_meta.pg_rows import save_entity, save_snapshot

        for entity in entities:
            save_entity(conn, entity)
        for snapshot in snapshots:
            save_snapshot(conn, snapshot)
    return {"ok": True, "skipped": False, "entities": entities, "snapshots": snapshots}
