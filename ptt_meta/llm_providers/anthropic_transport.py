"""Anthropic Messages transport. Behavior matches Content E3 live transport from PR #113.

https://platform.claude.com/docs/en/api/messages
https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5
"""
from __future__ import annotations

from typing import Any

from ptt_meta.llm_http import post_json, token_pair

ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages"
ANTHROPIC_VERSION = "2023-06-01"


def call_anthropic(request: dict[str, Any], key: str) -> dict[str, Any]:
    model = str(request.get("model") or "").strip()
    prompt = request.get("prompt")
    max_tokens = request.get("max_tokens")
    if not model or not isinstance(prompt, str) or not isinstance(max_tokens, int) or max_tokens < 1:
        return {"ok": False, "reason": "llm_error"}
    payload: dict[str, Any] = {
        "model": model,
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": prompt}],
        "output_config": {"effort": "low"},
    }
    if model == "claude-sonnet-5-5":
        payload["thinking"] = {"type": "between_tools"}
    posted = post_json(
        ANTHROPIC_MESSAGES_URL,
        {
            "content-type": "application/json",
            "x-api-key": key,
            "anthropic-version": ANTHROPIC_VERSION,
        },
        payload,
        vendor="anthropic",
    )
    if not posted.get("ok"):
        return {"ok": False, "reason": posted.get("reason") or "llm_error"}
    body = posted["payload"]
    if body.get("stop_reason") == "max_tokens":
        return {"ok": False, "reason": "response_truncated"}
    text = _text(body.get("content"))
    usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
    if text is None or usage.get("input_tokens") is None or usage.get("output_tokens") is None:
        return {"ok": False, "reason": "llm_error"}
    tokens = token_pair(usage.get("input_tokens"), usage.get("output_tokens"))
    if tokens is None:
        return {"ok": False, "reason": "llm_error"}
    return {
        "ok": True,
        "text": text,
        "input_tokens": tokens[0],
        "output_tokens": tokens[1],
        "provider": "anthropic",
        "model": model,
    }


def _text(content: Any) -> str | None:
    if not isinstance(content, list) or not content:
        return None
    parts: list[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
            parts.append(block["text"])
    if not parts:
        return None
    return "".join(parts)
