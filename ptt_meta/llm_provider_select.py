"""Resolve Content E3 provider and model. Cache TTL matches feature flags: 30 seconds.

Order: tenant+task, tenant, system default, then the existing policy model.
A missing table or a read error falls through to policy. Fallback stays off unless a row enables it.
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable

from ptt_meta.llm_provider_catalog import CONTENT_TASKS, PROVIDERS
from ptt_meta.policy_params import policy_param

CACHE_TTL_SEC = 30.0
_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_LOCK = threading.Lock()
_CONTEXT = threading.local()


def set_call_context(value: dict[str, Any] | None) -> None:
    _CONTEXT.value = value


def call_context() -> dict[str, Any] | None:
    return getattr(_CONTEXT, "value", None)


def clear_selection_cache() -> None:
    with _LOCK:
        _CACHE.clear()


def policy_selection(task: str = "creative") -> dict[str, Any]:
    from ptt_meta.llm_gateway import choose_model

    model, _reason = choose_model("creative" if task.startswith("content_") else task, None)
    return {
        "provider": str(policy_param("agents.model_routing.provider").value or "anthropic"),
        "model": model or str(policy_param("agents.model_routing.strong").value),
        "fallback_enabled": False,
        "fallback_providers": [],
        "source": "policy",
    }


def resolve_selection(conn: Any, tenant_id: str, task_name: str) -> dict[str, Any]:
    if task_name not in CONTENT_TASKS:
        return policy_selection()
    cached = _cache_get(tenant_id, task_name)
    if cached is not None:
        return dict(cached)
    chosen = policy_selection()
    try:
        chosen = _read_selection(conn, tenant_id, task_name) or chosen
    except Exception:
        chosen = policy_selection()
    _cache_put(tenant_id, task_name, chosen)
    return dict(chosen)


def price_for(conn: Any, provider: str, model: str) -> dict[str, str] | None:
    """Latest price row on or before today. None means fail closed."""
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.llm_model_prices')")
            if cur.fetchone()[0] is None:
                return None
            cur.execute(
                """
                SELECT input_usd_per_million, output_usd_per_million
                FROM llm_model_prices
                WHERE provider = %s AND model = %s AND effective_on <= CURRENT_DATE
                ORDER BY effective_on DESC
                LIMIT 1
                """,
                (provider, model),
            )
            row = cur.fetchone()
    except Exception:
        return None
    if not row:
        return None
    return {"input": str(row[0]), "output": str(row[1])}


def priced_models(conn: Any) -> list[dict[str, str]]:
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT DISTINCT ON (provider, model) provider, model
                FROM llm_model_prices
                WHERE effective_on <= CURRENT_DATE
                ORDER BY provider, model, effective_on DESC
                """
            )
            rows = cur.fetchall()
    except Exception:
        return []
    return [{"provider": str(row[0]), "model": str(row[1])} for row in rows]


def _read_selection(conn: Any, tenant_id: str, task_name: str) -> dict[str, Any] | None:
    default_tenant = (os.environ.get("PTT_META_AGENT_DEFAULT_TENANT_ID") or "").strip()
    with conn.cursor() as cur:
        cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
        if default_tenant:
            cur.execute("SELECT set_config('app.llm_default_tenant_id', %s, true)", (default_tenant,))
        cur.execute("SELECT to_regclass('public.llm_provider_selections')")
        if cur.fetchone()[0] is None:
            return None
        cur.execute(
            """
            SELECT provider, model, fallback_enabled, fallback_providers, 'tenant_task'
            FROM llm_provider_selections
            WHERE tenant_id = %s::uuid AND scope = 'tenant' AND task_name = %s
            """,
            (tenant_id, task_name),
        )
        row = cur.fetchone()
        if row is None:
            cur.execute(
                """
                SELECT provider, model, fallback_enabled, fallback_providers, 'tenant'
                FROM llm_provider_selections
                WHERE tenant_id = %s::uuid AND scope = 'tenant' AND task_name IS NULL
                """,
                (tenant_id,),
            )
            row = cur.fetchone()
        if row is None and default_tenant:
            cur.execute(
                """
                SELECT provider, model, fallback_enabled, fallback_providers, 'system'
                FROM llm_provider_selections
                WHERE tenant_id = %s::uuid AND scope = 'system' AND task_name IS NULL
                """,
                (default_tenant,),
            )
            row = cur.fetchone()
    if row is None:
        return None
    provider = str(row[0])
    if provider not in PROVIDERS:
        return None
    fallback = [str(item) for item in (row[3] or []) if str(item) in PROVIDERS and str(item) != provider]
    return {
        "provider": provider,
        "model": str(row[1]),
        "fallback_enabled": bool(row[2]),
        "fallback_providers": fallback,
        "source": str(row[4]),
    }


def _cache_get(tenant_id: str, task_name: str) -> dict[str, Any] | None:
    key = (tenant_id, task_name)
    now = time.monotonic()
    with _LOCK:
        hit = _CACHE.get(key)
        if hit is None:
            return None
        stamped, value = hit
        if now - stamped > CACHE_TTL_SEC:
            _CACHE.pop(key, None)
            return None
        return value


def _cache_put(tenant_id: str, task_name: str, value: dict[str, Any]) -> None:
    with _LOCK:
        _CACHE[(tenant_id, task_name)] = (time.monotonic(), dict(value))


def bind_reader(connect: Callable[[], Any]) -> None:
    """Reserved for tests that want an explicit connection factory."""
    _CONTEXT.connect = connect
