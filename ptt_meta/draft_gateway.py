"""GĐ3 D11 B2: the create path for draft campaigns, behind PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED (default OFF).

Safety invariant of D11 (FR-10.1 "always PAUSED"): before any transport call the whole payload is scanned
recursively (nested objects, adsets[] / ads[] lists, a nested creative, JSON text inside strings, keys in any case,
status / configured_status / effective_status). Anything other than the exact string "PAUSED" anywhere is a hard
refusal (draft_status_not_paused): audited with tenant, actor, request_id and the field locations (never a token),
no transport call, no object. After the transport answers, the status is read back; a non-PAUSED answer is a
critical error (audit + breaker outcome), never a success.

Every create goes through WriteQuotaGate.write (K0 env -> write flag -> kill switch -> breaker -> 30 s -> quota ->
transport -> meta_api_calls when persisted -> breaker outcome). D11 accepts only the in-process fake (MetaDraftMock);
any other transport is refused, so there is no path to the real Graph API. No LLM, no network.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Mapping

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit

FLAG = "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED"
PAUSED = "PAUSED"
STATUS_KEYS = frozenset({"status", "configured_status", "effective_status"})
LEVELS = ("creative", "campaign", "adset", "ad")
OBJECT_LEVELS = frozenset({"campaign", "adset", "ad"})
MAX_DEPTH = 12

E_DRAFT_DISABLED = "draft_campaigns_disabled"
E_STATUS_NOT_PAUSED = "draft_status_not_paused"
E_READBACK_NOT_PAUSED = "draft_readback_not_paused"
E_TRANSPORT_NOT_ALLOWED = "write_transport_not_allowed"
E_LEVEL_INVALID = "draft_level_invalid"

_STATUS_TEXT = re.compile(r"""[\\"']*\s*(configured_|effective_)?status\s*[\\"']*\s*[:=]""", re.IGNORECASE)


class DraftGatewayError(Exception):
    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(message or code)
        self.code = code


def draft_campaigns_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def find_non_paused(payload: Any, path: str = "$", _depth: int = 0) -> list[str]:
    """Locations of every status-like field whose value is not exactly "PAUSED" (also unreadable JSON text that
    names a status field, and nesting deeper than MAX_DEPTH). Empty list: nothing to refuse."""
    if _depth > MAX_DEPTH:
        return [f"{path}<too_deep>"]
    found: list[str] = []
    if isinstance(payload, Mapping):
        for key, value in payload.items():
            name = str(key).strip().lower()
            where = f"{path}.{key}"
            if name in STATUS_KEYS and value != PAUSED:
                found.append(where)
            found.extend(find_non_paused(value, where, _depth + 1))
    elif isinstance(payload, (list, tuple)):
        for index, value in enumerate(payload):
            found.extend(find_non_paused(value, f"{path}[{index}]", _depth + 1))
    elif isinstance(payload, str):
        # A JSON text may decode to another JSON text (double / triple encoding): each layer is scanned again and
        # counts toward MAX_DEPTH.
        text = payload.strip()
        if text[:1] in ("{", "[", '"') or _STATUS_TEXT.search(text):
            try:
                parsed = json.loads(text)
            except ValueError:
                if _STATUS_TEXT.search(text):
                    found.append(f"{path}<unreadable_json>")
            else:
                found.extend(find_non_paused(parsed, f"{path}<json>", _depth + 1))
    return found


def missing_status(level: str, payload: Mapping[str, Any]) -> list[str]:
    """A campaign / ad set / ad must say PAUSED itself: a missing status would let Meta pick its default."""
    if level not in OBJECT_LEVELS:
        return []
    keys = {str(k).strip().lower() for k in payload}
    return [] if "status" in keys else ["$.status<missing>"]


@dataclass(frozen=True)
class DraftCallResult:
    ok: bool
    level: str
    meta_call_key: str
    status: str  # sent / refused / failed / unknown
    error: str | None = None
    object_id: str | None = None
    fields: tuple[str, ...] = ()
    extra: Mapping[str, Any] = field(default_factory=dict)
    replayed: bool = False

    def record(self) -> dict[str, Any]:
        out: dict[str, Any] = {"state": self.status, "meta_call_key": self.meta_call_key, "error": self.error}
        if self.object_id:
            out["object_id"] = self.object_id
        if self.fields:
            out["fields"] = list(self.fields)
        if self.replayed:
            out["replayed"] = True
        out.update({k: v for k, v in self.extra.items() if k in ("image_hash", "creative_id", "video_id")})
        return out


class DraftGateway:
    """The only way D11 sends a create: status scan, then WriteQuotaGate.write, then read back."""

    def __init__(self, gate: Any, *, environ: Mapping[str, str] | None = None,
                 audit_sink: AuditSink | None = None) -> None:
        transport = getattr(gate, "transport", None)
        if not getattr(transport, "draft_fake", False):
            raise DraftGatewayError(E_TRANSPORT_NOT_ALLOWED, "D11 creates only through the in-process MetaDraftMock")
        self.gate = gate
        self.transport = transport
        self.environ = environ
        self.audit_sink = audit_sink

    def bind_token(self, token: str) -> None:
        self.transport.bind_token(token)

    def refuse(self, *, tenant_id: str, actor: str, request_id: str | None, cr_id: str | None, level: str,
               meta_call_key: str, fields: list[str]) -> DraftCallResult:
        record_audit(AuditEvent(action="draft_gateway.refused", actor=actor, object_ref=cr_id or meta_call_key,
                                tenant_id=tenant_id,
                                after={"error": E_STATUS_NOT_PAUSED, "level": level, "fields": fields,
                                       "request_id": request_id, "meta_call_key": meta_call_key}), self.audit_sink)
        return DraftCallResult(False, level, meta_call_key, "refused", E_STATUS_NOT_PAUSED, fields=tuple(fields))

    def create(self, *, tenant_id: str, ad_account_id: str, client_id: str | None, level: str,
               payload: Mapping[str, Any], meta_call_key: str, actor: str, request_id: str | None = None,
               cr_id: str | None = None, campaign_id: str | None = None, source: str = "human") -> DraftCallResult:
        from ptt_meta.write_gateway import PRIORITY_APPROVED, WriteRequest

        if not draft_campaigns_enabled(self.environ):
            raise DraftGatewayError(E_DRAFT_DISABLED)
        if level not in LEVELS:
            raise DraftGatewayError(E_LEVEL_INVALID)
        fields = find_non_paused(payload) + missing_status(level, payload)
        if fields:
            return self.refuse(tenant_id=tenant_id, actor=actor, request_id=request_id, cr_id=cr_id, level=level,
                               meta_call_key=meta_call_key, fields=fields)
        outcome = self.gate.write(WriteRequest(
            tenant_id=tenant_id, ad_account_id=ad_account_id, object_id=f"draft:{meta_call_key}",
            field=f"create_{level}", value=dict(payload), meta_call_key=meta_call_key, priority=PRIORITY_APPROVED,
            source=source, action="create_draft", client_id=client_id, campaign_id=campaign_id, cr_id=cr_id))
        if not outcome.ok:
            return DraftCallResult(False, level, meta_call_key, outcome.status, outcome.error)
        body = dict(getattr(outcome.result, "body", None) or {})
        object_id = str(body.get("id") or "") or None
        replayed = bool(body.get("replayed"))
        if level in OBJECT_LEVELS:
            self.gate.record_read(tenant_id, ad_account_id)
            read = self.transport.read(object_id) if object_id else None
            seen = [str(body.get("status")), str((read or {}).get("status")),
                    str((read or {}).get("effective_status") or PAUSED)]
            if object_id is None or read is None or any(s != PAUSED for s in seen):
                self._critical(tenant_id=tenant_id, ad_account_id=ad_account_id, actor=actor, request_id=request_id,
                               cr_id=cr_id, level=level, meta_call_key=meta_call_key, object_id=object_id, seen=seen)
                return DraftCallResult(False, level, meta_call_key, "failed", E_READBACK_NOT_PAUSED, object_id)
        return DraftCallResult(True, level, meta_call_key, "sent", None, object_id, extra=body, replayed=replayed)

    def _critical(self, *, tenant_id: str, ad_account_id: str, actor: str, request_id: str | None, cr_id: str | None,
                  level: str, meta_call_key: str, object_id: str | None, seen: list[str]) -> None:
        from ptt_meta.circuit_breakers import breakers_enabled, record_write_outcome

        record_audit(AuditEvent(action="draft_gateway.readback_not_paused", actor=actor,
                                object_ref=cr_id or meta_call_key, tenant_id=tenant_id,
                                after={"error": E_READBACK_NOT_PAUSED, "level": level, "object_id": object_id,
                                       "statuses": seen, "request_id": request_id, "meta_call_key": meta_call_key,
                                       "severity": "critical"}), self.audit_sink)
        store = getattr(self.gate, "breaker_store", None)
        if store is not None and breakers_enabled(self.environ):
            record_write_outcome(store, tenant_id=tenant_id, ad_account_id=ad_account_id, ok=False,
                                 error_code=E_READBACK_NOT_PAUSED, now=self.gate.now(), environ=self.environ,
                                 audit_sink=self.audit_sink)
