"""GĐ3 D13 notifications: one notification_outbox row per (event, object, channel, recipient) through the B7
insert_outbox. Nothing here sends anything: the B7 dispatcher (not run by D13) delivers rows later.

- Needs PTT_META_AGENT_ALERT_DISPATCH_ENABLED and the GĐ3 flag of the event; Zalo rows also need
  PTT_META_AGENT_ZALO_ENABLED (channels_for, high severity only).
- group_key = dedupe_key = 'gd3:<event>:<object>' with no time bucket, so the outbox unique key
  (tenant_id, group_key, channel, recipient) keeps a repeated call to one row.
- A failure is logged by exception class only and never changes the business result: the caller has already
  committed its own transaction; this one is separate.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Mapping, Sequence

from ptt_meta.alert_dispatch import ALERT_DISPATCH_FLAG, ZALO_FLAG, channels_for
from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

logger = logging.getLogger(__name__)

TRUTHY = {"1", "true", "yes", "on"}
CR_CORE_FLAG = "PTT_META_AGENT_CR_CORE_ENABLED"
BREAKERS_FLAG = "PTT_META_AGENT_BREAKERS_ENABLED"
L2_FLAG = "PTT_META_AGENT_L2_AUTO_ENABLED"
OPS_RECIPIENT = "ops"

# event -> (severity, GĐ3 flag, Vietnamese text). Names are proposals.
EVENTS: dict[str, tuple[str, str, str]] = {
    "cr_approved": ("medium", CR_CORE_FLAG, "Yêu cầu thay đổi {ref} đã được duyệt."),
    "cr_rejected": ("medium", CR_CORE_FLAG, "Yêu cầu thay đổi {ref} bị từ chối."),
    "cr_executed": ("medium", CR_CORE_FLAG, "Yêu cầu thay đổi {ref} đã chạy xong ({status})."),
    "cr_failed": ("high", CR_CORE_FLAG, "Yêu cầu thay đổi {ref} chạy lỗi ({status})."),
    "cr_rolled_back": ("high", CR_CORE_FLAG, "Yêu cầu thay đổi {ref} đã có yêu cầu hoàn tác ({status})."),
    "breaker_opened": ("high", BREAKERS_FLAG, "Cầu dao {ref} đã mở."),
    "autonomy_demoted": ("high", L2_FLAG, "Mức tự chủ của tài khoản {ref} đã bị hạ."),
    "signers_missing": ("high", CR_CORE_FLAG, "Yêu cầu thay đổi {ref} không còn đủ người ký. Cần quản trị tenant xử lý."),
}
EXECUTED_STATES = ("SUCCESS", "PARTIAL", "MONITORING", "VERIFIED")
FAILED_STATES = ("FAILED", "FAILED_VERIFICATION", "COMPENSATED", "COMPENSATION_FAILED")


def _on(name: str, environ: Mapping[str, str]) -> bool:
    return str(environ.get(name, "0")).strip().lower() in TRUTHY


@dataclass(frozen=True)
class Notice:
    tenant_id: str
    event: str
    object_ref: str
    status: str | None = None
    recipients: tuple[str, ...] = (OPS_RECIPIENT,)


@dataclass(frozen=True)
class OutboxEntry:
    channel: str
    recipient: str
    text: str
    dedupe_key: str
    group_key: str


@dataclass
class MemoryOutbox:
    """Test outbox with the same unique key as notification_outbox."""
    rows: list[dict[str, Any]] = field(default_factory=list)

    def insert(self, tenant_id: str, entry: OutboxEntry) -> bool:
        key = (tenant_id, entry.group_key, entry.channel, entry.recipient)
        if any((r["tenant_id"], r["group_key"], r["channel"], r["recipient"]) == key for r in self.rows):
            return False
        self.rows.append({"tenant_id": tenant_id, **entry.__dict__})
        return True


def dedupe_key(event: str, object_ref: str) -> str:
    return f"gd3:{event}:{object_ref}"


def enabled_for(event: str, environ: Mapping[str, str]) -> bool:
    spec = EVENTS.get(event)
    return bool(spec) and _on(ALERT_DISPATCH_FLAG, environ) and _on(spec[1], environ)


def entries(notice: Notice, environ: Mapping[str, str]) -> list[OutboxEntry]:
    severity, _flag, template = EVENTS[notice.event]
    ref = notice.object_ref[:8] if len(notice.object_ref) == 36 else notice.object_ref
    text = template.format(ref=ref, status=notice.status or "")
    key = dedupe_key(notice.event, notice.object_ref)
    out: list[OutboxEntry] = []
    for channel in channels_for(severity, notice.event, zalo_on=_on(ZALO_FLAG, environ)):
        for recipient in notice.recipients:
            out.append(OutboxEntry(channel=channel, recipient=recipient, text=text, dedupe_key=key, group_key=key))
    return out


def emit(notice: Notice, *, connect: Callable[[], Any] | None = None, memory: MemoryOutbox | None = None,
         environ: Mapping[str, str]) -> dict[str, Any]:
    """Write the outbox rows of one notice in its own tenant transaction. Never raises."""
    if not enabled_for(notice.event, environ):
        return {"skipped": "notifications_disabled"}
    rows = entries(notice, environ)
    try:
        if memory is not None:
            return {"written": sum(1 for r in rows if memory.insert(notice.tenant_id, r))}
        if connect is None:
            return {"skipped": "no_connection"}
        from ptt_meta.outbox_store import insert_outbox

        conn = connect()
        try:
            with conn.cursor() as cur:
                cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": notice.tenant_id})
            for r in rows:
                insert_outbox(conn, tenant_id=notice.tenant_id, alert_id=None, channel=r.channel, recipient=r.recipient,
                              text=r.text, dedupe_key=r.dedupe_key, group_key=r.group_key)
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"written": len(rows)}
    except Exception as exc:  # noqa: BLE001 - a notification never changes the business result
        logger.warning("gd3 notification failed: %s", exc.__class__.__name__)
        return {"error": exc.__class__.__name__}


def notice_for_cr(tenant_id: str, cr_id: str, status: str, *, source: str | None = None,
                  parent_cr_id: str | None = None) -> Notice | None:
    """The notice a CR in `status` deserves, or None."""
    if source == "rollback" and parent_cr_id and status in EXECUTED_STATES:
        return Notice(tenant_id, "cr_rolled_back", parent_cr_id, status)
    if status in ("APPROVED", "SCHEDULED", "QUEUED"):
        return Notice(tenant_id, "cr_approved", cr_id, status)
    if status == "REJECTED":
        return Notice(tenant_id, "cr_rejected", cr_id, status)
    if status in ("SUCCESS", "PARTIAL"):
        return Notice(tenant_id, "cr_executed", cr_id, status)
    if status in FAILED_STATES:
        return Notice(tenant_id, "cr_failed", cr_id, status)
    return None


RECENT_CRS_SQL = """
SELECT id::text, status, source, parent_cr_id::text FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND updated_at >= %(since)s AND status = ANY(%(states)s)
ORDER BY updated_at, id
"""
OPENED_BREAKERS_SQL = """
SELECT breaker_code, COALESCE(scope_id, ''), opened_at FROM meta_circuit_breakers
WHERE tenant_id = %(tenant_id)s AND state = 'open' AND opened_at >= %(since)s
ORDER BY opened_at, breaker_code
"""
DEMOTIONS_SQL = """
SELECT document -> 'meta_autonomy' ->> 'id', scope_id FROM meta_policies
WHERE tenant_id = %(tenant_id)s AND active = FALSE AND scope = 'account' AND document ? 'meta_autonomy'
  AND document -> 'meta_autonomy' ->> 'kind' = 'demoted' AND created_at >= %(since)s
ORDER BY created_at, id
"""


def collect_notices(cur: Any, tenant_id: str, *, since: datetime) -> list[Notice]:
    """Events that happen outside the API (executor, verifier, breakers, automatic demotion) since `since`."""
    out: list[Notice] = []
    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
    states = list(EXECUTED_STATES + FAILED_STATES)
    cur.execute(RECENT_CRS_SQL, {"tenant_id": tenant_id, "since": since, "states": states})
    for cr_id, status, source, parent in cur.fetchall():
        notice = notice_for_cr(tenant_id, cr_id, status, source=source, parent_cr_id=parent)
        if notice is not None and notice.event != "cr_approved":
            out.append(notice)
    cur.execute(OPENED_BREAKERS_SQL, {"tenant_id": tenant_id, "since": since})
    for code, scope_id, opened_at in cur.fetchall():
        stamp = opened_at.isoformat() if isinstance(opened_at, datetime) else str(opened_at)
        out.append(Notice(tenant_id, "breaker_opened", f"{code}:{scope_id}:{stamp}"))
    cur.execute(DEMOTIONS_SQL, {"tenant_id": tenant_id, "since": since})
    for record_id, account in cur.fetchall():
        out.append(Notice(tenant_id, "autonomy_demoted", f"{account}:{record_id}"))
    return out


def run_notification_pass(connect: Callable[[], Any], tenants: Sequence[str], *, since: datetime,
                          environ: Mapping[str, str]) -> dict[str, dict[str, int]]:
    """Per tenant: read the events, then write each notice in its own transaction. A callable job; no timer."""
    if not _on(ALERT_DISPATCH_FLAG, environ):
        return {}
    result: dict[str, dict[str, int]] = {}
    for tenant in tenants:
        conn = connect()
        try:
            with conn.cursor() as cur:
                notices = collect_notices(cur, tenant, since=since)
            conn.commit()
        finally:
            conn.close()
        counts = {"notices": 0, "written": 0, "errors": 0}
        for notice in notices:
            out = emit(notice, connect=connect, environ=environ)
            counts["notices"] += 1
            counts["written"] += int(out.get("written", 0))
            counts["errors"] += int("error" in out)
        result[tenant] = counts
    return result
