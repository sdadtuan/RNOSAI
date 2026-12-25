"""E7 channel reader. GET only, graph.facebook.com only, injectable transport, no default network.

The token goes in the Authorization header, never in the URL. Paths already called are recorded
so tests can assert that /me is never used as an Instagram user id and graph.instagram.com is never called.
"""
from __future__ import annotations

import re
from typing import Any, Callable, Mapping
from urllib.parse import urlencode, urlparse

from ptt_meta.graph_reader import OBJECT_ID
from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version

GRAPH_HOST = "graph.facebook.com"
Transport = Callable[[str, Mapping[str, str]], tuple[int, dict[str, Any]]]

_ME_LIST = frozenset({
    "/me/assigned_instagram_accounts",
    "/me/accounts",
    "/me/permissions",
})
_ME_SELF = "/me"


class ChannelGraphError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _version(environ: Mapping[str, str] | None) -> str:
    version = graph_api_version(environ)
    if not version:
        raise ChannelGraphError(GRAPH_VERSION_UNSET)
    return version


class ChannelGraphReader:
    """No transport means no network. Callers treat that as unverified."""

    def __init__(
        self,
        *,
        transport: Transport | None = None,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self.transport = transport
        self.environ = environ
        self.paths: list[str] = []

    @property
    def available(self) -> bool:
        return self.transport is not None

    def get(self, path: str, token: str, fields: str | None = None) -> dict[str, Any]:
        if self.transport is None:
            raise ChannelGraphError("transport_missing")
        clean = path if path.startswith("/") else f"/{path}"
        self._assert_path(clean)
        version = _version(self.environ)
        query = f"?{urlencode({'fields': fields})}" if fields else ""
        url = f"https://{GRAPH_HOST}/{version}{clean}{query}"
        parsed = urlparse(url)
        if parsed.hostname != GRAPH_HOST:
            raise ChannelGraphError("graph_host_invalid")
        headers = {"Authorization": f"OAuth {token}"}
        self.paths.append(clean)
        status, body = self.transport(url, headers)
        payload = body if isinstance(body, dict) else {}
        if status >= 400 or payload.get("error"):
            err = payload.get("error") if isinstance(payload.get("error"), dict) else {}
            code = int(err.get("code") or 0)
            if code == 190 or payload.get("is_valid") is False:
                raise ChannelGraphError("token_invalid")
            raise ChannelGraphError("connection_error")
        return payload

    def _assert_path(self, path: str) -> None:
        if path in _ME_LIST or path == _ME_SELF:
            return
        segment = path.lstrip("/")
        if "/" in segment or not OBJECT_ID.fullmatch(segment):
            raise ChannelGraphError("object_id_invalid")

    def me_id(self, token: str) -> str:
        body = self.get("/me", token, "id")
        return str(body.get("id") or "")

    def assigned_instagram_ids(self, token: str) -> list[str]:
        body = self.get("/me/assigned_instagram_accounts", token, "id")
        rows = body.get("data") if isinstance(body.get("data"), list) else []
        return [str(row.get("id")) for row in rows if isinstance(row, dict) and row.get("id")]

    def pages(self, token: str) -> list[dict[str, Any]]:
        body = self.get("/me/accounts", token, "id,name,tasks,access_token")
        rows = body.get("data") if isinstance(body.get("data"), list) else []
        return [row for row in rows if isinstance(row, dict)]

    def permissions(self, token: str) -> list[str]:
        body = self.get("/me/permissions", token)
        rows = body.get("data") if isinstance(body.get("data"), list) else []
        granted: list[str] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            if str(row.get("status") or "") == "granted" and row.get("permission"):
                granted.append(str(row["permission"]))
        return granted

    def page(self, token: str, page_id: str) -> dict[str, Any]:
        if not OBJECT_ID.fullmatch(page_id):
            raise ChannelGraphError("object_id_invalid")
        return self.get(f"/{page_id}", token, "id,name,tasks,instagram_business_account,page_ppa_status")

    def ig_account(self, token: str, ig_user_id: str) -> dict[str, Any]:
        if not OBJECT_ID.fullmatch(ig_user_id):
            raise ChannelGraphError("object_id_invalid")
        return self.get(f"/{ig_user_id}", token, "id,username,account_type,name")
