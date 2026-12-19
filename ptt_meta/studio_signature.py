"""Verify the signed identity Nest puts on internal calls to the studio Flask.

Same canonical string as services/ptt-crm-api/src/meta-agent/meta-studio-signature.ts.
"""
from __future__ import annotations

import hashlib
import hmac
import threading
import time
from collections import OrderedDict
from typing import Mapping

VERSION = "ptt-meta-studio-v2"
TENANT_WIDE_SCOPE = "*"
HEADERS = {
    "tenant": "X-Studio-Tenant",
    "client": "X-Studio-Client",
    "client_scope": "X-Studio-Client-Scope",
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


def signing_key(raw: str | None) -> str:
    """The key as both sides read it: trimmed; empty means unset."""
    return (raw or "").strip()


def _canonical_list(value: str) -> str:
    return ",".join(sorted({part.strip() for part in value.split(",") if part.strip()}))


def canonical_caps(caps: str) -> str:
    return _canonical_list(caps)


def canonical_client_scope(scope: str) -> str:
    if scope.strip() == TENANT_WIDE_SCOPE:
        return TENANT_WIDE_SCOPE
    if TENANT_WIDE_SCOPE in {part.strip() for part in scope.split(",")}:
        raise SignatureError("signature_invalid")
    return _canonical_list(scope)


def canonical(
    method: str,
    path: str,
    body: bytes,
    tenant: str,
    client: str,
    client_scope: str,
    actor: str,
    caps: str,
    kind: str,
    timestamp: str,
    nonce: str,
) -> str:
    return "\n".join(
        [
            VERSION,
            method.upper(),
            path,
            hashlib.sha256(body).hexdigest(),
            tenant,
            client,
            canonical_client_scope(client_scope),
            actor,
            canonical_caps(caps),
            kind,
            timestamp,
            nonce,
        ]
    )


def sign(
    key: str,
    method: str,
    path: str,
    body: bytes,
    tenant: str,
    client: str,
    client_scope: str,
    actor: str,
    caps: str,
    kind: str,
    timestamp: str,
    nonce: str,
) -> str:
    text = canonical(method, path, body, tenant, client, client_scope, actor, caps, kind, timestamp, nonce)
    return hmac.new(signing_key(key).encode("utf-8"), text.encode("utf-8"), hashlib.sha256).hexdigest()


class ReplayGuard:
    """Nonces already used inside the time window. One process, in memory, shared by its threads."""

    def __init__(self, limit: int = 100000):
        self._seen: OrderedDict[str, float] = OrderedDict()
        self._limit = limit
        self._lock = threading.Lock()

    def check_and_add(self, nonce: str, now: float, window: int) -> bool:
        with self._lock:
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
    """Return the signed identity or raise SignatureError. No key configured means nothing is accepted.

    client_scope is "*" (every client of the tenant) or a frozenset of client ids, possibly empty.
    """
    secret = signing_key(key)
    if not secret:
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
        secret,
        method,
        path,
        body,
        values["tenant"],
        values["client"],
        values["client_scope"],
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
    scope_text = canonical_client_scope(values["client_scope"])
    client_scope: object = TENANT_WIDE_SCOPE if scope_text == TENANT_WIDE_SCOPE else frozenset(part for part in scope_text.split(",") if part)
    return {
        "tenant": values["tenant"],
        "client": values["client"],
        "client_scope": client_scope,
        "actor": values["actor"],
        "caps": {part for part in values["caps"].split(",") if part},
        "kind": values["kind"],
    }
