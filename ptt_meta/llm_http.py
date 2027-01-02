"""Shared HTTP POST for vendor transports. Never logs the key, the prompt, or the response body."""
from __future__ import annotations

import json
import logging
import socket
import threading
import time
import urllib.request
from contextlib import contextmanager
from typing import Any, Iterator
from urllib.error import HTTPError, URLError
from urllib.request import Request

TIMEOUT_SECONDS = 30
# Hard limit for one generation, primary vendor and every fallback together.
# services/ptt-crm-api/src/meta-agent/meta-gd3-forward.ts waits longer than this.
TOTAL_BUDGET_SECONDS = 90
MIN_ATTEMPT_SECONDS = 1.0
logger = logging.getLogger("ptt_meta.llm_http")
_BUDGET = threading.local()


@contextmanager
def time_budget(seconds: float | None = None) -> Iterator[None]:
    """Every post_json on this thread inside the block shares one deadline."""
    previous = getattr(_BUDGET, "deadline", None)
    _BUDGET.deadline = time.monotonic() + (TOTAL_BUDGET_SECONDS if seconds is None else seconds)
    try:
        yield
    finally:
        _BUDGET.deadline = previous


def budget_left() -> float | None:
    deadline = getattr(_BUDGET, "deadline", None)
    return None if deadline is None else deadline - time.monotonic()


def _exchange(request: Request, timeout: float) -> tuple[int, bytes]:
    with urllib.request.urlopen(request, timeout=timeout) as response:
        status = int(getattr(response, "status", None) or response.getcode() or 0)
        return status, response.read()


def _exchange_within(request: Request, timeout: float) -> tuple[int, bytes]:
    """urlopen's timeout applies per socket operation, so the wall clock is enforced from outside."""
    box: dict[str, Any] = {}

    def run() -> None:
        try:
            box["value"] = _exchange(request, timeout)
        except BaseException as exc:  # noqa: BLE001 - re-raised in the caller
            box["error"] = exc

    worker = threading.Thread(target=run, name="llm-http", daemon=True)
    worker.start()
    worker.join(timeout)
    if worker.is_alive():
        raise TimeoutError("llm deadline")
    if "error" in box:
        raise box["error"]
    return box["value"]


def post_json(url: str, headers: dict[str, str], payload: dict[str, Any], *, vendor: str) -> dict[str, Any]:
    """Return {ok, status, payload} or {ok: False, reason}. The vendor body is never returned."""
    body = json.dumps(payload).encode("utf-8")
    request = Request(url, data=body, method="POST", headers=headers)
    left = budget_left()
    try:
        if left is None:
            status, raw = _exchange(request, TIMEOUT_SECONDS)
        elif left <= 0:
            raise TimeoutError("llm deadline")
        else:
            status, raw = _exchange_within(request, min(TIMEOUT_SECONDS, left))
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
