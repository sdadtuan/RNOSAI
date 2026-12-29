"""E8 Page/IG writer. Injectable transport, no default network, graph.facebook.com only.

The token goes in the Authorization header, never in the URL. Request paths are recorded
without query strings so tests can assert that /me is never used as an Instagram user id
and graph.instagram.com is never called. PUBLISH_REAL_ENABLED does not open a network path.
"""
from __future__ import annotations

import re
from typing import Any, Callable, Mapping, Optional
from urllib.parse import urlencode, urlparse

from ptt_meta.content_graph_http import (
    E_BODY_TOKEN,
    E_HOST,
    E_METHOD,
    E_PATH,
    E_PILOT_DENIED,
    E_PILOT_EMPTY,
    E_REAL_OFF,
    E_REDIRECT,
    E_RESPONSE,
    E_SESSION_OBJECT,
)
from ptt_meta.graph_reader import OBJECT_ID
from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version

GRAPH_HOST = "graph.facebook.com"
Transport = Callable[[str, str, Mapping[str, str], Optional[Mapping[str, Any]]], tuple[int, dict[str, Any]]]

_PATH = re.compile(r"^/[A-Za-z0-9_./]+$")


class PublishGraphError(Exception):
    def __init__(self, code: str, *, http_status: int | None = None,
                 meta_code: int | None = None, meta_subcode: int | None = None,
                 message: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.http_status = http_status
        self.meta_code = meta_code
        self.meta_subcode = meta_subcode
        self.message = message


def _version(environ: Mapping[str, str] | None) -> str:
    version = graph_api_version(environ)
    if not version:
        raise PublishGraphError(GRAPH_VERSION_UNSET)
    return version


class PublishGraphClient:
    """No transport means no network. Callers treat that as hold_reason=transport_missing."""

    def __init__(
        self,
        *,
        transport: Transport | None = None,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self.transport = transport
        self.environ = environ
        self.requests: list[dict[str, Any]] = []

    @property
    def available(self) -> bool:
        return self.transport is not None

    def request(
        self,
        method: str,
        path: str,
        token: str,
        body: Mapping[str, Any] | None = None,
        *,
        query: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        if self.transport is None:
            raise PublishGraphError("transport_missing")
        clean = path if path.startswith("/") else f"/{path}"
        self._assert_path(clean, method)
        version = _version(self.environ)
        suffix = f"?{urlencode(dict(query))}" if query else ""
        url = f"https://{GRAPH_HOST}/{version}{clean}{suffix}"
        parsed = urlparse(url)
        if parsed.hostname != GRAPH_HOST:
            raise PublishGraphError("graph_host_invalid")
        headers = {"Authorization": f"OAuth {token}"}
        self.requests.append({"method": method.upper(), "path": clean})
        upper = method.upper()
        try:
            status, payload = self.transport(upper, url, headers, dict(body) if body else None)
        except ValueError as exc:
            raise _publish_graph_from_value(exc, upper) from exc
        except (TimeoutError, ConnectionResetError, ConnectionError, OSError) as exc:
            reason = str(exc)
            if reason in {
                E_REAL_OFF, E_PILOT_EMPTY, GRAPH_VERSION_UNSET, "vault_not_configured",
                "transport_missing", "kill_switch_active:K0",
            }:
                raise PublishGraphError("transport_missing") from exc
            raise PublishGraphError("transport_unknown") from exc
        data = payload if isinstance(payload, dict) else {}
        if status >= 500 and upper in {"POST", "DELETE"}:
            raise PublishGraphError("transport_unknown", http_status=status)
        if status >= 400 or data.get("error"):
            err = data.get("error") if isinstance(data.get("error"), dict) else {}
            code = int(err.get("code") or 0) or None
            sub = int(err.get("error_subcode") or 0) or None
            message = str(err.get("message") or "")
            if code == 190:
                raise PublishGraphError(
                    "token_invalid", http_status=status, meta_code=code, meta_subcode=sub, message=message,
                )
            raise PublishGraphError(
                "graph_error", http_status=status, meta_code=code, meta_subcode=sub, message=message,
            )
        if upper == "POST":
            object_id = str(data.get("post_id") or data.get("id") or data.get("video_id") or "")
            if object_id and hasattr(self.transport, "register_object"):
                try:
                    self.transport.register_object(object_id, from_response=True)
                except ValueError:
                    raise PublishGraphError("transport_unknown") from None
        return data

    def _assert_path(self, path: str, method: str) -> None:
        if not _PATH.fullmatch(path):
            raise PublishGraphError("object_id_invalid")
        if path == "/me" or path.startswith("/me/"):
            if method.upper() != "GET" or path in {"/me/media", "/me/media_publish"}:
                raise PublishGraphError("ig_user_id_invalid")
            raise PublishGraphError("ig_user_id_invalid")
        first = path.lstrip("/").split("/", 1)[0]
        if first != "me" and not OBJECT_ID.fullmatch(first) and first not in {"me"}:
            if not re.fullmatch(r"[A-Za-z0-9_]+", first):
                raise PublishGraphError("object_id_invalid")


def _publish_graph_from_value(exc: ValueError, method: str) -> PublishGraphError:
    msg = str(exc)
    write = method in {"POST", "DELETE"}
    if msg == E_PILOT_DENIED:
        return PublishGraphError("content_pilot_target_denied")
    if msg in {E_BODY_TOKEN, E_SESSION_OBJECT}:
        return PublishGraphError(
            "graph_body_token_forbidden" if msg == E_BODY_TOKEN else "object_id_invalid",
        )
    if msg in {E_HOST, E_METHOD, E_PATH}:
        return PublishGraphError("graph_host_invalid" if msg == E_HOST else "object_id_invalid")
    if msg in {E_REDIRECT, E_RESPONSE} or (write and msg in {E_HOST, E_METHOD, E_PATH}):
        return PublishGraphError("transport_unknown")
    if write:
        return PublishGraphError("transport_unknown")
    return PublishGraphError("graph_error")
