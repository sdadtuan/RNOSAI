"""Official model names and vendor flags for the Content E3 provider layer.

Model ids come from the vendor docs named in docs/meta-llm-providers.md.
A model that is not in llm_model_prices is refused.
"""
from __future__ import annotations

PROVIDERS = ("anthropic", "openai", "gemini", "xai")

PROVIDER_FLAGS = {
    "anthropic": "PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED",
    "openai": "PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED",
    "gemini": "PTT_META_AGENT_LLM_PROVIDER_GEMINI_ENABLED",
    "xai": "PTT_META_AGENT_LLM_PROVIDER_XAI_ENABLED",
}

PROVIDER_KEYS = {
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "xai": "XAI_API_KEY",
}

CONTENT_TASKS = ("content_caption", "content_reels", "content_variants")

# Shown in the admin list only when the price table also has the model.
CATALOG_MODELS = {
    "anthropic": ("claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"),
    "openai": ("gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"),
    "gemini": ("gemini-4-carbon", "gemini-4-neon", "gemini-helium", "gemini-4-hydrogen"),
    "xai": ("grok-4.7", "grok-4.6", "grok-4.3"),
}

RETRY_REASONS = frozenset(
    {
        "anthropic_rate_limited",
        "anthropic_unavailable",
        "anthropic_timeout",
        "openai_rate_limited",
        "openai_unavailable",
        "openai_timeout",
        "gemini_rate_limited",
        "gemini_unavailable",
        "gemini_timeout",
        "xai_rate_limited",
        "xai_unavailable",
        "xai_timeout",
        "network_error",
    }
)


def provider_for_model(model: str) -> str | None:
    for provider, models in CATALOG_MODELS.items():
        if model in models:
            return provider
    return None
