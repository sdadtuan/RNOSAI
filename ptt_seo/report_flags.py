"""Effective SEO report flags. Same order as services/ptt-crm-api/src/seo-agent/seo-flag-overlay.ts:
env lock, DB row of the default tenant, env on, default off. A failed DB read is off.
"""
from __future__ import annotations

import logging
import os
import re
from typing import Mapping, Optional

from ptt_meta.feature_flag_runtime import EffectiveFlag, MemoryFlagCache, Reader, pg_flag_reader

logger = logging.getLogger(__name__)

_LOCKED_OFF = {"0", "false", "no", "off", "locked"}
_ON = {"1", "true"}
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_CACHE = MemoryFlagCache()
_reader: Optional[Reader] = None


def install_seo_flag_reader(reader: Optional[Reader]) -> None:
    global _reader
    _reader = reader
    _CACHE.invalidate()


def _read_pg(tenant_id: str, flag_name: str) -> Optional[bool]:
    import psycopg2

    from ptt_jobs.config import database_url

    conn = psycopg2.connect(database_url(), connect_timeout=5, options="-c statement_timeout=5000")
    try:
        return pg_flag_reader(conn)(tenant_id, flag_name)
    finally:
        conn.close()


def effective_seo_flag(name: str, environ: Mapping[str, str] | None = None) -> EffectiveFlag:
    env = os.environ if environ is None else environ
    raw = (env.get(name) or "").strip().lower()
    if raw in _LOCKED_OFF:
        return EffectiveFlag(False, "env_locked_off")
    tenant = (env.get("PTT_META_AGENT_DEFAULT_TENANT_ID") or "").strip().lower()
    if _UUID.match(tenant):
        hit = _CACHE.get(tenant, name)
        if hit is None:
            try:
                hit = ((_reader or _read_pg)(tenant, name), False)
            except Exception as exc:
                logger.warning("SEO flag %s unavailable (%s)", name, type(exc).__name__)
                hit = (None, True)
            _CACHE.put(tenant, name, *hit)
        stored, failed = hit
        if failed:
            return EffectiveFlag(False, "default_off")
        if stored is not None:
            return EffectiveFlag(bool(stored), "db")
    if raw in _ON:
        return EffectiveFlag(True, "env_override")
    return EffectiveFlag(False, "default_off")
