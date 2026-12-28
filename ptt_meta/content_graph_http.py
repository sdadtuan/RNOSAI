"""Content Agent Đợt 2A: HTTP transport tới Graph (urllib, không retry, không redirect).

Chỉ dùng khi cổng fail-closed đạt. Token chỉ trong header Authorization. Runtime mặc định
https://graph.facebook.com; tests có thể tiêm base_url localhost.
"""
from __future__ import annotations

import json
import logging
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Mapping, MutableMapping, Optional

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_publish import PUBLISH_FLAG, REAL_FLAG

CHANNEL_FLAG = "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED"
INSIGHTS_FLAG = "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED"
from ptt_meta.graph_reader import GRAPH_BASE, TIMEOUT_SECONDS
from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version
from ptt_meta.kill_switches import k0_env_engaged
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

PILOT_TARGETS_ENV = "PTT_META_CONTENT_PILOT_TARGET_IDS"
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
E_PILOT_EMPTY = "content_pilot_targets_empty"
E_PILOT_DENIED = "content_pilot_target_denied"
E_REAL_OFF = "content_real_transport_off"
E_BODY_TOKEN = "content_graph_body_token_forbidden"
E_HOST = "content_graph_host_invalid"
E_REDIRECT = "content_graph_redirect"
E_METHOD = "content_graph_method_invalid"
E_RESPONSE = "content_graph_response_invalid"

PublishTransport = Callable[
    [str, str, Mapping[str, str], Optional[Mapping[str, Any]]],
    tuple[int, dict[str, Any]],
]
ChannelTransport = Callable[[str, Mapping[str, str]], tuple[int, dict[str, Any]]]

_ME_PATHS = frozenset({"/me", "/me/accounts", "/me/permissions", "/me/assigned_instagram_accounts"})


def pilot_target_ids(environ: Mapping[str, str] | None) -> frozenset[str]:
    raw = (environ or {}).get(PILOT_TARGETS_ENV, "") if environ is not None else ""
    if not isinstance(raw, str):
        return frozenset()
    parts = [item.strip() for item in raw.split(",") if item.strip()]
    return frozenset(parts)


def content_real_channel_active(environ: Mapping[str, str] | None) -> bool:
    return content_real_gate_ok(environ, "channel") is None


def content_real_gate_ok(environ: Mapping[str, str] | None, flow: str) -> str | None:
    """None when every check passes; otherwise an internal refusal code."""
    env = environ or {}
    if not content_flag_enabled(REAL_FLAG, env):
        return E_REAL_OFF
    if flow == "channel":
        if not content_flag_enabled(CHANNEL_FLAG, env):
            return E_REAL_OFF
    elif flow == "insights":
        if not content_flag_enabled(INSIGHTS_FLAG, env):
            return E_REAL_OFF
    else:
        if not content_flag_enabled(PUBLISH_FLAG, env):
            return E_REAL_OFF
    if not pilot_target_ids(env):
        return E_PILOT_EMPTY
    if k0_env_engaged(env):
        return "kill_switch_active:K0"
    if not graph_api_version(env):
        return GRAPH_VERSION_UNSET
    vault_key = str(env.get("PTT_TOKEN_VAULT_KEY") or "").strip()
    if not vault_key:
        return "vault_not_configured"
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        raise urllib.error.HTTPError(req.full_url, code, msg, headers, fp)


def _first_object_segment(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    parts = parsed.path.strip("/").split("/")
    if parts and parts[0].startswith("v"):
        parts = parts[1:]
    return parts[0] if parts else ""


def _path_only(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    parts = parsed.path.strip("/").split("/")
    if parts and parts[0].startswith("v"):
        parts = parts[1:]
    return "/" + "/".join(parts) if parts else "/"


def _reject_token_in_mapping(values: Mapping[str, Any] | None) -> None:
    if not values:
        return
    for key, value in values.items():
        if str(key).lower() == "access_token":
            raise ValueError(E_BODY_TOKEN)
        if isinstance(value, str) and "access_token" in value.lower():
            raise ValueError(E_BODY_TOKEN)


class ContentGraphHttp:
  def __init__(
    self,
    *,
    environ: Mapping[str, str] | None = None,
    base_url: str = GRAPH_BASE,
    timeout: float = TIMEOUT_SECONDS,
    opener: Callable[..., Any] | None = None,
  ) -> None:
    self.environ = dict(environ) if environ is not None else {}
    self.base_url = base_url.rstrip("/")
    self.timeout = timeout
    self._opener = opener or urllib.request.build_opener(_NoRedirect()).open
    self.request_count = 0

  def _assert_runtime_host(self, url: str) -> None:
    parsed = urllib.parse.urlparse(url)
    if self.base_url != GRAPH_BASE:
      if parsed.scheme not in {"http", "https"}:
        raise ValueError(E_HOST)
      return
    if parsed.scheme != "https":
      raise ValueError(E_HOST)
    if parsed.hostname != "graph.facebook.com":
      raise ValueError(E_HOST)

  def _send(
    self,
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes | None,
  ) -> tuple[int, dict[str, Any]]:
    self.request_count += 1
    self._assert_runtime_host(url)
    parsed = urllib.parse.urlparse(url)
    _reject_token_in_mapping(dict(urllib.parse.parse_qsl(parsed.query)))
    req = urllib.request.Request(url, data=body, method=method.upper())
    for key, value in headers.items():
      req.add_header(key, value)
    try:
      with self._opener(req, timeout=self.timeout) as resp:
        if 300 <= int(getattr(resp, "status", resp.getcode())) < 400:
          raise urllib.error.HTTPError(url, int(resp.status), "redirect", resp.headers, resp)
        chunks: list[bytes] = []
        total = 0
        while True:
          piece = resp.read(65536)
          if not piece:
            break
          total += len(piece)
          if total > MAX_RESPONSE_BYTES:
            raise ValueError(E_RESPONSE)
          chunks.append(piece)
        raw = b"".join(chunks).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
      if 300 <= exc.code < 400:
        raise ValueError(E_REDIRECT) from exc
      try:
        payload = json.loads(exc.read().decode("utf-8", errors="replace"))
      except Exception:
        payload = {}
      if not isinstance(payload, dict):
        payload = {}
      logger.warning("content graph http %s %s", exc.code, mask_text(str(payload.get("error", {}).get("code", ""))))
      return exc.code, payload
    except (TimeoutError, urllib.error.URLError, ConnectionResetError, ConnectionError, OSError) as exc:
      logger.warning("content graph transport error: %s", mask_text(type(exc).__name__))
      raise
    try:
      payload = json.loads(raw)
    except json.JSONDecodeError as exc:
      raise ValueError(E_RESPONSE) from exc
    if not isinstance(payload, dict):
      raise ValueError(E_RESPONSE)
    status = int(getattr(resp, "status", resp.getcode()))
    if status >= 500:
      logger.warning("content graph 5xx: %s", status)
    return status, payload

  def publish_transport(
    self,
    allowed_targets: frozenset[str],
    *,
    page_id: str = "",
    ig_user_id: str = "",
    extra_object_ids: frozenset[str] | None = None,
    flow: str = "publish",
  ) -> PublishTransport:
    extra = extra_object_ids or frozenset()
    roots = {item for item in (page_id, ig_user_id) if item}

    def _allowed(url: str) -> bool:
      segment = _first_object_segment(url)
      path = _path_only(url)
      if path in _ME_PATHS or segment == "me":
        return bool(allowed_targets & roots) or bool(allowed_targets & extra)
      if segment in allowed_targets:
        return True
      if segment in extra:
        return True
      if segment in roots and segment in allowed_targets:
        return True
      return False

    def _transport(
      method: str,
      url: str,
      headers: Mapping[str, str],
      body: Mapping[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
      refusal = content_real_gate_ok(self.environ, flow)
      if refusal is not None:
        raise ConnectionError(refusal)
      if not _allowed(url):
        raise ValueError(E_PILOT_DENIED)
      _reject_token_in_mapping(body)
      upper = method.upper()
      if upper not in {"GET", "POST", "DELETE"}:
        raise ValueError(E_METHOD)
      data: bytes | None = None
      if upper == "POST" and body:
        data = urllib.parse.urlencode({k: "" if v is None else str(v) for k, v in body.items()}).encode("utf-8")
      return self._send(upper, url, headers, data)

    return _transport

  def channel_transport(self, allowed_targets: frozenset[str]) -> ChannelTransport:
    def _transport(url: str, headers: Mapping[str, str]) -> tuple[int, dict[str, Any]]:
      refusal = content_real_gate_ok(self.environ, "channel")
      if refusal is not None:
        raise ConnectionError(refusal)
      path = _path_only(url)
      if path in _ME_PATHS or path == "/me":
        if not allowed_targets:
          raise ValueError(E_PILOT_EMPTY)
      else:
        segment = _first_object_segment(url)
        if segment not in allowed_targets:
          raise ValueError(E_PILOT_DENIED)
      return self._send("GET", url, headers, None)

    return _transport


def _http_client(environ: Mapping[str, str] | None, *, base_url: str = GRAPH_BASE) -> ContentGraphHttp:
    return ContentGraphHttp(environ=environ, base_url=base_url)


def resolve_content_channel_transport(
    environ: Mapping[str, str] | None,
    *,
    injected: ChannelTransport | None = None,
    base_url: str = GRAPH_BASE,
) -> ChannelTransport | None:
    if injected is not None:
        return injected
    if content_real_gate_ok(environ, "channel") is not None:
        return None
    allowed = pilot_target_ids(environ)
    return _http_client(environ, base_url=base_url).channel_transport(allowed)


def resolve_content_publish_transport(
    environ: Mapping[str, str] | None,
    job: Mapping[str, Any],
    target: Mapping[str, Any],
    *,
    injected: PublishTransport | None = None,
    base_url: str = GRAPH_BASE,
    flow: str = "publish",
) -> PublishTransport | None:
    if injected is not None:
        return injected
    if content_real_gate_ok(environ, flow) is not None:
        return None
    allowed = pilot_target_ids(environ)
    page_id = str(target.get("page_id") or "")
    ig_user_id = str(target.get("ig_user_id") or "")
    extra: set[str] = set()
    for key in ("meta_object_id", "container_id", "creation_id"):
        value = job.get(key)
        if value:
            extra.add(str(value))
    roots_ok = (page_id and page_id in allowed) or (ig_user_id and ig_user_id in allowed)
    if not roots_ok and not extra:
        return None
    return _http_client(environ, base_url=base_url).publish_transport(
        allowed,
        page_id=page_id,
        ig_user_id=ig_user_id,
        extra_object_ids=frozenset(extra),
        flow=flow,
    )


def resolve_content_publish_transport_optional_target(
    environ: Mapping[str, str] | None,
    *,
    target: Mapping[str, Any] | None = None,
    job: Mapping[str, Any] | None = None,
    injected: PublishTransport | None = None,
    base_url: str = GRAPH_BASE,
    flow: str = "publish",
) -> PublishTransport | None:
    if injected is not None:
        return injected
    if content_real_gate_ok(environ, flow) is not None:
        return None
    allowed = pilot_target_ids(environ)
    page_id = str((target or {}).get("page_id") or "")
    ig_user_id = str((target or {}).get("ig_user_id") or "")
    extra: set[str] = set()
    for key in ("meta_object_id", "container_id", "creation_id"):
        value = (job or {}).get(key)
        if value:
            extra.add(str(value))
    return _http_client(environ, base_url=base_url).publish_transport(
        allowed,
        page_id=page_id,
        ig_user_id=ig_user_id,
        extra_object_ids=frozenset(extra),
        flow=flow,
    )