"""Shared HTTP POST for vendor transports. Never logs the key, the prompt, or the response body."""
from __future__ import annotations

import json
import logging
import socket
import urllib.request
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request

TIMEOUT_SECONDS = 30
logger = logging.getLogger("ptt_meta.llm_http")


def post_json(url: str, headers: dict[str, str], payload: dict[str, Any], *, vendor: str) -> dict[str, Any]:
    """Return {ok, status, payload} or {ok: False, reason}. The vendor body is never returned."""
    body = json.dumps(payload).encode("utf-8")
    request = Request(url, data=body, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            status = int(getattr(response, "status", None) or response.getcode() or 0)
            raw = response.read()
    except HTTPError as exc:
        return _http_failure(vendor, int(exc.code))
    except URLError as exc:
        if _timed_out(exc.reason) or _timed_out(exc):
            logger.info("llm_http vendor=%s status=timeout", vendor)
            return {"ok": False, "reason": f"{vendor}_timeout"}
        logger.info("llm_http vendor=%s status=network", vendor)
        return {"ok": False, "reason": "network_error"}
    except (socket.timeout, TimeoutError):
        logger.info("llm_http vendor=%s status=timeout", vendor)
        return {"ok": False, "reason": f"{vendor}_timeout"}
    except Exception:
        logger.info("llm_http vendor=%s status=error", vendor)
        return {"ok": False, "reason": "llm_error"}
    if status < 200 or status >= 300:
        return _http_failure(vendor, status)
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        logger.info("llm_http vendor=%s status=bad_json", vendor)
        return {"ok": False, "reason": "llm_error"}
    if not isinstance(parsed, dict):
        return {"ok": False, "reason": "llm_error"}
    logger.info("llm_http vendor=%s status=%s", vendor, status)
    return {"ok": True, "status": status, "payload": parsed}


def token_pair(raw_in: Any, raw_out: Any) -> tuple[int, int] | None:
    try:
        return int(raw_in), int(raw_out)
    except (TypeError, ValueError):
        return None


def _http_failure(vendor: str, code: int) -> dict[str, Any]:
    logger.info("llm_http vendor=%s status=%s", vendor, code)
    if code == 401:
        return {"ok": False, "reason": f"{vendor}_unauthorized"}
    if code == 429:
        return {"ok": False, "reason": f"{vendor}_rate_limited"}
    if code >= 500:
        return {"ok": False, "reason": f"{vendor}_unavailable"}
    return {"ok": False, "reason": "llm_error"}


def _timed_out(value: Any) -> bool:
    if isinstance(value, (socket.timeout, TimeoutError)):
        return True
    return "timed out" in str(value).lower()
