"""Append-only audit sink stub.

B4 replaces `NullAuditSink` with a writer for `meta_agent_audit_log`.
Until then, `record_audit` masks the event and hands it to the configured
sink. The default sink discards the event and does not log it.
"""
from __future__ import annotations

import json
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import Any, Iterator, Protocol

from ptt_meta.log_mask import mask_text, mask_value

_request_id: ContextVar[str | None] = ContextVar("ptt_meta_audit_request_id", default=None)


@contextmanager
def audit_request(request_id: str | None) -> Iterator[None]:
    """Events recorded inside the block without a request id get this one (D13 API requests)."""
    token = _request_id.set(request_id or None)
    try:
        yield
    finally:
        _request_id.reset(token)


@dataclass(frozen=True)
class AuditEvent:
    action: str
    actor: str
    object_ref: str
    tenant_id: str | None = None
    before: dict[str, Any] | None = None
    after: dict[str, Any] | None = None
    request_id: str | None = None

    def __str__(self) -> str:
        return json.dumps(event_payload(mask_audit_event(self)), ensure_ascii=False, default=str)

    def __repr__(self) -> str:
        return f"AuditEvent({self})"


class AuditSink(Protocol):
    def record(self, event: AuditEvent) -> None:
        """Accept an already masked event."""


class NullAuditSink:
    """Default sink until B4. Discards the event."""

    def record(self, event: AuditEvent) -> None:
        del event


class ListAuditSink:
    """In-memory sink for tests. Stores the event it is given."""

    def __init__(self) -> None:
        self.events: list[AuditEvent] = []

    def record(self, event: AuditEvent) -> None:
        self.events.append(event)


_sink: AuditSink = NullAuditSink()


def get_audit_sink() -> AuditSink:
    return _sink


def set_audit_sink(sink: AuditSink) -> None:
    global _sink
    _sink = sink


def event_payload(event: AuditEvent) -> dict[str, Any]:
    return {
        "tenant_id": event.tenant_id,
        "actor": event.actor,
        "action": event.action,
        "object_ref": event.object_ref,
        "before": event.before,
        "after": event.after,
        "request_id": event.request_id,
    }


def mask_audit_event(event: AuditEvent) -> AuditEvent:
    before = event.before
    after = event.after
    return AuditEvent(
        action=mask_text(event.action),
        actor=mask_text(event.actor),
        object_ref=mask_text(event.object_ref),
        tenant_id=None if event.tenant_id is None else mask_text(event.tenant_id),
        before=None if before is None else mask_value(before),
        after=None if after is None else mask_value(after),
        request_id=None if event.request_id is None else mask_text(event.request_id),
    )


def record_audit(event: AuditEvent, sink: AuditSink | None = None) -> AuditEvent:
    """Mask `event` and pass the copy to the sink. Returns the masked copy.

    The default sink stays the B0 stub until PTT_META_AGENT_AUDIT_LOG_ENABLED is on.
    A sink passed by the caller, including the test list sink, is left as-is.
    """
    current = _request_id.get()
    if current and event.request_id is None:
        event = replace(event, request_id=current)
    masked = mask_audit_event(event)
    target = _sink if sink is None else sink
    if sink is None and isinstance(target, NullAuditSink):
        from ptt_meta.audit_log import PgAuditSink, audit_log_enabled

        if audit_log_enabled():
            target = PgAuditSink()
    target.record(masked)
    return masked
