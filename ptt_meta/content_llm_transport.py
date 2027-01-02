"""Content Agent E3 transport. Routes to one vendor and returns the llm_gateway contract.

llm_gateway.default_transport stays closed. This function is injected by the content-generation API.
A call runs only when PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED is on, the vendor flag is on, and that
vendor key is set. The model on the gateway request is kept, including a light-model downgrade.
Fallback is off unless the selection row enables it, and it switches only on
429, 5xx, timeout, or a network error. The whole chain shares llm_http.TOTAL_BUDGET_SECONDS. A backup model is used only when its price fits the reservation.
Logs carry a status code, never the key, the prompt, or the model text.
"""
from __future__ import annotations

import os
from decimal import Decimal
from typing import Any

from ptt_meta.agent_flags import content_llm_live_enabled, flag_enabled_effective
from ptt_meta.llm_gateway import llm_enabled
from ptt_meta.llm_http import MIN_ATTEMPT_SECONDS, budget_left, time_budget
from ptt_meta.llm_provider_catalog import PROVIDER_FLAGS, PROVIDER_KEYS, RETRY_REASONS, provider_for_model
from ptt_meta.llm_provider_select import call_context
from ptt_meta.llm_providers.anthropic_transport import call_anthropic
from ptt_meta.llm_providers.gemini_transport import call_gemini
from ptt_meta.llm_providers.openai_transport import call_openai
from ptt_meta.llm_providers.xai_transport import call_xai

_CALLS = {
    "anthropic": call_anthropic,
    "openai": call_openai,
    "gemini": call_gemini,
    "xai": call_xai,
}


def content_llm_transport(request: dict[str, Any]) -> dict[str, Any]:
    """Send the gateway request to the vendor of request['model']. Return ok, text, tokens, or a reason."""
    if not content_llm_live_enabled():
        return {"ok": False, "reason": "live_transport_disabled"}
    with time_budget():
        return _route(request)


def _route(request: dict[str, Any]) -> dict[str, Any]:
    context = call_context() or {}
    selection = context.get("selection") if isinstance(context.get("selection"), dict) else None
    model = str(request.get("model") or "").strip()
    provider = provider_for_model(model)
    if provider is None and selection and str(selection.get("model") or "") == model:
        provider = str(selection.get("provider") or "")
    if not provider:
        provider = "anthropic"
    reply = _call_provider(provider, request)
    if reply.get("ok"):
        return reply
    if not selection or not selection.get("fallback_enabled"):
        return reply
    if str(reply.get("reason") or "") not in RETRY_REASONS:
        return reply
    prices = context.get("model_prices") if isinstance(context.get("model_prices"), dict) else {}
    reserved = _price(prices, model)
    for backup in selection.get("fallback_providers") or []:
        backup_model = _backup_model(str(backup), context, reserved)
        if not backup_model:
            continue
        left = budget_left()
        if left is not None and left < MIN_ATTEMPT_SECONDS:
            break
        backup_request = dict(request)
        backup_request["model"] = backup_model
        attempt = _call_provider(str(backup), backup_request)
        if attempt.get("ok"):
            return attempt
        if str(attempt.get("reason") or "") not in RETRY_REASONS:
            return attempt
        reply = attempt
    return reply


def _call_provider(provider: str, request: dict[str, Any]) -> dict[str, Any]:
    if provider not in _CALLS:
        return {"ok": False, "reason": "provider_rejected"}
    if not llm_enabled() or not flag_enabled_effective(PROVIDER_FLAGS[provider]):
        return {"ok": False, "reason": "provider_disabled"}
    key = (os.environ.get(PROVIDER_KEYS[provider]) or "").strip()
    if not key:
        missing = "anthropic_api_key_missing" if provider == "anthropic" else f"{provider}_api_key_missing"
        return {"ok": False, "reason": missing}
    return _CALLS[provider](request, key)


def _backup_model(provider: str, context: dict[str, Any], reserved: dict[str, str] | None) -> str | None:
    choices = context.get("fallback_models") if isinstance(context.get("fallback_models"), dict) else {}
    model = choices.get(provider)
    if not model or reserved is None:
        return None
    prices = context.get("model_prices") if isinstance(context.get("model_prices"), dict) else {}
    backup = _price(prices, str(model))
    if backup is None:
        return None
    if Decimal(backup["input"]) > Decimal(reserved["input"]) or Decimal(backup["output"]) > Decimal(reserved["output"]):
        return None
    task_cap = context.get("task_cap_usd")
    estimate = context.get("reserve_usd")
    if task_cap is not None and estimate is not None and Decimal(str(estimate)) > Decimal(str(task_cap)):
        return None
    return str(model)


def _price(prices: dict[str, Any], model: str) -> dict[str, str] | None:
    row = prices.get(model)
    if not isinstance(row, dict) or row.get("input") is None or row.get("output") is None:
        return None
    return {"input": str(row["input"]), "output": str(row["output"])}
