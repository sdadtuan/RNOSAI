"""Verify the signed identity Nest puts on internal calls to the studio Flask.

Same canonical string as services/ptt-crm-api/src/meta-agent/meta-studio-signature.ts.
"""
from __future__ import annotations

import hashlib
import hmac
import time
from collections import OrderedDict
from typing import Mapping

VERSION = "ptt-meta-studio-v1"
HEADERS = {
    "tenant": "X-Studio-Tenant",
    "client": "X-Studio-Client",
    "actor": "X-Studio-Actor",
    "caps": "X-Studio-Caps",
    "kind": "X-Studio-Kind",
    "timestamp": "X-Studio-Timestamp",
    "nonce": "X-Studio-Nonce",
    "signature": "X-Studio-Signature",
}


class SignatureError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def canonical_caps(caps: str) -> str:
    return ",".join(sorted({part.strip() for part in caps.split(",") if part.strip()}))


def canonical(method: str, path: str, body: bytes, tenant: str, client: str, actor: str, caps: str, kind: str, timestamp: str, nonce: str) -> str:
    return "\n".join(
        [
            VERSION,
            method.upper(),
            path,
            hashlib.sha256(body).hexdigest(),
            tenant,
            client,
            actor,
            canonical_caps(caps),
            kind,
            timestamp,
            nonce,
        ]
    )


def sign(key: str, method: str, path: str, body: bytes, tenant: str, client: str, actor: str, caps: str, kind: str, timestamp: str, nonce: str) -> str:
    text = canonical(method, path, body, tenant, client, actor, caps, kind, timestamp, nonce)
    return hmac.new(key.encode("utf-8"), text.encode("utf-8"), hashlib.sha256).hexdigest()


class ReplayGuard:
    """Nonces already used inside the time window. One process, in memory."""

    def __init__(self, limit: int = 100000):
        self._seen: OrderedDict[str, float] = OrderedDict()
        self._limit = limit

    def check_and_add(self, nonce: str, now: float, window: int) -> bool:
        while self._seen:
            first, at = next(iter(self._seen.items()))
            if now - at <= window * 2 and len(self._seen) < self._limit:
                break
            self._seen.pop(first)
        if nonce in self._seen:
            return False
        self._seen[nonce] = now
        return True


def verify(
    key: str | None,
    method: str,
    path: str,
    body: bytes,
    headers: Mapping[str, str],
    window: int,
    replay: ReplayGuard,
    now: float | None = None,
) -> dict[str, object]:
    """Return the signed identity or raise SignatureError. No key configured means nothing is accepted."""
    if not key:
        raise SignatureError("studio_key_unset")
    values = {name: (headers.get(header) or "") for name, header in HEADERS.items()}
    if not values["signature"] or not values["timestamp"] or not values["nonce"]:
        raise SignatureError("signature_required")
    if any(ch in values[name] for name in values for ch in "\r\n"):
        raise SignatureError("signature_invalid")
    try:
        stamp = int(values["timestamp"])
    except ValueError as exc:
        raise SignatureError("signature_invalid") from exc
    current = time.time() if now is None else now
    if abs(current - stamp) > window:
        raise SignatureError("signature_expired")
    expected = sign(
        key,
        method,
        path,
        body,
        values["tenant"],
        values["client"],
        values["actor"],
        values["caps"],
        values["kind"],
        values["timestamp"],
        values["nonce"],
    )
    if not hmac.compare_digest(expected, values["signature"]):
        raise SignatureError("signature_invalid")
    if not replay.check_and_add(values["nonce"], current, window):
        raise SignatureError("signature_replayed")
    if values["kind"] not in {"staff", "client"} or not values["tenant"]:
        raise SignatureError("signature_invalid")
    return {
        "tenant": values["tenant"],
        "client": values["client"],
        "actor": values["actor"],
        "caps": {part for part in values["caps"].split(",") if part},
        "kind": values["kind"],
    }
