"""Write the B7 outbox and the B9 verifier through a ptt_jobs connection."""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

from ptt_meta.alert_dispatch import alert_dispatch_enabled
from ptt_meta.digest_report import VERIFIER_INSERT
from ptt_meta.message_sanitize import sanitize_untrusted

InAppWriter = Callable[..., Any]


def insert_outbox(
    conn: Any,
    *,
    tenant_id: str,
    alert_id: str,
    channel: str,
    recipient: str,
    text: str,
    dedupe_key: str,
    group_key: str,
) -> str:
    row_id = str(uuid.uuid4())
    payload = json.dumps({"text": sanitize_untrusted(text)}, ensure_ascii=False)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO notification_outbox (
                id, tenant_id, alert_id, channel, recipient, payload,
                dedupe_key, group_key, status, attempts
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s, %s, %s::jsonb, %s, %s, 'pending', 0
            )
            ON CONFLICT (tenant_id, group_key, channel, recipient) DO NOTHING
            """,
            (row_id, tenant_id, alert_id, channel, recipient, payload, dedupe_key, group_key),
        )
    return row_id


def record_critical_alert(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    message: str,
    dedupe_key: str,
) -> dict[str, str]:
    """Insert one Critical alert and its in-app outbox row. No card data, no PII log."""
    if not alert_dispatch_enabled():
        return {"skipped": "alert_dispatch_disabled"}
    alert_id = str(uuid.uuid4())
    body = sanitize_untrusted(message)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_alerts (
                id, client_id, tenant_id, channel, alert_type, severity, message, dedupe_key
            ) VALUES (%s::uuid, %s::uuid, %s::uuid, 'meta', 'spend_critical', 'critical', %s, %s)
            """,
            (alert_id, client_id, tenant_id, body, dedupe_key),
        )
    insert_outbox(
        conn,
        tenant_id=tenant_id,
        alert_id=alert_id,
        channel="in_app_ops",
        recipient="ops",
        text=body,
        dedupe_key=dedupe_key,
        group_key=f"critical:{dedupe_key}",
    )
    return {"alert_id": alert_id}


def dispatch_outbox_connection(conn: Any, *, write_in_app: InAppWriter) -> dict[str, int]:
    """Read pending rows, mark sent, and stamp meta_alerts.notified_at."""
    if not alert_dispatch_enabled():
        return {"sent": 0, "skipped": 1}
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT id::text, alert_id::text, channel, recipient, payload->>'text', attempts
            FROM notification_outbox
            WHERE status = 'pending'
            ORDER BY created_at
            """
        )
        pending = list(cur.fetchall())
    sent = 0
    for row_id, alert_id, channel, recipient, text, attempts in pending:
        if channel == "in_app_ops":
            write_in_app(recipient_id=recipient, title=(text or "")[:80], body=text or "", category="meta_alert")
        elif channel != "zalo":
            continue
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE notification_outbox
                SET status = 'sent', attempts = %s, sent_at = NOW(), last_error = NULL
                WHERE id = %s::uuid
                """,
                (int(attempts or 0) + 1, row_id),
            )
            if alert_id:
                cur.execute(
                    "UPDATE meta_alerts SET notified_at = NOW() WHERE id = %s::uuid",
                    (alert_id,),
                )
        sent += 1
    return {"sent": sent}


def write_verifier_result(conn: Any, *, tenant_id: str, report_kind: str, ok: bool, mismatches: list[str]) -> str:
    row_id = str(uuid.uuid4())
    with conn.cursor() as cur:
        cur.execute(
            VERIFIER_INSERT,
            (row_id, tenant_id, report_kind, ok, json.dumps(mismatches)),
        )
    return row_id


def utcnow() -> datetime:
    return datetime.now(timezone.utc)
