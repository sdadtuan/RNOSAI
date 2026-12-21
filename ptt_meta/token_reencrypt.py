"""GĐ3 D9 (FR-9.13): re-encrypt stored tokens with the active key of the key ring, one tenant at a time.

- Only with PTT_META_AGENT_TOKEN_ROTATION_ENABLED on and a key ring configured (token_crypto.load_key_ring).
- dry_run by default: counts what would change, writes nothing.
- channels default to ('meta',); Zalo / Google / email rows are only touched when the caller lists their channel.
- Each row is decrypted by its own key_id and written back only if the stored blob is still the one read
  (UPDATE ... WHERE access_token_encrypted = <old blob>), so a token refreshed meanwhile is never overwritten.
- A row that does not decrypt is skipped and counted by error code; the job goes on and deletes nothing.
- Idempotent: a row already on the active key is left alone. Old keys stay in the ring until a run reports zero
  rows on them (the operator removes them; this module never does).
No background loop, no timer: callable from tests / an internal CLI. Returns counts only, never a token or a key.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, Protocol, Sequence

from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.token_crypto import (
    LEGACY_KEY_ID,
    KeyRing,
    TokenVaultError,
    blob_key_id,
    decrypt_token_versioned,
    encrypt_token_versioned,
    load_key_ring,
)

DEFAULT_CHANNELS = ("meta",)

# client_channel_accounts keeps the legacy RLS policy: app.meta_tenant_rls = 'on' plus the tenant filter in SQL.
TENANT_RLS_SQL = "SELECT set_config('app.tenant_id', %(tenant_id)s, true), set_config('app.meta_tenant_rls', 'on', true)"
ROWS_SQL = """
SELECT id::text, channel, access_token_encrypted FROM client_channel_accounts
WHERE tenant_id = %(tenant_id)s::uuid AND channel = ANY(%(channels)s) AND access_token_encrypted IS NOT NULL
  AND id::text > %(after)s
ORDER BY id::text
LIMIT %(limit)s
"""
SWAP_SQL = """
UPDATE client_channel_accounts SET access_token_encrypted = %(new)s, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s::uuid AND id = %(id)s::uuid AND access_token_encrypted = %(old)s
"""


@dataclass(frozen=True)
class TokenRow:
    id: str
    channel: str
    blob: bytes

    def __repr__(self) -> str:
        return f"TokenRow(id={self.id!r}, channel={self.channel!r})"


class TokenRowStore(Protocol):
    def rows(self, tenant_id: str, channels: Sequence[str], after: str, limit: int) -> list[TokenRow]: ...
    def swap(self, tenant_id: str, row_id: str, old: bytes, new: bytes) -> bool: ...


class InMemoryTokenRowStore:
    """{(tenant_id, row_id): {"channel", "access_token_encrypted"}} for tests."""

    def __init__(self, rows: Mapping[tuple[str, str], Mapping[str, Any]] | None = None) -> None:
        self.data: dict[tuple[str, str], dict[str, Any]] = {k: dict(v) for k, v in (rows or {}).items()}

    def rows(self, tenant_id: str, channels: Sequence[str], after: str, limit: int) -> list[TokenRow]:
        out = [TokenRow(rid, r["channel"], bytes(r["access_token_encrypted"]))
               for (tenant, rid), r in sorted(self.data.items())
               if tenant == tenant_id and r["channel"] in channels and r.get("access_token_encrypted") and rid > after]
        return out[:limit]

    def swap(self, tenant_id: str, row_id: str, old: bytes, new: bytes) -> bool:
        row = self.data.get((tenant_id, row_id))
        if row is None or bytes(row.get("access_token_encrypted") or b"") != old:
            return False
        row["access_token_encrypted"] = new
        return True


class PgTokenRowStore:
    """client_channel_accounts through a psycopg2 connection, one short transaction per call."""

    def __init__(self, conn: Any) -> None:
        self.conn = conn

    def rows(self, tenant_id: str, channels: Sequence[str], after: str, limit: int) -> list[TokenRow]:
        with self.conn.cursor() as cur:
            cur.execute(TENANT_RLS_SQL, {"tenant_id": tenant_id})
            cur.execute(ROWS_SQL, {"tenant_id": tenant_id, "channels": list(channels), "after": after, "limit": limit})
            found = [TokenRow(str(r[0]), str(r[1]), bytes(r[2])) for r in cur.fetchall()]
        self.conn.commit()
        return found

    def swap(self, tenant_id: str, row_id: str, old: bytes, new: bytes) -> bool:
        with self.conn.cursor() as cur:
            cur.execute(TENANT_RLS_SQL, {"tenant_id": tenant_id})
            cur.execute(SWAP_SQL, {"tenant_id": tenant_id, "id": row_id, "old": old, "new": new})
            changed = cur.rowcount == 1
        self.conn.commit()
        return changed


@dataclass
class ReencryptStats:
    tenant_id: str
    active_key_id: str
    dry_run: bool
    channels: tuple[str, ...]
    before: Counter = field(default_factory=Counter)  # key_id -> rows
    after: Counter = field(default_factory=Counter)
    reencrypted: int = 0
    already_active: int = 0
    conflicts: int = 0  # the blob changed between the read and the write: left as it is
    failed: Counter = field(default_factory=Counter)  # error code -> rows

    def as_dict(self) -> dict[str, Any]:
        return {"tenant_id": self.tenant_id, "active_key_id": self.active_key_id, "dry_run": self.dry_run,
                "channels": list(self.channels), "before": dict(self.before), "after": dict(self.after),
                "reencrypted": self.reencrypted, "already_active": self.already_active, "conflicts": self.conflicts,
                "failed": dict(self.failed)}

    @property
    def remaining_on_old_keys(self) -> int:
        return sum(n for key_id, n in self.after.items() if key_id != self.active_key_id)


def _on_active(blob: bytes, ring: KeyRing) -> bool:
    return blob_key_id(blob) == ring.active


def reencrypt_tokens(
    store: TokenRowStore,
    tenant_id: str,
    *,
    dry_run: bool = True,
    batch_size: int = 100,
    limit: int | None = None,
    channels: Iterable[str] = DEFAULT_CHANNELS,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
    actor: str = "token_reencrypt",
) -> ReencryptStats:
    """Re-encrypt one tenant's tokens with the active key. See the module docstring."""
    ring = load_key_ring(environ)
    if ring is None:
        raise TokenVaultError("token_rotation_disabled")
    tenant = str(tenant_id or "").strip()
    if not tenant:
        raise TokenVaultError("tenant_required")
    scope = tuple(sorted({str(c).strip() for c in channels if str(c).strip()}))
    if not scope:
        raise TokenVaultError("channels_required")
    stats = ReencryptStats(tenant, ring.active, dry_run, scope)
    after, seen = "", 0
    size = max(1, int(batch_size))
    while limit is None or seen < limit:
        batch = store.rows(tenant, scope, after, size if limit is None else min(size, limit - seen))
        if not batch:
            break
        for row in batch:
            after, seen = row.id, seen + 1
            key_id = blob_key_id(row.blob) or LEGACY_KEY_ID
            stats.before[key_id] += 1
            if _on_active(row.blob, ring):
                stats.already_active += 1
                stats.after[key_id] += 1
                continue
            dec = decrypt_token_versioned(row.blob, ring)
            if not dec.token:
                stats.failed[dec.result] += 1
                stats.after[key_id] += 1
                continue
            if dry_run:
                stats.reencrypted += 1
                stats.after[ring.active] += 1
                continue
            new = encrypt_token_versioned(dec.token, ring)
            if store.swap(tenant, row.id, row.blob, new):
                stats.reencrypted += 1
                stats.after[ring.active] += 1
            else:
                stats.conflicts += 1
                stats.after[key_id] += 1
    record_audit(AuditEvent(action="token_vault.reencrypt", actor=actor, object_ref="client_channel_accounts",
                            tenant_id=tenant, after={**stats.as_dict(), "remaining_on_old_keys":
                                                     stats.remaining_on_old_keys}), audit_sink)
    return stats
