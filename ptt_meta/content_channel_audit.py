"""AUD-33 channel readiness. Pure rules, same finding shape as sac_audit."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping

PAGE_PERMISSIONS = (
    "pages_manage_posts",
    "pages_read_engagement",
    "pages_manage_engagement",
    "pages_read_user_engagement",
    "pages_show_list",
)
IG_PERMISSIONS = ("instagram_basic",)
IG_PUBLISH_ALIASES = ("instagram_content_publish", "instagram_content_publishing")
PAGE_TASKS_REQUIRED = ("CREATE_CONTENT", "MANAGE", "MODERATE")

Clock = Callable[[], datetime]


def _now(clock: Clock | None) -> datetime:
    moment = clock() if clock else datetime.now(timezone.utc)
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def alert_days(environ: Mapping[str, str] | None = None) -> int:
    import os

    source = os.environ if environ is None else environ
    try:
        return max(1, int(source.get("PTT_META_TOKEN_ALERT_DAYS", "7")))
    except (TypeError, ValueError):
        return 7


def _finding(reason: str, object_id: str, client_id: str, evidence: str) -> dict[str, Any]:
    return {
        "code": "AUD-33",
        "severity": "high",
        "reason": reason,
        "evidence": evidence,
        "object_id": object_id,
        "client_id": client_id,
        "writes_meta": False,
        "blocks": False,
    }


def _perm_set(raw: Any) -> set[str]:
    if isinstance(raw, str):
        return {raw}
    if isinstance(raw, list):
        out: set[str] = set()
        for item in raw:
            if isinstance(item, dict) and item.get("permission"):
                if str(item.get("status") or "granted") == "granted":
                    out.add(str(item["permission"]))
            elif item:
                out.add(str(item))
        return out
    return set()


def _tasks(raw: Any) -> set[str]:
    if isinstance(raw, list):
        return {str(item) for item in raw}
    return set()


def evaluate_target(
    target: Mapping[str, Any],
    connection: Mapping[str, Any] | None,
    *,
    clock: Clock | None = None,
    environ: Mapping[str, str] | None = None,
    linked_ig: bool = False,
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    target_id = str(target.get("id") or "")
    client_id = str(target.get("client_id") or "")
    status = str(target.get("status") or "")
    channel = str(target.get("channel") or "")
    now = _now(clock)

    if connection is None or str(connection.get("status") or "") == "disconnected":
        findings.append(_finding("connection_error", target_id, client_id, "source connection missing"))
        return findings
    if str(connection.get("status") or "") == "error":
        findings.append(_finding("token_invalid", target_id, client_id, str(connection.get("last_error_code") or "token_invalid")))
    if status == "unverified" or not target.get("last_checked_at"):
        findings.append(_finding("not_verified", target_id, client_id, "channel not verified"))
    if status == "error":
        findings.append(_finding("connection_error", target_id, client_id, str(target.get("last_error_code") or "connection_error")))
    if status == "ineligible" or (
        channel == "ig" and str(target.get("account_type") or "") not in {"BUSINESS", "CREATOR", ""}
    ):
        findings.append(_finding("ig_not_professional", target_id, client_id, str(target.get("account_type") or "unknown")))
    if channel == "ig" and status == "connected" and str(target.get("account_type") or "") not in {"BUSINESS", "CREATOR"}:
        findings.append(_finding("ig_not_professional", target_id, client_id, "account type missing"))

    expires = target.get("token_expires_at") or (connection or {}).get("token_expires_at")
    if expires:
        if isinstance(expires, str):
            expires_at = datetime.fromisoformat(expires.replace("Z", "+00:00"))
        else:
            expires_at = expires
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at <= now:
            findings.append(_finding("token_expired", target_id, client_id, "token expired"))
        elif expires_at <= now + timedelta(days=alert_days(environ)):
            findings.append(_finding("token_expiring", target_id, client_id, "token expiring"))

    granted = _perm_set(target.get("granted_permissions"))
    if channel == "fb_page":
        missing = [name for name in PAGE_PERMISSIONS if name not in granted]
        if missing and status != "unverified":
            findings.append(_finding("missing_permission", target_id, client_id, ",".join(missing)))
        tasks = _tasks(target.get("page_tasks"))
        if status != "unverified":
            required = PAGE_TASKS_REQUIRED if tasks else ("CREATE_CONTENT",)
            missing_tasks = [name for name in required if name not in tasks]
            if missing_tasks:
                findings.append(_finding("missing_page_task", target_id, client_id, ",".join(missing_tasks)))
        ppa = str(target.get("ppa_status") or "unknown")
        if ppa == "required":
            findings.append(_finding("ppa_required", target_id, client_id, "ppa required"))
        if ppa in {"unknown", "unverified"} and linked_ig:
            findings.append(_finding("ppa_unverified", target_id, client_id, "ppa unknown with linked IG"))
    if channel == "ig":
        missing = [name for name in IG_PERMISSIONS if name not in granted]
        if not any(alias in granted for alias in IG_PUBLISH_ALIASES):
            missing.append("instagram_content_publish")
        if missing and status != "unverified":
            findings.append(_finding("missing_permission", target_id, client_id, ",".join(missing)))
        if status != "unverified" and not granted:
            findings.append(_finding("unified_config_permission_missing", target_id, client_id, "no granted permissions"))

    # Deduplicate by reason.
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for item in findings:
        if item["reason"] in seen:
            continue
        seen.add(item["reason"])
        unique.append(item)
    return unique


def aud33_clean(target: Mapping[str, Any], findings: list[Mapping[str, Any]]) -> bool:
    return str(target.get("status") or "") == "connected" and not findings
