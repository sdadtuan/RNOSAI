"""Signed asset URLs. No fallback key. Compare in constant time."""

from __future__ import annotations

import hashlib
import hmac
import os
import time
from typing import Mapping

KEY_ENV = "PTT_META_ASSET_URL_SIGNING_KEY"
DEFAULT_TTL = 900
MAX_TTL = 3600


def signing_key(environ: Mapping[str, str] | None = None) -> str | None:
    source = os.environ if environ is None else environ
    key = (source.get(KEY_ENV) or "").strip()
    if len(key) < 32:
        return None
    return key


def canonical(tenant_id: str, client_id: str, asset_id: str, exp: int) -> str:
    return f"content-asset-v1\n{tenant_id.lower()}\n{client_id.lower()}\n{asset_id.lower()}\n{int(exp)}"


def sign_asset(tenant_id: str, client_id: str, asset_id: str, *, ttl: int = DEFAULT_TTL,
               now: int | None = None, environ: Mapping[str, str] | None = None) -> dict[str, str | int]:
    key = signing_key(environ)
    if key is None:
        raise ValueError("asset_signing_key_unset")
    ttl = DEFAULT_TTL if ttl <= 0 else min(int(ttl), MAX_TTL)
    exp = int(time.time() if now is None else now) + ttl
    sig = hmac.new(key.encode("utf-8"), canonical(tenant_id, client_id, asset_id, exp).encode("utf-8"),
                   hashlib.sha256).hexdigest()
    return {"exp": exp, "sig": sig}


def verify_asset(tenant_id: str, client_id: str, asset_id: str, exp: int | str, sig: str,
                 *, now: int | None = None, environ: Mapping[str, str] | None = None) -> bool:
    key = signing_key(environ)
    if key is None or not sig:
        return False
    try:
        exp_i = int(exp)
    except (TypeError, ValueError):
        return False
    if exp_i < int(time.time() if now is None else now):
        return False
    expect = hmac.new(key.encode("utf-8"), canonical(tenant_id, client_id, asset_id, exp_i).encode("utf-8"),
                      hashlib.sha256).hexdigest()
    return hmac.compare_digest(expect, str(sig))
