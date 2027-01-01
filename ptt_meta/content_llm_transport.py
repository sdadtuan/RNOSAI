"""Anthropic Messages transport for Content Agent E3 only.

llm_gateway.default_transport stays closed. This function is injected by the
content-generation API. It calls Anthropic only when
PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED is on and ANTHROPIC_API_KEY is set.
There is no fallback provider. Logs carry a status code, never the key, the
prompt, or the model text.
"""
from __future__ import annotations

import json
import logging
import socket
import urllib.request
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request

from ptt_meta.agent_flags import content_llm_live_enabled
from ptt_meta.llm_gateway import os_environ_key

logger = logging.getLogger("ptt_meta.content_llm_transport")

ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages"
ANTHROPIC_VERSION = "2023-06-01"
TIMEOUT_SECONDS = 30


def content_llm_transport(request: dict[str, Any]) -> dict[str, Any]:
    """Send model, prompt and max_tokens. Return the llm_gateway transport contract."""
    if not content_llm_live_enabled():
        return {"ok": False, "reason": "live_transport_disabled"}
    key = os_environ_key()
    if not key:
        return {"ok": False, "reason": "anthropic_api_key_missing"}
    model = str(request.get("model") or "").strip()
    prompt = request.get("prompt")
    max_tokens = request.get("max_tokens")
    if not model or not isinstance(prompt, str) or not isinstance(max_tokens, int) or max_tokens < 1:
        return {"ok": False, "reason": "llm_error"}
    # Claude Sonnet 5.5 rejects thinking.type disabled. between_tools is the documented
    # lowest thinking setting, and effort low shortens any thinking that still runs.
    # https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5
    # https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
    payload: dict[str, Any] = {
        "model": model,
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": prompt}],
        "output_config": {"effort": "low"},
    }
    if model == "claude-sonnet-5-5":
        payload["thinking"] = {"type": "between_tools"}
    body = json.dumps(payload).encode("utf-8")
    http_request = Request(
        ANTHROPIC_MESSAGES_URL,
        data=body,
        method="POST",
        headers={
            "content-type": "application/json",
            "x-api-key": key,
            "anthropic-version": ANTHROPIC_VERSION,
        },
    )
    try:
        with urllib.request.urlopen(http_request, timeout=TIMEOUT_SECONDS) as response:
            status = int(getattr(response, "status", None) or response.getcode() or 0)
            raw = response.read()
    except HTTPError as exc:
        return _http_failure(exc.code)
    except URLError as exc:
        if _timed_out(exc.reason) or _timed_out(exc):
            logger.info("content_llm status=timeout")
            return {"ok": False, "reason": "anthropic_timeout"}
        logger.info("content_llm status=network")
        return {"ok": False, "reason": "llm_error"}
    except (socket.timeout, TimeoutError):
        logger.info("content_llm status=timeout")
        return {"ok": False, "reason": "anthropic_timeout"}
    except Exception:
        logger.info("content_llm status=error")
        return {"ok": False, "reason": "llm_error"}
    if status < 200 or status >= 300:
        return _http_failure(status)
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        logger.info("content_llm status=bad_json")
        return {"ok": False, "reason": "llm_error"}
    if not isinstance(payload, dict):
        return {"ok": False, "reason": "llm_error"}
    if payload.get("stop_reason") == "max_tokens":
        logger.info("content_llm status=truncated")
        return {"ok": False, "reason": "response_truncated"}
    text = _text(payload.get("content"))
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    if text is None or usage.get("input_tokens") is None or usage.get("output_tokens") is None:
        logger.info("content_llm status=incomplete")
        return {"ok": False, "reason": "llm_error"}
    try:
        input_tokens = int(usage["input_tokens"])
        output_tokens = int(usage["output_tokens"])
    except (TypeError, ValueError):
        logger.info("content_llm status=bad_usage")
        return {"ok": False, "reason": "llm_error"}
    logger.info("content_llm status=%s", status)
    return {
        "ok": True,
        "text": text,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
    }


def _http_failure(code: int) -> dict[str, Any]:
    logger.info("content_llm status=%s", code)
    if code == 401:
        return {"ok": False, "reason": "anthropic_unauthorized"}
    if code == 429:
        return {"ok": False, "reason": "anthropic_rate_limited"}
    if code >= 500:
        return {"ok": False, "reason": "anthropic_unavailable"}
    return {"ok": False, "reason": "llm_error"}


def _timed_out(value: Any) -> bool:
    if isinstance(value, (socket.timeout, TimeoutError)):
        return True
    return "timed out" in str(value).lower()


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
