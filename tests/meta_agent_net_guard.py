"""Block outbound network calls while testing new Meta agent modules.

Loopback (localhost, 127.0.0.1, ::1) is left alone so a local test database
can still be reached. Every other host, including Graph API and Zalo, raises
`OutboundNetworkBlocked` before DNS or a socket connect.

The guard is not thread-safe. Use it inside one test at a time.
"""
from __future__ import annotations

import socket
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from urllib.parse import urlparse

_LOOPBACK = {"localhost", "127.0.0.1", "::1"}

# Hosts of text-model APIs. The guard blocks every non-loopback host; these
# names are listed so a later allow-list cannot quietly let an LLM through.
LLM_HOST_SUFFIXES = (
    "openai.com",
    "anthropic.com",
    "generativelanguage.googleapis.com",
    "aiplatform.googleapis.com",
    "api.groq.com",
    "api.grok.com",
    "api.x.ai",
    "api.mistral.ai",
    "api.cohere.com",
    "api.cohere.ai",
    "api.together.xyz",
    "openrouter.ai",
)


class OutboundNetworkBlocked(RuntimeError):
    def __init__(self, target: object) -> None:
        self.target = target
        super().__init__(f"blocked outbound network: {target}")


def _host_text(host: object) -> str:
    return str(host).strip().lower().strip("[]")


def is_loopback_host(host: object) -> bool:
    if host is None:
        return True
    return _host_text(host) in _LOOPBACK


def is_llm_host(host: object) -> bool:
    text = _host_text(host)
    if not text:
        return False
    for suffix in LLM_HOST_SUFFIXES:
        if text == suffix or text.endswith("." + suffix):
            return True
    return False


def reject_outbound_host(host: object) -> None:
    if is_llm_host(host) or not is_loopback_host(host):
        raise OutboundNetworkBlocked(host)


def _host_from_url(url: object) -> str:
    if isinstance(url, urllib.request.Request):
        raw = url.full_url
    else:
        raw = str(getattr(url, "full_url", url))
    parsed = urlparse(raw)
    return parsed.hostname or raw


class _GuardedSocket(socket.socket):
    def connect(self, address: Any) -> None:  # type: ignore[override]
        host = address[0] if isinstance(address, tuple) else address
        reject_outbound_host(host)
        super().connect(address)

    def connect_ex(self, address: Any) -> int:  # type: ignore[override]
        host = address[0] if isinstance(address, tuple) else address
        reject_outbound_host(host)
        return super().connect_ex(address)


@contextmanager
def block_outbound_network() -> Iterator[None]:
    """Install the guard for the duration of the with-block, then restore it."""
    original_create = socket.create_connection
    original_getaddrinfo = socket.getaddrinfo
    original_urlopen = urllib.request.urlopen

    def guarded_getaddrinfo(host: object, *args: Any, **kwargs: Any) -> Any:
        reject_outbound_host(host)
        return original_getaddrinfo(host, *args, **kwargs)

    def guarded_create_connection(address: Any, *args: Any, **kwargs: Any) -> Any:
        host = address[0] if isinstance(address, tuple) else address
        reject_outbound_host(host)
        return original_create(address, *args, **kwargs)

    def guarded_urlopen(url: object, *args: Any, **kwargs: Any) -> Any:
        reject_outbound_host(_host_from_url(url))
        return original_urlopen(url, *args, **kwargs)

    restores: list[tuple[Any, str, Any]] = []

    def _patch(module: Any, attr: str, wrapper: Any) -> None:
        restores.append((module, attr, getattr(module, attr)))
        setattr(module, attr, wrapper)

    def _patch_requests() -> None:
        try:
            import requests
        except ImportError:
            return
        original = requests.sessions.Session.request

        def guarded_request(self: Any, method: str, url: object, *args: Any, **kwargs: Any) -> Any:
            reject_outbound_host(_host_from_url(url))
            return original(self, method, url, *args, **kwargs)

        _patch(requests.sessions.Session, "request", guarded_request)

    def _patch_httpx() -> None:
        try:
            import httpx
        except ImportError:
            return
        original = httpx.request

        def guarded_httpx(method: str, url: object, *args: Any, **kwargs: Any) -> Any:
            reject_outbound_host(_host_from_url(url))
            return original(method, url, *args, **kwargs)

        _patch(httpx, "request", guarded_httpx)

    _patch(socket, "socket", _GuardedSocket)
    _patch(socket, "getaddrinfo", guarded_getaddrinfo)
    _patch(socket, "create_connection", guarded_create_connection)
    _patch(urllib.request, "urlopen", guarded_urlopen)
    _patch_requests()
    _patch_httpx()
    try:
        yield
    finally:
        for module, attr, original in reversed(restores):
            setattr(module, attr, original)
