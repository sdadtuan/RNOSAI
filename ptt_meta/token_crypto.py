"""AES-GCM token vault (Phase 2 M1) — key from PTT_TOKEN_VAULT_KEY.

GĐ3 D9 (FR-9.13), only when PTT_META_AGENT_TOKEN_ROTATION_ENABLED is on AND a key ring is configured:
- key ring (proposal): PTT_TOKEN_VAULT_KEYS = "key_id:key,key_id:key" and PTT_TOKEN_VAULT_ACTIVE_KEY_ID. The key
  PTT_TOKEN_VAULT_KEY keeps key_id "legacy". Where the keys live (cloud KMS, key file on the VPS) is not decided here.
- versioned blob (proposal): ENVELOPE_MAGIC || len(key_id) || key_id || nonce || ciphertext+tag, the header being
  the AES-GCM associated data. A blob without the header is a legacy blob (nonce || ciphertext+tag).
- encrypt_token never writes the envelope: only encrypt_token_versioned does (re-encrypt job), and an active key_id
  "legacy" writes the legacy format again (way back before turning the flag off).
With the flag off, or no key ring, encrypt_token / decrypt_token behave exactly as before.
"""
from __future__ import annotations

import base64
import hashlib
import logging
import os
import re
from dataclasses import dataclass
from typing import Mapping

logger = logging.getLogger(__name__)

_NONCE_LEN = 12
_KEY_LEN = 32
_TAG_LEN = 16

ROTATION_FLAG = "PTT_META_AGENT_TOKEN_ROTATION_ENABLED"
KEYS_ENV = "PTT_TOKEN_VAULT_KEYS"
ACTIVE_KEY_ENV = "PTT_TOKEN_VAULT_ACTIVE_KEY_ID"
LEGACY_KEY_ID = "legacy"
ENVELOPE_MAGIC = b"PTV\x01"
_KEY_ID = re.compile(r"^[A-Za-z0-9_.-]{1,32}$")

RESULT_PRESENT = "present"
RESULT_MISSING = "missing"
RESULT_UNDECRYPTABLE = "undecryptable"
RESULT_UNKNOWN_KEY = "unknown_key_id"


class TokenVaultError(Exception):
    pass


def vault_configured() -> bool:
    return bool((os.environ.get("PTT_TOKEN_VAULT_KEY") or "").strip())


def _key_from_raw(raw: str) -> bytes:
    try:
        padded = raw + "=" * (-len(raw) % 4)
        key = base64.urlsafe_b64decode(padded.encode("ascii"))
        if len(key) == _KEY_LEN:
            return key
    except Exception:
        pass
    return hashlib.sha256(raw.encode("utf-8")).digest()


def _derive_key() -> bytes:
    raw = (os.environ.get("PTT_TOKEN_VAULT_KEY") or "").strip()
    if not raw:
        raise TokenVaultError("PTT_TOKEN_VAULT_KEY chưa cấu hình")
    return _key_from_raw(raw)


def encrypt_token(plaintext: str) -> bytes:
    text = str(plaintext or "").strip()
    if not text:
        raise TokenVaultError("Token rỗng")
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError as exc:
        raise TokenVaultError(
            "Cần package cryptography — pip install cryptography"
        ) from exc
    key = _derive_key()
    nonce = os.urandom(_NONCE_LEN)
    ct = AESGCM(key).encrypt(nonce, text.encode("utf-8"), None)
    return nonce + ct


def decrypt_token(blob: bytes | memoryview | None) -> str | None:
    ring = _active_ring()
    if ring is not None:
        return decrypt_token_versioned(blob, ring).token
    if not blob:
        return None
    data = bytes(blob)
    if len(data) <= _NONCE_LEN:
        return None
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        logger.warning("cryptography missing — cannot decrypt vault token")
        return None
    try:
        key = _derive_key()
        plain = AESGCM(key).decrypt(data[:_NONCE_LEN], data[_NONCE_LEN:], None)
        return plain.decode("utf-8")
    except Exception as exc:
        # The exception class only: a message could quote bytes of the blob.
        logger.warning("token vault decrypt failed: %s", exc.__class__.__name__)
        return None


# --- GĐ3 D9: key ring and versioned blobs -----------------------------------------------------------------------


def rotation_enabled(environ: Mapping[str, str] | None = None) -> bool:
    from ptt_meta.agent_flags import flag_enabled

    return flag_enabled(ROTATION_FLAG, environ)


@dataclass(frozen=True)
class KeyRing:
    keys: Mapping[str, bytes]
    active: str

    def __repr__(self) -> str:
        return f"KeyRing(key_ids={sorted(self.keys)}, active={self.active!r})"

    __str__ = __repr__


def load_key_ring(environ: Mapping[str, str] | None = None) -> KeyRing | None:
    """The key ring, or None when the D9 flag is off or PTT_TOKEN_VAULT_KEYS is not set (D8 behaviour). A malformed
    ring raises TokenVaultError with an error code only (key_ring_invalid / active_key_id_invalid)."""
    if not rotation_enabled(environ):
        return None
    env = os.environ if environ is None else environ
    raw = (env.get(KEYS_ENV) or "").strip()
    if not raw:
        return None
    keys: dict[str, bytes] = {}
    legacy = (env.get("PTT_TOKEN_VAULT_KEY") or "").strip()
    if legacy:
        keys[LEGACY_KEY_ID] = _key_from_raw(legacy)
    for part in raw.split(","):
        key_id, sep, value = part.strip().partition(":")
        key_id, value = key_id.strip(), value.strip()
        if not sep or not value or not _KEY_ID.fullmatch(key_id) or key_id == LEGACY_KEY_ID or key_id in keys:
            raise TokenVaultError("key_ring_invalid")
        keys[key_id] = _key_from_raw(value)
    active = (env.get(ACTIVE_KEY_ENV) or "").strip()
    if active not in keys:
        raise TokenVaultError("active_key_id_invalid")
    return KeyRing(keys, active)


def _active_ring(environ: Mapping[str, str] | None = None) -> KeyRing | None:
    try:
        return load_key_ring(environ)
    except TokenVaultError as exc:
        logger.warning("token vault key ring refused: %s", exc)
        return KeyRing({}, "")  # fail closed: nothing decrypts with a broken ring


def _header(key_id: str) -> bytes:
    encoded = key_id.encode("ascii")
    return ENVELOPE_MAGIC + bytes([len(encoded)]) + encoded


def parse_envelope(data: bytes) -> tuple[str, bytes, bytes] | None:
    """(key_id, header, nonce || ciphertext+tag) of a versioned blob, else None."""
    if not data.startswith(ENVELOPE_MAGIC) or len(data) <= len(ENVELOPE_MAGIC):
        return None
    size = data[len(ENVELOPE_MAGIC)]
    start = len(ENVELOPE_MAGIC) + 1
    raw_id = data[start:start + size]
    if size == 0 or len(raw_id) != size:
        return None
    try:
        key_id = raw_id.decode("ascii")
    except UnicodeDecodeError:
        return None
    rest = data[start + size:]
    if not _KEY_ID.fullmatch(key_id) or key_id == LEGACY_KEY_ID or len(rest) <= _NONCE_LEN + _TAG_LEN:
        return None
    return key_id, data[:start + size], rest


def blob_key_id(blob: bytes | memoryview | None) -> str | None:
    """key_id a blob was written with: the envelope key_id, LEGACY_KEY_ID for a blob without one, None if empty."""
    if not blob:
        return None
    parsed = parse_envelope(bytes(blob))
    return parsed[0] if parsed else LEGACY_KEY_ID


@dataclass(frozen=True)
class Decrypted:
    token: str | None
    key_id: str | None
    result: str  # present / missing / undecryptable / unknown_key_id

    def __repr__(self) -> str:
        return f"Decrypted(key_id={self.key_id!r}, result={self.result!r})"

    __str__ = __repr__


def _open(key: bytes, data: bytes, aad: bytes | None) -> str | None:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if len(data) <= _NONCE_LEN:
        return None
    try:
        return AESGCM(key).decrypt(data[:_NONCE_LEN], data[_NONCE_LEN:], aad).decode("utf-8")
    except Exception:
        return None


def _legacy_key(ring: KeyRing | None, environ: Mapping[str, str] | None = None) -> bytes | None:
    if ring is not None:
        return ring.keys.get(LEGACY_KEY_ID)
    env = os.environ if environ is None else environ
    raw = (env.get("PTT_TOKEN_VAULT_KEY") or "").strip()
    return _key_from_raw(raw) if raw else None


def decrypt_token_versioned(blob: bytes | memoryview | None, ring: KeyRing | None = None, *,
                            environ: Mapping[str, str] | None = None) -> Decrypted:
    """Decrypt by key_id: the envelope's key from the ring, the legacy key for a blob without an envelope. A key_id
    the ring does not hold -> unknown_key_id; the other keys are never tried. A legacy blob whose random nonce
    happens to start like an envelope is still opened with the legacy key (the GCM tag decides)."""
    if not blob:
        return Decrypted(None, None, RESULT_MISSING)
    if ring is None:
        ring = _active_ring(environ)
    data = bytes(blob)
    parsed = parse_envelope(data)
    legacy = _legacy_key(ring, environ)
    if parsed is not None:
        key_id, header, rest = parsed
        key = ring.keys.get(key_id) if ring is not None else None
        token = _open(key, rest, header) if key is not None else None
        if token:
            return Decrypted(token, key_id, RESULT_PRESENT)
        token = _open(legacy, data, None) if legacy is not None else None
        if token:
            return Decrypted(token, LEGACY_KEY_ID, RESULT_PRESENT)
        code = RESULT_UNKNOWN_KEY if key is None else RESULT_UNDECRYPTABLE
        logger.warning("token vault decrypt failed: %s", code)
        return Decrypted(None, key_id, code)
    token = _open(legacy, data, None) if legacy is not None else None
    if token:
        return Decrypted(token, LEGACY_KEY_ID, RESULT_PRESENT)
    code = RESULT_UNKNOWN_KEY if legacy is None else RESULT_UNDECRYPTABLE
    logger.warning("token vault decrypt failed: %s", code)
    return Decrypted(None, LEGACY_KEY_ID, code)


def encrypt_token_versioned(plaintext: str, ring: KeyRing | None = None, *,
                            environ: Mapping[str, str] | None = None) -> bytes:
    """Encrypt with the active key and record its key_id in the blob. Without a ring (flag off / not configured)
    this is encrypt_token; an active key_id "legacy" writes the legacy format."""
    if ring is None:
        ring = load_key_ring(environ)
    if ring is None:
        return encrypt_token(plaintext)
    text = str(plaintext or "").strip()
    if not text:
        raise TokenVaultError("Token rỗng")
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    key = ring.keys.get(ring.active)
    if key is None:
        raise TokenVaultError("active_key_id_invalid")
    nonce = os.urandom(_NONCE_LEN)
    if ring.active == LEGACY_KEY_ID:
        return nonce + AESGCM(key).encrypt(nonce, text.encode("utf-8"), None)
    header = _header(ring.active)
    return header + nonce + AESGCM(key).encrypt(nonce, text.encode("utf-8"), header)
