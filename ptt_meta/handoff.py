"""Create one handoff for a stuck account and notify through the outbox."""
from __future__ import annotations

from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.alert_dispatch import MemoryDispatchStore, OutboxRow
from ptt_meta.message_sanitize import sanitize_untrusted

HANDOFF_FLAG = "PTT_META_AGENT_HANDOFF_ENABLED"
REASONS = ("stale_data", "api_error_repeated", "rate_limited", "breaker_open", "data_conflict")
ERROR_STREAK = 3


def handoff_enabled() -> bool:
    return flag_enabled(HANDOFF_FLAG)


def _open(store: list[dict[str, Any]], account: str, reason: str) -> dict[str, Any] | None:
    for row in store:
        if row["ad_account_id"] == account and row["reason_code"] == reason and row["status"] == "open":
            return row
    return None


def _queue(box: MemoryDispatchStore, *, tenant_id: str, account: str, reason: str) -> None:
    text = sanitize_untrusted(f"Chuyen nguoi xu ly {reason} cho {account}")
    for channel in ("in_app_ops", "zalo"):
        box.add(
            OutboxRow(
                id="",
                tenant_id=tenant_id,
                channel=channel,
                recipient="ops",
                payload_text=text,
                dedupe_key=f"handoff:{account}:{reason}",
                group_key=f"handoff:{account}:{reason}",
                severity="high",
            )
        )


def open_handoff(
    store: list[dict[str, Any]],
    box: MemoryDispatchStore,
    *,
    tenant_id: str,
    ad_account_id: str,
    reason_code: str,
    conn: Any | None = None,
) -> dict[str, Any] | None:
    if not handoff_enabled():
        return None
    if reason_code not in REASONS:
        return None
    existing = _open(store, ad_account_id, reason_code)
    if existing is not None:
        return existing
    row = {
        "tenant_id": tenant_id,
        "ad_account_id": ad_account_id,
        "reason_code": reason_code,
        "status": "open",
        "writes_meta": False,
    }
    store.append(row)
    _queue(box, tenant_id=tenant_id, account=ad_account_id, reason=reason_code)
    if conn is not None:
        from ptt_meta.pg_rows import save_handoff

        save_handoff(conn, row)
    return row


def note_sync_errors(
    store: list[dict[str, Any]],
    box: MemoryDispatchStore,
    streaks: dict[str, int],
    *,
    tenant_id: str,
    ad_account_id: str,
    failed: bool,
) -> dict[str, Any] | None:
    if not failed:
        streaks[ad_account_id] = 0
        return None
    streaks[ad_account_id] = streaks.get(ad_account_id, 0) + 1
    if streaks[ad_account_id] < ERROR_STREAK:
        return None
    return open_handoff(
        store,
        box,
        tenant_id=tenant_id,
        ad_account_id=ad_account_id,
        reason_code="api_error_repeated",
    )
