"""Content Agent E3 transport. Routes to one vendor and returns the llm_gateway contract.

llm_gateway.default_transport stays closed. This function is injected by the content-generation API.
A call runs only when PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED is on, the vendor flag is on, and that
vendor key is set. Fallback is off unless the selection row enables it, and it switches only on
429, 5xx, timeout, or a network error. Logs carry a status code, never the key, the prompt, or the model text.
"""
from __future__ import annotations

import os
from typing import Any

from ptt_meta.agent_flags import content_llm_live_enabled, flag_enabled_effective
from ptt_meta.llm_gateway import llm_enabled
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
    """Send the gateway request to the selected vendor. Return ok, text, tokens, or a reason."""
    if not content_llm_live_enabled():
        return {"ok": False, "reason": "live_transport_disabled"}
    context = call_context() or {}
    selection = context.get("selection") if isinstance(context.get("selection"), dict) else None
    model = str(request.get("model") or "").strip()
    provider = str((selection or {}).get("provider") or provider_for_model(model) or "anthropic")
    if selection and selection.get("model"):
        model = str(selection["model"])
        request = dict(request)
        request["model"] = model
    reply = _call_provider(provider, request)
    if reply.get("ok"):
        return reply
    if not selection or not selection.get("fallback_enabled"):
        return reply
    if str(reply.get("reason") or "") not in RETRY_REASONS:
        return reply
    prices = context.get("prices") if isinstance(context.get("prices"), dict) else {}
    for backup in selection.get("fallback_providers") or []:
        backup_model = _backup_model(str(backup), prices)
        if not backup_model:
            continue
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


def _backup_model(provider: str, prices: dict[str, Any]) -> str | None:
    models = prices.get(provider)
    if isinstance(models, list) and models:
        return str(models[0])
    return None
