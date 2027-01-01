"""OpenAI Chat Completions transport.

https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/
https://developers.openai.com/api/docs/guides/reasoning
finish_reason length means the max_completion_tokens limit was reached.
finish_reason content_filter is a content block.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.llm_http import post_json, token_pair

OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions"


def call_openai(request: dict[str, Any], key: str) -> dict[str, Any]:
    model = str(request.get("model") or "").strip()
    prompt = request.get("prompt")
    max_tokens = request.get("max_tokens")
    if not model or not isinstance(prompt, str) or not isinstance(max_tokens, int) or max_tokens < 1:
        return {"ok": False, "reason": "llm_error"}
    posted = post_json(
        OPENAI_CHAT_URL,
        {"content-type": "application/json", "authorization": f"Bearer {key}"},
        {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "max_completion_tokens": max_tokens,
            "reasoning_effort": "low",
        },
        vendor="openai",
    )
    if not posted.get("ok"):
        return {"ok": False, "reason": posted.get("reason") or "llm_error"}
    body = posted["payload"]
    choices = body.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return {"ok": False, "reason": "llm_error"}
    choice = choices[0]
    finish = choice.get("finish_reason")
    if finish == "length":
        return {"ok": False, "reason": "response_truncated"}
    if finish == "content_filter":
        return {"ok": False, "reason": "content_blocked"}
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    text = message.get("content")
    usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
    if not isinstance(text, str) or not text or usage.get("prompt_tokens") is None or usage.get("completion_tokens") is None:
        return {"ok": False, "reason": "llm_error"}
    tokens = token_pair(usage.get("prompt_tokens"), usage.get("completion_tokens"))
    if tokens is None:
        return {"ok": False, "reason": "llm_error"}
    return {
        "ok": True,
        "text": text,
        "input_tokens": tokens[0],
        "output_tokens": tokens[1],
        "provider": "openai",
        "model": model,
    }
