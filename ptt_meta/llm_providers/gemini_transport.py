"""Gemini generateContent transport.

https://aistudio.google.com/api-reference
https://aistudio.google.com/api-reference/generate-content/generate-content
https://aistudio.google.com/docs/thinking
Auth uses the x-goog-api-key header. The key is not placed in the URL.
finishReason MAX_TOKENS or CONTINUATION is truncated. SAFETY and similar reasons are a content block.
Output tokens are candidatesTokenCount plus thoughtsTokenCount, because thinking is billed as output.
"""
from __future__ import annotations

from typing import Any
from urllib.parse import quote

from ptt_meta.llm_http import post_json, token_pair

_BLOCKED = {
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
}


def call_gemini(request: dict[str, Any], key: str) -> dict[str, Any]:
    model = str(request.get("model") or "").strip()
    prompt = request.get("prompt")
    max_tokens = request.get("max_tokens")
    if not model or not isinstance(prompt, str) or not isinstance(max_tokens, int) or max_tokens < 1:
        return {"ok": False, "reason": "llm_error"}
    url = "https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent" % quote(model, safe="")
    posted = post_json(
        url,
        {"content-type": "application/json", "x-goog-api-key": key},
        {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {
                "maxOutputTokens": max_tokens,
                "thinkingConfig": {"thinkingLevel": "LOW"},
            },
        },
        vendor="gemini",
    )
    if not posted.get("ok"):
        return {"ok": False, "reason": posted.get("reason") or "llm_error"}
    body = posted["payload"]
    candidates = body.get("candidates")
    if not isinstance(candidates, list) or not candidates or not isinstance(candidates[0], dict):
        feedback = body.get("promptFeedback") if isinstance(body.get("promptFeedback"), dict) else {}
        if feedback.get("blockReason"):
            return {"ok": False, "reason": "content_blocked"}
        return {"ok": False, "reason": "llm_error"}
    candidate = candidates[0]
    finish = str(candidate.get("finishReason") or "")
    if finish in {"MAX_TOKENS", "CONTINUATION"}:
        return {"ok": False, "reason": "response_truncated"}
    if finish in _BLOCKED:
        return {"ok": False, "reason": "content_blocked"}
    text = _text(candidate.get("content"))
    usage = body.get("usageMetadata") if isinstance(body.get("usageMetadata"), dict) else {}
    if text is None or usage.get("promptTokenCount") is None or usage.get("candidatesTokenCount") is None:
        return {"ok": False, "reason": "llm_error"}
    thoughts = usage.get("thoughtsTokenCount") or 0
    try:
        output = int(usage["candidatesTokenCount"]) + int(thoughts)
    except (TypeError, ValueError):
        return {"ok": False, "reason": "llm_error"}
    tokens = token_pair(usage.get("promptTokenCount"), output)
    if tokens is None:
        return {"ok": False, "reason": "llm_error"}
    return {
        "ok": True,
        "text": text,
        "input_tokens": tokens[0],
        "output_tokens": tokens[1],
        "provider": "gemini",
        "model": model,
    }


def _text(content: Any) -> str | None:
    if not isinstance(content, dict):
        return None
    parts = content.get("parts")
    if not isinstance(parts, list):
        return None
    texts: list[str] = []
    for part in parts:
        if isinstance(part, dict) and isinstance(part.get("text"), str) and not part.get("thought"):
            texts.append(part["text"])
    if not texts:
        return None
    return "".join(texts)
