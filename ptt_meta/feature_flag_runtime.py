"""Effective Meta Agent flags: env lock, env override, then DB. Fail-closed.

`flag_enabled` / `content_flag_enabled` / `gd4_flag_enabled` stay env-only so existing unit tests
do not change. Runtime callers that pass a DB reader use the helpers in this module, or install a
reader for the current process. Missing reader, missing row, or a read error is OFF.
"""
from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

_TRUTHY = {"1", "true", "yes", "on"}
_LOCKED_OFF = {"0", "false", "no", "off", "locked"}
CACHE_TTL_SEC = 30.0

DbEnabled = Optional[bool]
Reader = Callable[[str, str], DbEnabled]


@dataclass(frozen=True)
class EffectiveFlag:
    enabled: bool
    source: str


def env_decision(raw: Optional[str]) -> str:
    """locked_off | on | unset. Only None or blank is unset. Any other unknown value is locked off."""
    if raw is None:
        return "unset"
    text = str(raw).strip().lower()
    if text == "":
        return "unset"
    if text in _LOCKED_OFF:
        return "locked_off"
    if text in _TRUTHY:
        return "on"
    return "locked_off"


def effective_flag(
    name: str,
    environ: Mapping[str, str] | None = None,
    *,
    db_enabled: DbEnabled = None,
    db_error: bool = False,
) -> EffectiveFlag:
    source = os.environ if environ is None else environ
    decision = env_decision(source.get(name) if source is not None else None)
    if decision == "locked_off":
        return EffectiveFlag(False, "env_locked_off")
    if decision == "on":
        return EffectiveFlag(True, "env_override")
    if db_error or db_enabled is None:
        return EffectiveFlag(False, "default_off")
    return EffectiveFlag(bool(db_enabled), "db")


class MemoryFlagCache:
    def __init__(self, ttl_sec: float = CACHE_TTL_SEC) -> None:
        self.ttl_sec = ttl_sec
        self._rows: dict[tuple[str, str], tuple[float, DbEnabled, bool]] = {}
        self._lock = threading.Lock()

    def get(self, tenant_id: str, flag_name: str) -> tuple[DbEnabled, bool] | None:
        key = (tenant_id, flag_name)
        now = time.monotonic()
        with self._lock:
            hit = self._rows.get(key)
            if hit is None:
                return None
            stamped, value, error = hit
            if now - stamped > self.ttl_sec:
                self._rows.pop(key, None)
                return None
            return value, error

    def put(self, tenant_id: str, flag_name: str, value: DbEnabled, error: bool = False) -> None:
        with self._lock:
            self._rows[(tenant_id, flag_name)] = (time.monotonic(), value, error)

    def invalidate(self, tenant_id: str | None = None) -> None:
        with self._lock:
            if tenant_id is None:
                self._rows.clear()
                return
            for key in [item for item in self._rows if item[0] == tenant_id]:
                self._rows.pop(key, None)


_CACHE = MemoryFlagCache()
_READERS = threading.local()
_TENANT = threading.local()


def current_flag_reader() -> Optional[Reader]:
    return getattr(_READERS, "value", None)


def install_flag_reader(reader: Reader | None) -> None:
    _READERS.value = reader
    _CACHE.invalidate()


def set_runtime_tenant(tenant_id: str | None) -> None:
    _TENANT.value = tenant_id


def current_runtime_tenant() -> str | None:
    return getattr(_TENANT, "value", None)


def invalidate_flag_cache(tenant_id: str | None = None) -> None:
    _CACHE.invalidate(tenant_id)


def _read_db(tenant_id: str, flag_name: str, reader: Reader | None) -> tuple[DbEnabled, bool]:
    active = reader if reader is not None else current_flag_reader()
    if active is None or not tenant_id:
        return None, False
    cached = _CACHE.get(tenant_id, flag_name)
    if cached is not None:
        return cached
    try:
        value = active(tenant_id, flag_name)
        error = False
    except Exception:
        value = None
        error = True
    _CACHE.put(tenant_id, flag_name, value, error)
    return value, error


def effective_flag_runtime(
    name: str,
    environ: Mapping[str, str] | None = None,
    *,
    tenant_id: str | None = None,
    reader: Reader | None = None,
) -> EffectiveFlag:
    """Env + optional DB. No reader and unset env is OFF, matching the old env-only helpers."""
    source = os.environ if environ is None else environ
    decision = env_decision(source.get(name) if source is not None else None)
    if decision != "unset":
        return effective_flag(name, source)
    tenant = tenant_id or current_runtime_tenant() or ""
    db_enabled, db_error = _read_db(tenant, name, reader)
    return effective_flag(name, source, db_enabled=db_enabled, db_error=db_error)


def pg_flag_reader(conn: Any) -> Reader:
    """Reader over feature_flag_states. Sets app.tenant_id for RLS. Never returns secret values."""

    def read(tenant_id: str, flag_name: str) -> DbEnabled:
        with conn.cursor() as cur:
            cur.execute("SELECT current_setting('app.tenant_id', true)")
            previous = cur.fetchone()[0]
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            try:
                cur.execute("SELECT to_regclass('public.feature_flag_states') IS NOT NULL")
                if not cur.fetchone()[0]:
                    return None
                cur.execute(
                    "SELECT enabled FROM feature_flag_states "
                    "WHERE tenant_id = %s::uuid AND flag_name = %s "
                    "ORDER BY CASE scope WHEN 'tenant' THEN 0 ELSE 1 END LIMIT 1",
                    (tenant_id, flag_name),
                )
                row = cur.fetchone()
            finally:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (previous or "",))
        if row is None:
            return None
        return bool(row[0])

    read.conn = conn  # type: ignore[attr-defined]
    return read


def pg_config_value(conn: Any, tenant_id: str, flag_name: str, key: str) -> Any:
    with conn.cursor() as cur:
        cur.execute("SELECT current_setting('app.tenant_id', true)")
        previous = cur.fetchone()[0]
        cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
        try:
            cur.execute("SELECT to_regclass('public.feature_flag_states') IS NOT NULL")
            if not cur.fetchone()[0]:
                return None
            cur.execute(
                "SELECT config_json -> %s FROM feature_flag_states "
                "WHERE tenant_id = %s::uuid AND flag_name = %s "
                "ORDER BY CASE scope WHEN 'tenant' THEN 0 ELSE 1 END LIMIT 1",
                (key, tenant_id, flag_name),
            )
            row = cur.fetchone()
        finally:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (previous or "",))
    if not row:
        return None
    return row[0]
