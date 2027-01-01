"""xAI Responses transport.

https://docs.grok.com/developers/rest-api-reference/inference
https://docs.grok.com/developers/rest-api-reference/inference/responses
https://docs.grok.com/developers/model-capabilities/text/best-practices
https://docs.grok.com/developers/model-capabilities/text/reasoning
status incomplete means the response was truncated. store is false so the prompt is not kept.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.llm_http import post_json, token_pair

XAI_RESPONSES_URL = "https://api.grok.com/v1/responses"


def call_xai(request: dict[str, Any], key: str) -> dict[str, Any]:
    model = str(request.get("model") or "").strip()
    prompt = request.get("prompt")
    max_tokens = request.get("max_tokens")
    if not model or not isinstance(prompt, str) or not isinstance(max_tokens, int) or max_tokens < 1:
        return {"ok": False, "reason": "llm_error"}
    posted = post_json(
        XAI_RESPONSES_URL,
        {"content-type": "application/json", "authorization": f"Bearer {key}"},
        {
            "model": model,
            "input": prompt,
            "max_output_tokens": max_tokens,
            "reasoning": {"effort": "low"},
            "store": False,
        },
        vendor="xai",
    )
    if not posted.get("ok"):
        return {"ok": False, "reason": posted.get("reason") or "llm_error"}
    body = posted["payload"]
    if body.get("status") == "incomplete":
        details = body.get("incomplete_details") if isinstance(body.get("incomplete_details"), dict) else {}
        if details.get("reason") == "content_filter":
            return {"ok": False, "reason": "content_blocked"}
        return {"ok": False, "reason": "response_truncated"}
    text = _text(body.get("output"))
    usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
    raw_in = usage.get("input_tokens", usage.get("prompt_tokens"))
    raw_out = usage.get("output_tokens", usage.get("completion_tokens"))
    if text is None or raw_in is None or raw_out is None:
        return {"ok": False, "reason": "llm_error"}
    tokens = token_pair(raw_in, raw_out)
    if tokens is None:
        return {"ok": False, "reason": "llm_error"}
    return {
        "ok": True,
        "text": text,
        "input_tokens": tokens[0],
        "output_tokens": tokens[1],
        "provider": "xai",
        "model": model,
    }


def _text(output: Any) -> str | None:
    if not isinstance(output, list):
        return None
    parts: list[str] = []
    for item in output:
        if not isinstance(item, dict) or item.get("type") != "message":
            continue
        content = item.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if isinstance(block, dict) and block.get("type") == "output_text" and isinstance(block.get("text"), str):
                parts.append(block["text"])
    if not parts:
        return None
    return "".join(parts)
