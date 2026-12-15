"""Resolve Meta access tokens from channel account vault (Phase 2 M1/M2)."""
from __future__ import annotations

import json
import logging
import os
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit

logger = logging.getLogger(__name__)

STRICT_FLAG = "PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED"
RAW_TOKEN_COUNT_SQL = """
SELECT COUNT(*)::int
FROM client_channel_accounts
WHERE channel = 'meta'
  AND jsonb_typeof(meta) = 'object'
  AND COALESCE(meta->>'access_token', '') <> ''
"""


class StrictTokenVaultError(Exception):
    """Refusal under the strict vault flag. The message is an error code, never a token."""

    def __init__(self, code: str) -> None:
        safe = code if code in {"encrypted_token_required", "encrypted_token_undecryptable"} else "encrypted_token_required"
        super().__init__(safe)
        self.code = safe


def strict_token_vault_enabled() -> bool:
    return flag_enabled(STRICT_FLAG)


def _reject_unencrypted(code: str) -> None:
    record_audit(
        AuditEvent(
            action="token_vault.strict_reject",
            actor="token_vault",
            object_ref="meta_channel_account",
            after={"error": code},
        )
    )
    logger.warning("strict token vault rejected: %s", code)
    raise StrictTokenVaultError(code)


def resolve_meta_access_token(account: dict[str, Any]) -> str | None:
    """
    Token resolution order when the strict flag is off:
    1. access_token_encrypted (AES-GCM vault)
    2. credential_ref env var name
    3. PTT_META_ACCESS_TOKEN (dev / single-account pilot)
    4. meta.access_token in account JSONB (staging only)

    When PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED is on, only step 1 is used.
    Steps 2–4 are refused with StrictTokenVaultError. The error code does not
    contain the token.
    """
    strict = strict_token_vault_enabled()
    enc = account.get("access_token_encrypted")
    if enc:
        from ptt_meta.token_crypto import decrypt_token

        tok = decrypt_token(enc)
        if tok:
            return tok
        if strict:
            _reject_unencrypted("encrypted_token_undecryptable")
    elif strict:
        _reject_unencrypted("encrypted_token_required")

    ref = str(account.get("credential_ref") or "").strip()
    if ref:
        tok = os.environ.get(ref)
        if tok:
            return tok.strip()

    global_tok = (os.environ.get("PTT_META_ACCESS_TOKEN") or os.environ.get("META_ACCESS_TOKEN") or "").strip()
    if global_tok:
        return global_tok

    meta = account.get("meta") or {}
    if isinstance(meta, str):
        try:
            meta = json.loads(meta)
        except json.JSONDecodeError:
            meta = {}
    tok = str(meta.get("access_token") or "").strip()
    return tok or None


def count_raw_meta_access_tokens(cursor: Any) -> int:
    """Read-only count of Meta rows whose JSONB still has a raw access_token."""
    cursor.execute(RAW_TOKEN_COUNT_SQL)
    row = cursor.fetchone()
    if not row:
        return 0
    return int(row[0] or 0)


def format_raw_token_count(count: int) -> str:
    return f"raw_meta_access_token_rows={int(count)}"


def normalize_ad_account_id(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    if text.startswith("act_"):
        return text
    digits = "".join(ch for ch in text if ch.isdigit())
    return f"act_{digits}" if digits else text
