"""Signed identity between Nest and the GĐ3 internal API (D13). Same scheme as studio_signature.py with its own
version string, its own key and the request id inside the signed text, so a studio signature never opens a GĐ3 route
and a request id cannot be swapped after signing.

Key: PTT_META_GD3_API_SIGNING_KEY (proposal). No key configured means nothing is accepted.
"""
from __future__ import annotations

import hashlib
import hmac
import re
import time
from typing import Mapping

from ptt_meta.studio_signature import TENANT_WIDE_SCOPE, ReplayGuard, SignatureError, canonical_client_scope, signing_key

VERSION = "ptt-meta-gd3-api-v1"
KEY_ENV = "PTT_META_GD3_API_SIGNING_KEY"
HEADERS = {
    "tenant": "x-gd3-tenant",
    "client": "x-gd3-client",
    "client_scope": "x-gd3-client-scope",
    "actor": "x-gd3-actor",
    "kind": "x-gd3-kind",
    "request_id": "x-gd3-request-id",
    "timestamp": "x-gd3-timestamp",
    "nonce": "x-gd3-nonce",
    "signature": "x-gd3-signature",
}
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{8,64}$")

__all__ = ["HEADERS", "KEY_ENV", "REQUEST_ID_RE", "ReplayGuard", "SignatureError", "TENANT_WIDE_SCOPE", "VERSION",
           "canonical", "sign", "verify"]


def canonical(method: str, path: str, body: bytes, tenant: str, client: str, client_scope: str, actor: str, kind: str,
              request_id: str, timestamp: str, nonce: str) -> str:
    return "\n".join([
        VERSION,
        method.upper(),
        path,
        hashlib.sha256(body).hexdigest(),
        tenant,
        client,
        canonical_client_scope(client_scope),
        actor,
        kind,
        request_id,
        timestamp,
        nonce,
    ])


def sign(key: str, method: str, path: str, body: bytes, tenant: str, client: str, client_scope: str, actor: str,
         kind: str, request_id: str, timestamp: str, nonce: str) -> str:
    text = canonical(method, path, body, tenant, client, client_scope, actor, kind, request_id, timestamp, nonce)
    return hmac.new(signing_key(key).encode("utf-8"), text.encode("utf-8"), hashlib.sha256).hexdigest()


def verify(key: str | None, method: str, path: str, body: bytes, headers: Mapping[str, str], window: int,
           replay: ReplayGuard, now: float | None = None) -> dict[str, object]:
    """The signed identity or SignatureError. client_scope is "*" or a frozenset of client ids (possibly empty)."""
    secret = signing_key(key)
    if not secret:
        raise SignatureError("gd3_api_key_unset")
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
    expected = sign(secret, method, path, body, values["tenant"], values["client"], values["client_scope"],
                    values["actor"], values["kind"], values["request_id"], values["timestamp"], values["nonce"])
    if not hmac.compare_digest(expected, values["signature"]):
        raise SignatureError("signature_invalid")
    if not replay.check_and_add(values["nonce"], current, window):
        raise SignatureError("signature_replayed")
    if values["kind"] not in {"staff", "client"} or not values["tenant"] or not values["actor"]:
        raise SignatureError("signature_invalid")
    if not REQUEST_ID_RE.fullmatch(values["request_id"]):
        raise SignatureError("signature_invalid")
    scope_text = canonical_client_scope(values["client_scope"])
    scope: object = TENANT_WIDE_SCOPE if scope_text == TENANT_WIDE_SCOPE else frozenset(
        part for part in scope_text.split(",") if part)
    return {
        "tenant": values["tenant"],
        "client": values["client"],
        "client_scope": scope,
        "actor": values["actor"],
        "kind": values["kind"],
        "request_id": values["request_id"],
    }
