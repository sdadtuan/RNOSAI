"""Resolve Meta access tokens from channel account vault (Phase 2 M1/M2)."""
from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import Any, Mapping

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


def resolve_meta_access_token(account: dict[str, Any], *, purpose: str | None = None, actor: str | None = None,
                              environ: Mapping[str, str] | None = None) -> str | None:
    """The D8 resolution below while PTT_META_AGENT_TOKEN_ROTATION_ENABLED is off (purpose / actor unused). With
    the D9 flag on: resolve_meta_access_token_detail plus one token_vault.decrypt audit event per call."""
    from ptt_meta.token_crypto import rotation_enabled

    if not rotation_enabled(environ):
        return _resolve_d8(account)
    found = resolve_meta_access_token_detail(account, purpose=purpose, actor=actor, environ=environ)
    return found.token


def _resolve_d8(account: dict[str, Any]) -> str | None:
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


# --- GĐ3 D9: decrypt log, no raw fallback in production, read / write tokens --------------------------------------

# Deployment name, first one set wins (proposal). Anything not explicitly non-production counts as production
# (fail closed), including nothing set.
DEPLOY_ENV_VARS = ("PTT_ENV", "SENTRY_ENVIRONMENT", "NODE_ENV")
NON_PRODUCTION = frozenset({"development", "dev", "local", "test", "testing", "staging", "stage"})
PRODUCTION_CODES = ("raw_token_refused_in_production", "encrypted_token_undecryptable", "encrypted_token_required")
WRITE_SCOPE = "ads_management"
READ_SCOPE = "ads_read"
SCOPE_WRITE_CAPABLE = "write_capable"
SCOPE_READ_ONLY = "read_only"
SCOPE_UNKNOWN = "unknown"
WRITE_TOKEN_CODES = ("token_rotation_disabled", "write_not_enabled_for_account", "token_not_write_capable",
                     "token_missing")


class ProductionTokenVaultError(StrictTokenVaultError):
    """Refusal by the D9 production rule. The message is an error code, never a token."""

    def __init__(self, code: str) -> None:
        safe = code if code in PRODUCTION_CODES else "raw_token_refused_in_production"
        Exception.__init__(self, safe)
        self.code = safe


class WriteTokenError(Exception):
    def __init__(self, code: str) -> None:
        safe = code if code in WRITE_TOKEN_CODES else "token_not_write_capable"
        super().__init__(safe)
        self.code = safe


@dataclass(frozen=True)
class TokenResolution:
    token: str | None
    source: str | None  # encrypted / credential_ref / global_env / jsonb
    key_id: str | None
    result: str  # present / missing / undecryptable / unknown_key_id / refused

    def __repr__(self) -> str:
        return f"TokenResolution(source={self.source!r}, key_id={self.key_id!r}, result={self.result!r})"

    __str__ = __repr__


def deployment_environment(environ: Mapping[str, str] | None = None) -> str:
    env = os.environ if environ is None else environ
    for name in DEPLOY_ENV_VARS:
        value = (env.get(name) or "").strip().lower()
        if value:
            return value
    return ""


def is_production(environ: Mapping[str, str] | None = None) -> bool:
    return deployment_environment(environ) not in NON_PRODUCTION


def _raw_jsonb_token(account: Mapping[str, Any]) -> str:
    meta = account.get("meta") or {}
    if isinstance(meta, str):
        try:
            meta = json.loads(meta)
        except json.JSONDecodeError:
            meta = {}
    return str(meta.get("access_token") or "").strip() if isinstance(meta, Mapping) else ""


def log_decrypt(account: Mapping[str, Any], *, actor: str | None, purpose: str | None, found: TokenResolution,
                action: str = "token_vault.decrypt", extra: Mapping[str, Any] | None = None) -> None:
    """FR-9.16 / NFR-S.2: who (actor + process), which ad account, tenant, purpose, key_id, result. Never the token,
    the key or the blob. meta_agent_audit_log needs a tenant: without one the event only reaches the default sink
    and this log line."""
    ad_account = normalize_ad_account_id(str(account.get("external_account_id") or ""))
    raw_tenant = account.get("tenant_id")
    tenant = str(raw_tenant).strip() if raw_tenant else None
    after = {"purpose": purpose or "unspecified", "key_id": found.key_id, "result": found.result,
             "source": found.source, "process": os.getpid(), **dict(extra or {})}
    record_audit(AuditEvent(action=action, actor=actor or "token_vault", object_ref=ad_account or "meta_channel_account",
                            tenant_id=tenant, after=after))
    if tenant is None:
        logger.info("token decrypt: actor=%s ad_account=%s purpose=%s key_id=%s result=%s",
                    actor or "token_vault", ad_account or "-", after["purpose"], found.key_id, found.result)


def log_channel_decrypt(channel: str, *, blob: Any, token: str | None, tenant_id: Any = None,
                        account_ref: Any = None, actor: str | None = None, purpose: str | None = None,
                        environ: Mapping[str, str] | None = None) -> None:
    """Review D9 Q6: the token_vault.decrypt event for the other channels' decrypt calls (Zalo, Google, ESP, GSC,
    GA4), with the D9 flag on only. Same fields as log_decrypt plus `channel`; never the token, the key or the blob.
    A failure here is swallowed: logging never stops a decryption."""
    try:
        from ptt_meta.token_crypto import blob_key_id, rotation_enabled

        if not rotation_enabled(environ):
            return
        try:
            key_id = blob_key_id(blob) if isinstance(blob, (bytes, bytearray, memoryview)) else None
        except Exception:
            key_id = None
        if not tenant_id:
            from ptt_meta.tenant_scope import current_tenant_id

            tenant_id = current_tenant_id()
        tenant = str(tenant_id).strip() if tenant_id else None
        ref = str(account_ref).strip() if account_ref not in (None, "") else None
        found = TokenResolution(None, "encrypted", key_id, "present" if token else "undecryptable")
        after = {"channel": channel, "purpose": purpose or "unspecified", "key_id": found.key_id,
                 "result": found.result, "source": found.source, "process": os.getpid()}
        record_audit(AuditEvent(action="token_vault.decrypt", actor=actor or "token_vault",
                                object_ref=ref or f"{channel}_channel_account", tenant_id=tenant or None, after=after))
        if tenant is None:
            logger.info("token decrypt: channel=%s actor=%s account=%s purpose=%s key_id=%s result=%s", channel,
                        actor or "token_vault", ref or "-", after["purpose"], key_id, found.result)
    except Exception as exc:
        logger.debug("token decrypt log failed: %s", exc.__class__.__name__)


def resolve_meta_access_token_detail(account: dict[str, Any], *, purpose: str | None = None, actor: str | None = None,
                                     environ: Mapping[str, str] | None = None, audit: bool = True) -> TokenResolution:
    """D9 resolution (flag on). Same order as D8, never looser:
    - the strict vault flag (B2) keeps its meaning: encrypted token only;
    - production (is_production): no meta.access_token JSONB, and an account holding access_token_encrypted never
      falls back to credential_ref / the global env token when it does not decrypt;
    - elsewhere: the D8 fallbacks.
    A refusal is audited (result refused) and raised with an error code only."""
    from ptt_meta.token_crypto import decrypt_token_versioned

    env = os.environ if environ is None else environ
    strict = flag_enabled(STRICT_FLAG, environ)
    production = is_production(environ)

    def done(found: TokenResolution) -> TokenResolution:
        if audit:
            log_decrypt(account, actor=actor, purpose=purpose, found=found)
        return found

    def refuse(error: StrictTokenVaultError, key_id: str | None = None) -> None:
        done(TokenResolution(None, "encrypted" if account.get("access_token_encrypted") else None, key_id, "refused"))
        record_audit(AuditEvent(action="token_vault.production_reject" if isinstance(error, ProductionTokenVaultError)
                                else "token_vault.strict_reject", actor="token_vault",
                                object_ref="meta_channel_account", tenant_id=_tenant(account),
                                after={"error": error.code}))
        logger.warning("token vault rejected: %s", error.code)
        raise error

    enc = account.get("access_token_encrypted")
    if enc:
        dec = decrypt_token_versioned(enc, environ=environ)
        if dec.token:
            return done(TokenResolution(dec.token, "encrypted", dec.key_id, "present"))
        if strict:
            refuse(StrictTokenVaultError("encrypted_token_undecryptable"), dec.key_id)
        if production:
            refuse(ProductionTokenVaultError("encrypted_token_undecryptable"), dec.key_id)
    elif strict:
        refuse(StrictTokenVaultError("encrypted_token_required"))

    ref = str(account.get("credential_ref") or "").strip()
    if ref:
        tok = (env.get(ref) or "").strip()
        if tok:
            return done(TokenResolution(tok, "credential_ref", None, "present"))
    global_tok = (env.get("PTT_META_ACCESS_TOKEN") or env.get("META_ACCESS_TOKEN") or "").strip()
    if global_tok:
        return done(TokenResolution(global_tok, "global_env", None, "present"))
    raw = _raw_jsonb_token(account)
    if raw and production:
        refuse(ProductionTokenVaultError("raw_token_refused_in_production"))
    if raw:
        return done(TokenResolution(raw, "jsonb", None, "present"))
    return done(TokenResolution(None, None, None, "missing"))


def _tenant(account: Mapping[str, Any]) -> str | None:
    raw = account.get("tenant_id")
    return str(raw).strip() if raw else None


def classify_token_scopes(scopes: Any) -> str:
    """FR-9.17 from client_channel_accounts.token_scopes: ads_management -> write_capable; ads_read only ->
    read_only; empty / unknown -> unknown, which never counts as write-capable."""
    if isinstance(scopes, str):
        scopes = [s for s in scopes.strip("{}").replace(" ", "").split(",") if s]
    values = {str(s).strip().lower() for s in (scopes or []) if str(s).strip()}
    if WRITE_SCOPE in values:
        return SCOPE_WRITE_CAPABLE
    if READ_SCOPE in values:
        return SCOPE_READ_ONLY
    return SCOPE_UNKNOWN


def write_enabled_for_account(account: Mapping[str, Any], environ: Mapping[str, str] | None = None) -> bool:
    """Writing is on for this account under the existing pilot gate: PTT_META_CAMPAIGN_WRITE_PILOT on and, when the
    list is set, the client in PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS (stub mode needs no token)."""
    env = os.environ if environ is None else environ
    if (env.get("PTT_META_CAMPAIGN_WRITE_PILOT") or "0").strip().lower() not in {"1", "true", "yes", "on"}:
        return False
    clients = {c.strip() for c in (env.get("PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS") or "").split(",") if c.strip()}
    return not clients or str(account.get("client_id") or "").strip() in clients


def resolve_meta_write_token(account: dict[str, Any], *, purpose: str = "write", actor: str | None = None,
                             environ: Mapping[str, str] | None = None) -> str:
    """The token for a write (FR-9.17): only a write-capable token (ads_management) of an account where writing is
    enabled; otherwise WriteTokenError with a code. Reads keep resolve_meta_access_token and never need it."""
    from ptt_meta.token_crypto import rotation_enabled

    if not rotation_enabled(environ):
        raise WriteTokenError("token_rotation_disabled")
    if not write_enabled_for_account(account, environ):
        raise WriteTokenError("write_not_enabled_for_account")
    if classify_token_scopes(account.get("token_scopes")) != SCOPE_WRITE_CAPABLE:
        raise WriteTokenError("token_not_write_capable")
    found = resolve_meta_access_token_detail(account, purpose=purpose, actor=actor, environ=environ)
    if not found.token:
        raise WriteTokenError("token_missing")
    return found.token
