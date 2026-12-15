"""Meta alert outbox: group, route, in-app first, then Zalo (T1.1–T1.3).

Both feature flags default off. Nothing is sent until they are on.
Slack and email stay off unless the tenant config turns them on.
This module does not call ptt_zalo.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Protocol

from ptt_meta.log_mask import mask_text
from ptt_meta.message_sanitize import sanitize_untrusted
from ptt_meta.zalo_notifier import ZaloNotifier, notifier_from_tenant

logger = logging.getLogger(__name__)

ALERT_DISPATCH_FLAG = "PTT_META_AGENT_ALERT_DISPATCH_ENABLED"
ZALO_FLAG = "PTT_META_AGENT_ZALO_ENABLED"
PORTAL_TYPES = frozenset({"spend_critical", "ad_rejected"})
GROUP_WINDOW_MINUTES = 60
ESCALATE_MINUTES = {"critical": 15, "high": 60}


def _truthy(name: str) -> bool:
    return os.environ.get(name, "0").strip().lower() in {"1", "true", "yes", "on"}


def alert_dispatch_enabled() -> bool:
    return _truthy(ALERT_DISPATCH_FLAG)


def zalo_dispatch_enabled() -> bool:
    return _truthy(ZALO_FLAG)


def severity_key(severity: str) -> str:
    text = (severity or "").strip().lower()
    if text in {"critical", "danger"}:
        return "critical"
    if text == "high":
        return "high"
    if text in {"medium", "warning", "warn"}:
        return "medium"
    return "low"


def portal_types(config: dict[str, Any] | None = None) -> frozenset[str]:
    raw = (config or {}).get("share_with_client_portal")
    if isinstance(raw, (list, tuple)) and raw:
        return frozenset(str(item) for item in raw)
    return PORTAL_TYPES


def channels_for(
    severity: str,
    alert_type: str,
    *,
    zalo_on: bool,
    config: dict[str, Any] | None = None,
) -> list[str]:
    level = severity_key(severity)
    if level == "low":
        channels = ["in_app_digest"]
    else:
        channels = ["in_app_ops"]
    if level in {"critical", "high"} and zalo_on:
        channels.append("zalo")
    if alert_type in portal_types(config):
        channels.append("in_app_portal")
    if config and config.get("slack") is True:
        channels.append("slack")
    if config and config.get("email") is True:
        channels.append("email")
    return channels


def hourly_cap(config: dict[str, Any] | None) -> int | None:
    if not config:
        return None
    raw = config.get("max_messages_per_recipient_per_hour")
    if raw is None or str(raw).strip() == "":
        return None
    return int(raw)


def should_escalate(severity: str, created_at: datetime, now: datetime) -> bool:
    minutes = ESCALATE_MINUTES.get(severity_key(severity))
    if minutes is None:
        return False
    start = created_at if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
    current = now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    return (current - start).total_seconds() >= minutes * 60


def group_key(dedupe_key: str, now: datetime, window_minutes: int = GROUP_WINDOW_MINUTES) -> str:
    moment = now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    bucket = int(moment.timestamp()) // (window_minutes * 60)
    return f"{dedupe_key}:{bucket}"


def render_message(*, severity: str, client_label: str, detail: str) -> str:
    """Short Zalo/in-app line in the shape of Appendix B.4. No PII, no token."""
    level = severity_key(severity).upper()
    label = mask_text(sanitize_untrusted(client_label)) or "khach"
    body = mask_text(sanitize_untrusted(detail))
    return f"[PTT Ads – {level}] {label}: {body}. Xem: /ops/meta"


@dataclass
class OutboxRow:
    id: str
    tenant_id: str
    channel: str
    recipient: str
    payload_text: str
    dedupe_key: str
    group_key: str
    status: str = "pending"
    attempts: int = 0
    last_error: str | None = None
    sent_at: str | None = None
    alert_id: str = ""
    count: int = 1
    severity: str = "medium"
    created_at: datetime | None = None
    escalated: bool = False


@dataclass
class MemoryDispatchStore:
    rows: list[OutboxRow] = field(default_factory=list)
    inbox: list[dict[str, str]] = field(default_factory=list)
    portal: list[dict[str, str]] = field(default_factory=list)
    notified: dict[str, str] = field(default_factory=dict)
    digest: list[dict[str, str]] = field(default_factory=list)
    _seq: int = 0

    def bump(self, key: str) -> OutboxRow | None:
        for row in self.rows:
            if row.group_key == key and row.status == "pending":
                row.count += 1
                return row
        return None

    def add(self, row: OutboxRow) -> None:
        self._seq += 1
        row.id = str(self._seq)
        self.rows.append(row)

    def pending(self) -> list[OutboxRow]:
        return [row for row in self.rows if row.status == "pending"]


class InAppWriter(Protocol):
    def __call__(self, *, recipient_id: str, title: str, body: str, category: str) -> str | None: ...


def enqueue_alert(
    store: MemoryDispatchStore,
    *,
    tenant_id: str,
    alert_id: str,
    alert_type: str,
    severity: str,
    dedupe_key: str,
    client_label: str,
    detail: str,
    recipient: str,
    now: datetime,
    zalo_on: bool,
    config: dict[str, Any] | None = None,
) -> list[OutboxRow]:
    if not alert_dispatch_enabled():
        return []
    text = render_message(severity=severity, client_label=client_label, detail=detail)
    key = group_key(dedupe_key, now)
    existing = store.bump(key)
    if existing is not None:
        return [existing]
    created: list[OutboxRow] = []
    for channel in channels_for(severity, alert_type, zalo_on=zalo_on, config=config):
        row = OutboxRow(
            id="",
            tenant_id=tenant_id,
            channel=channel,
            recipient=recipient,
            payload_text=text,
            dedupe_key=dedupe_key,
            group_key=key,
            alert_id=alert_id,
            severity=severity,
            created_at=now,
        )
        store.add(row)
        created.append(row)
    return created


@dataclass
class ZaloRecipientRecord:
    user_id: str
    zalo_ref_encrypted: str
    consented_at: datetime | None


def register_zalo_recipient(
    *,
    user_id: str,
    raw_ref: str,
    consented_at: datetime | None,
    encrypt: Any,
) -> ZaloRecipientRecord:
    cipher = str(encrypt(raw_ref))
    if not cipher or cipher == raw_ref:
        raise ValueError("zalo_ref_not_encrypted")
    return ZaloRecipientRecord(user_id=user_id, zalo_ref_encrypted=cipher, consented_at=consented_at)


def may_send_zalo(recipient: ZaloRecipientRecord | None) -> bool:
    return bool(recipient and recipient.consented_at and recipient.zalo_ref_encrypted)


def escalate_unacked(
    store: MemoryDispatchStore,
    *,
    now: datetime,
    next_recipient: str,
) -> list[OutboxRow]:
    """After escalate_after_minutes, queue one in-app row for the configured next person."""
    if not next_recipient.strip():
        return []
    created: list[OutboxRow] = []
    for row in list(store.rows):
        if row.channel != "in_app_ops" or row.status != "sent" or row.escalated or row.created_at is None:
            continue
        if not should_escalate(row.severity, row.created_at, now):
            continue
        row.escalated = True
        extra = OutboxRow(
            id="",
            tenant_id=row.tenant_id,
            channel="in_app_ops",
            recipient=next_recipient,
            payload_text=row.payload_text,
            dedupe_key=row.dedupe_key,
            group_key=row.group_key + ":escalate",
            alert_id=row.alert_id,
            severity=row.severity,
            created_at=now,
        )
        store.add(extra)
        created.append(extra)
    return created


def dispatch_pending(
    store: MemoryDispatchStore,
    *,
    zalo: ZaloNotifier | None,
    write_in_app: InAppWriter,
    max_attempts: int,
    max_per_hour: int | None = None,
    sent_this_hour: dict[str, int] | None = None,
    zalo_recipients: dict[str, ZaloRecipientRecord] | None = None,
) -> dict[str, int]:
    sent = 0
    failed = 0
    hour_counts = sent_this_hour if sent_this_hour is not None else {}
    recipients = zalo_recipients or {}
    for row in store.pending():
        recipient_key = f"{row.channel}:{row.recipient}"
        if max_per_hour is not None and hour_counts.get(recipient_key, 0) >= max_per_hour:
            row.status = "failed"
            row.last_error = "rate_limited"
            failed += 1
            continue
        try:
            if row.channel == "in_app_ops":
                write_in_app(
                    recipient_id=row.recipient,
                    title=row.payload_text[:80],
                    body=row.payload_text,
                    category="meta_alert",
                )
                store.inbox.append({"recipient": row.recipient, "body": row.payload_text})
            elif row.channel == "in_app_portal":
                store.portal.append({"recipient": row.recipient, "body": row.payload_text})
            elif row.channel == "in_app_digest":
                store.digest.append({"recipient": row.recipient, "body": row.payload_text})
            elif row.channel == "zalo":
                if zalo is None or not zalo_dispatch_enabled():
                    row.status = "failed"
                    row.last_error = "zalo_disabled"
                    failed += 1
                    continue
                person = recipients.get(row.recipient)
                if recipients and not may_send_zalo(person):
                    row.status = "failed"
                    row.last_error = "consent_required"
                    failed += 1
                    continue
                zalo.send(row.payload_text)
            else:
                row.status = "failed"
                row.last_error = "channel_disabled"
                failed += 1
                continue
        except NotImplementedError:
            row.attempts += 1
            row.last_error = "oa_zns"
            row.status = "failed"
            failed += 1
            continue
        except Exception:
            row.attempts += 1
            row.last_error = "send_failed"
            if row.attempts >= max_attempts:
                row.status = "failed"
            logger.warning("notification send failed: %s", row.channel)
            failed += 1
            continue
        row.status = "sent"
        row.sent_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        hour_counts[recipient_key] = hour_counts.get(recipient_key, 0) + 1
        sent += 1
        if row.alert_id and row.channel in {"in_app_ops", "zalo", "in_app_portal"}:
            store.notified[row.alert_id] = row.sent_at
    return {"sent": sent, "failed": failed}


def notifier_for(config: dict[str, Any], transport: Any = None) -> ZaloNotifier:
    return notifier_from_tenant(config, transport=transport)


_store: MemoryDispatchStore | None = None


def set_dispatch_store(store: MemoryDispatchStore | None) -> None:
    global _store
    _store = store


def note_alert_for_dispatch(
    *,
    client_id: str,
    alert_type: str,
    severity: str,
    message: str,
    dedupe_key: str,
    tenant_id: str = "",
    now: datetime | None = None,
) -> None:
    """Flag-on hook. Queues into the process store. Does not log the message."""
    if not alert_dispatch_enabled() or _store is None:
        return
    enqueue_alert(
        _store,
        tenant_id=tenant_id,
        alert_id="",
        alert_type=alert_type,
        severity=severity,
        dedupe_key=dedupe_key,
        client_label="khach",
        detail=message,
        recipient="ops",
        now=now or datetime.now(timezone.utc),
        zalo_on=zalo_dispatch_enabled(),
    )
    del client_id
