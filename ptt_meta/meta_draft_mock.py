"""GĐ3 D11: in-process fake for the draft create calls (campaign / ad set / ad / creative). Never opens a socket.

Used as the `transport` of a WriteQuotaGate (it takes a WriteRequest and answers a TransportResponse). It models:
- KILL_K0 (refuses before anything else);
- idempotent replay by meta_call_key (same request -> the first answer with replayed=True, nothing new created;
  other content -> 400 idempotency conflict, nothing created);
- injected faults per level: "timeout" (the object IS created, then TimeoutError: outcome unknown), "5xx",
  "validation" (Meta 100), "returns_active" (Meta answers and stores ACTIVE: the read-back must catch it);
- read(object_id) for the read-back.
It stores the status it is given and does not enforce PAUSED itself: that is the gateway's job. The write token
is only noted as seen (bind_token), never stored.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import kill_k0_engaged
from ptt_meta.meta_write_mock import MetaWriteResult

Clock = Callable[[], datetime]
FAULT_NAMES = frozenset({"timeout", "5xx", "validation", "returns_active"})
_PREFIX = {"campaign": "cmp_fake", "adset": "as_fake", "ad": "ad_fake", "creative": "cr_fake"}


def _plain(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return "sha256:" + hashlib.sha256(bytes(value)).hexdigest()
    return str(value)


def payload_fingerprint(field_name: str, ad_account_id: str, value: Any) -> str:
    return json.dumps({"field": field_name, "account": ad_account_id, "value": value}, sort_keys=True,
                      separators=(",", ":"), default=_plain)


@dataclass
class MetaDraftMock:
    clock: Clock
    kill_k0: Callable[[], bool] = kill_k0_engaged
    draft_fake: bool = True
    objects: dict[str, dict[str, Any]] = field(default_factory=dict)
    calls: list[tuple[str, str]] = field(default_factory=list)
    token_seen: bool = False
    id_prefix: str = ""
    _answers: dict[str, tuple[str, Any]] = field(default_factory=dict)
    _faults: dict[str, list[str]] = field(default_factory=dict)
    _seq: int = 0

    def bind_token(self, token: str) -> None:
        self.token_seen = bool(token)

    def inject_fault(self, level: str, name: str, times: int = 1) -> None:
        if name not in FAULT_NAMES:
            raise ValueError(f"unknown fault {name!r}")
        self._faults.setdefault(level, []).extend([name] * times)

    def created(self, level: str | None = None) -> list[dict[str, Any]]:
        return [o for o in self.objects.values() if level is None or o["level"] == level]

    def read(self, object_id: str | None) -> dict[str, Any] | None:
        obj = self.objects.get(str(object_id or ""))
        if obj is None:
            return None
        return {"id": obj["id"], "status": obj.get("status"), "effective_status": obj.get("status")}

    def __call__(self, req: Any) -> Any:
        from ptt_meta.write_gateway import TransportResponse

        if self.kill_k0():
            return MetaWriteResult(False, "E_KILL_K0", False)
        self.calls.append((req.meta_call_key, req.field))
        fp = payload_fingerprint(req.field, req.ad_account_id, req.value)
        if req.meta_call_key in self._answers:
            first_fp, answer = self._answers[req.meta_call_key]
            if first_fp != fp:
                return TransportResponse(400, {"error": {"code": 100, "message": "idempotency conflict"}})
            if isinstance(answer, TransportResponse) and answer.status == 200:
                return TransportResponse(200, {**dict(answer.body), "replayed": True})
            return answer
        level = str(req.field).removeprefix("create_")
        if level not in _PREFIX:
            return TransportResponse(400, {"error": {"code": 100, "message": "unsupported create"}})
        pending = self._faults.get(level) or []
        fault = pending.pop(0) if pending else None
        if fault == "5xx":
            answer = TransportResponse(500, {"error": {"message": "server error"}})
            self._answers[req.meta_call_key] = (fp, answer)
            return answer
        if fault == "validation":
            answer = TransportResponse(400, {"error": {"code": 100, "message": "Invalid parameter"}})
            self._answers[req.meta_call_key] = (fp, answer)
            return answer
        self._seq += 1
        object_id = f"{_PREFIX[level]}_{self.id_prefix}{self._seq}"
        value = req.value if isinstance(req.value, Mapping) else {}
        status = "ACTIVE" if fault == "returns_active" else value.get("status")
        obj: dict[str, Any] = {"id": object_id, "level": level, "account": req.ad_account_id, "status": status,
                               "name": value.get("name"), "parent": value.get("campaign_id") or value.get("adset_id")}
        body: dict[str, Any] = {"id": object_id}
        if level == "creative":
            digest = str(value.get("file_sha256") or "")
            body.update({"creative_id": object_id, "image_hash": f"fakehash_{digest[:16]}"})
            obj["image_hash"] = body["image_hash"]
        else:
            body["status"] = status
        self.objects[object_id] = obj
        answer = TransportResponse(200, body)
        self._answers[req.meta_call_key] = (fp, answer)
        if fault == "timeout":
            raise TimeoutError("fake timeout after create")
        return answer
