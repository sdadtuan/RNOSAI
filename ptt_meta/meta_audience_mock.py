"""GĐ3 D12: in-process fake for audience creates (rule / lookalike / customer list). Never opens a socket.

Used as the `transport` of a WriteQuotaGate. Idempotent by meta_call_key (same payload -> the first answer with
replayed=True; other payload -> 400). It keeps only the audience type, the row count and a sha256 fingerprint of the
payload: never the hashed list itself, never a token (bind_token only notes that one was seen).
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import kill_k0_engaged
from ptt_meta.meta_write_mock import MetaWriteResult


def payload_digest(field_name: str, ad_account_id: str, value: Any) -> str:
    text = json.dumps({"field": field_name, "account": ad_account_id, "value": value}, sort_keys=True,
                      separators=(",", ":"), default=str)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


@dataclass
class MetaAudienceMock:
    kill_k0: Callable[[], bool] = kill_k0_engaged
    audience_fake: bool = True
    id_prefix: str = ""
    audiences: dict[str, dict[str, Any]] = field(default_factory=dict)
    calls: list[tuple[str, str, int]] = field(default_factory=list)
    token_seen: bool = False
    fail_next: str | None = None
    _answers: dict[str, tuple[str, Any]] = field(default_factory=dict)
    _seq: int = 0

    def bind_token(self, token: str) -> None:
        self.token_seen = bool(token)

    def __call__(self, req: Any) -> Any:
        from ptt_meta.write_gateway import TransportResponse

        if self.kill_k0():
            return MetaWriteResult(False, "E_KILL_K0", False)
        value = req.value if isinstance(req.value, Mapping) else {}
        rows = int(value.get("row_count") or 0)
        self.calls.append((req.meta_call_key, req.field, rows))
        digest = payload_digest(req.field, req.ad_account_id, req.value)
        if req.meta_call_key in self._answers:
            first, answer = self._answers[req.meta_call_key]
            if first != digest:
                return TransportResponse(400, {"error": {"code": 100, "message": "idempotency conflict"}})
            return TransportResponse(200, {**dict(answer.body), "replayed": True})
        if req.field != "create_audience":
            return TransportResponse(400, {"error": {"code": 100, "message": "unsupported create"}})
        if self.fail_next == "validation":
            self.fail_next = None
            return TransportResponse(400, {"error": {"code": 100, "message": "Invalid parameter"}})
        self._seq += 1
        audience_id = f"aud_fake_{self.id_prefix}{self._seq}"
        self.audiences[audience_id] = {"id": audience_id, "account": req.ad_account_id, "type": value.get("type"),
                                       "row_count": rows, "digest": digest}
        answer = TransportResponse(200, {"id": audience_id})
        self._answers[req.meta_call_key] = (digest, answer)
        return answer
