"""Resolve Content E3 provider and model. Cache TTL matches feature flags: 30 seconds.

Order: tenant+task, tenant, system default, then the existing policy model.
A missing table or a read error falls through to policy. Fallback stays off unless a row enables it.
Reads run in a transaction with app.tenant_id set, so a NOSUPERUSER NOBYPASSRLS role can see the rows.
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable

from ptt_meta.llm_provider_catalog import CATALOG_MODELS, CONTENT_TASKS, PROVIDERS, SEED_PRICES, provider_for_model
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


def price_for(conn: Any, tenant_id: str, provider: str, model: str) -> dict[str, str] | None:
    """Latest price row on or before today. None means fail closed."""
    rows = prices_for(conn, tenant_id, [(provider, model)])
    return rows.get(model)


def prices_for(conn: Any, tenant_id: str, pairs: list[tuple[str, str]]) -> dict[str, dict[str, str]]:
    """One query for the latest effective price of each requested model."""
    if not pairs:
        return {}
    providers = [item[0] for item in pairs]
    models = [item[1] for item in pairs]

    def read(cur: Any) -> dict[str, dict[str, str]]:
        cur.execute("SELECT to_regclass('public.llm_model_prices')")
        if cur.fetchone()[0] is None:
            return {}
        cur.execute(
            """
            SELECT DISTINCT ON (provider, model)
                   model, input_usd_per_million, output_usd_per_million
            FROM llm_model_prices
            WHERE effective_on <= CURRENT_DATE
              AND (provider, model) IN (
                    SELECT * FROM unnest(%s::text[], %s::text[])
              )
            ORDER BY provider, model, effective_on DESC
            """,
            (providers, models),
        )
        found: dict[str, dict[str, str]] = {}
        for model, input_price, output_price in cur.fetchall():
            found[str(model)] = {"input": str(input_price), "output": str(output_price)}
        return found

    try:
        return _in_tenant_tx(conn, tenant_id, read)
    except Exception:
        return {}


def priced_models(conn: Any, tenant_id: str) -> list[dict[str, str]]:
    def read(cur: Any) -> list[dict[str, str]]:
        cur.execute("SELECT to_regclass('public.llm_model_prices')")
        if cur.fetchone()[0] is None:
            return []
        cur.execute(
            """
            SELECT DISTINCT ON (provider, model) provider, model
            FROM llm_model_prices
            WHERE effective_on <= CURRENT_DATE
            ORDER BY provider, model, effective_on DESC
            """
        )
        return [{"provider": str(row[0]), "model": str(row[1])} for row in cur.fetchall()]

    try:
        return _in_tenant_tx(conn, tenant_id, read)
    except Exception:
        return []


def vendor_of(model: str) -> str | None:
    """Vendor of a model, resolved the same way content_llm_transport routes it."""
    provider = provider_for_model(model)
    if provider:
        return provider
    selection = (call_context() or {}).get("selection")
    if isinstance(selection, dict) and str(selection.get("model") or "") == model:
        return str(selection.get("provider") or "") or None
    return None


def vendor_prices(conn: Any | None, tenant_id: str, provider: str) -> dict[str, dict[str, str]]:
    """Latest prices of one vendor's catalog models, in catalog order.

    Commits its own transaction, so call it outside any open transaction.
    No connection, a missing table, or a read error uses the seed prices.
    """
    models = CATALOG_MODELS.get(provider, ())
    if not models:
        return {}

    def read(cur: Any) -> dict[str, dict[str, str]] | None:
        cur.execute("SELECT to_regclass('public.llm_model_prices')")
        if cur.fetchone()[0] is None:
            return None
        cur.execute(
            """
            SELECT DISTINCT ON (model) model, input_usd_per_million, output_usd_per_million
            FROM llm_model_prices
            WHERE effective_on <= CURRENT_DATE AND provider = %s AND model = ANY(%s::text[])
            ORDER BY model, effective_on DESC
            """,
            (provider, list(models)),
        )
        return {str(row[0]): {"input": str(row[1]), "output": str(row[2])} for row in cur.fetchall()}

    found = None
    if conn is not None:
        try:
            found = _in_tenant_tx(conn, tenant_id, read)
        except Exception:
            found = None
    if found is None:
        found = {
            model: {"input": pair[0], "output": pair[1]}
            for model, pair in SEED_PRICES.get(provider, {}).items()
        }
    return {model: found[model] for model in models if model in found}


def _read_selection(conn: Any, tenant_id: str, task_name: str) -> dict[str, Any] | None:
    default_tenant = (os.environ.get("PTT_META_AGENT_DEFAULT_TENANT_ID") or "").strip()

    def read(cur: Any) -> dict[str, Any] | None:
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
        fallback: list[str] = []
        for item in row[3] or []:
            name = str(item)
            if name in PROVIDERS and name != provider and name not in fallback:
                fallback.append(name)
        return {
            "provider": provider,
            "model": str(row[1]),
            "fallback_enabled": bool(row[2]),
            "fallback_providers": fallback,
            "source": str(row[4]),
        }

    return _in_tenant_tx(conn, tenant_id, read)


def _in_tenant_tx(conn: Any, tenant_id: str, fn: Callable[[Any], Any]) -> Any:
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            result = fn(cur)
        conn.commit()
        return result
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous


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
