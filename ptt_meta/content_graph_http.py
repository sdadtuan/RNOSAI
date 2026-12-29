"""Content Agent Đợt 2A: HTTP transport tới Graph (urllib, không retry, không redirect)."""
from __future__ import annotations

import json
import logging
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Mapping, Optional

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_publish import PUBLISH_FLAG, REAL_FLAG
from ptt_meta.graph_reader import GRAPH_BASE, TIMEOUT_SECONDS
from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version
from ptt_meta.kill_switches import k0_env_engaged
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

CHANNEL_FLAG = "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED"
INSIGHTS_FLAG = "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED"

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
E_PATH = "content_graph_path_invalid"
E_SESSION_OBJECT = "content_graph_session_object_invalid"

PublishTransport = Callable[
    [str, str, Mapping[str, str], Optional[Mapping[str, Any]]],
    tuple[int, dict[str, Any]],
]
ChannelTransport = Callable[[str, Mapping[str, str]], tuple[int, dict[str, Any]]]

_ME_PATHS = frozenset({"/me", "/me/accounts", "/me/permissions", "/me/assigned_instagram_accounts"})


def _resolve_environ(environ: Mapping[str, str] | None) -> Mapping[str, str]:
    return os.environ if environ is None else environ


def pilot_target_ids(environ: Mapping[str, str] | None) -> frozenset[str]:
    env = _resolve_environ(environ)
    raw = env.get(PILOT_TARGETS_ENV, "")
    if not isinstance(raw, str):
        return frozenset()
    return frozenset(item.strip() for item in raw.split(",") if item.strip())


def content_real_channel_active(environ: Mapping[str, str] | None) -> bool:
    return content_real_gate_ok(environ, "channel") is None


def content_real_gate_ok(
    environ: Mapping[str, str] | None,
    flow: str,
    *,
    k0_db_active: bool | None = None,
) -> str | None:
    env = _resolve_environ(environ)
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
    if k0_db_active is True:
        return "kill_switch_active:K0"
    if not graph_api_version(env):
        return GRAPH_VERSION_UNSET
    if not str(env.get("PTT_TOKEN_VAULT_KEY") or "").strip():
        return "vault_not_configured"
    return None


def stored_job_graph_object_ids(job: Mapping[str, Any] | None) -> frozenset[str]:
    if not job:
        return frozenset()
    found: set[str] = set()
    for key in ("meta_object_id", "container_id", "creation_id"):
        value = str(job.get(key) or "").strip()
        if value:
            found.add(value)
    extra = job.get("extra_object_ids")
    if isinstance(extra, (list, tuple, frozenset, set)):
        for value in extra:
            text = str(value or "").strip()
            if text:
                found.add(text)
    elif isinstance(extra, str) and extra.strip():
        found.add(extra.strip())
    return frozenset(found)


def _session_object_format_valid(object_id: str) -> bool:
    oid = str(object_id or "").strip()
    if not oid:
        return False
    if any(ch in oid for ch in "/ \t\n\r?#") or ".." in oid:
        return False
    return True


def _session_root_prefix_allowed(object_id: str, *, page_id: str, ig_user_id: str) -> None:
    roots = {item for item in (page_id, ig_user_id) if item}
    if "_" not in object_id:
        return
    prefix = object_id.split("_", 1)[0]
    if roots and prefix not in roots:
        raise ValueError(E_SESSION_OBJECT)


def _session_object_allowed(
    object_id: str,
    *,
    page_id: str,
    ig_user_id: str,
    from_response: bool = False,
) -> None:
    oid = str(object_id or "").strip()
    if not _session_object_format_valid(oid):
        raise ValueError(E_SESSION_OBJECT)
    if from_response:
        _session_root_prefix_allowed(oid, page_id=page_id, ig_user_id=ig_user_id)
        return
    if oid.isdigit():
        raise ValueError(E_SESSION_OBJECT)
    if "_" not in oid:
        raise ValueError(E_SESSION_OBJECT)
    _session_root_prefix_allowed(oid, page_id=page_id, ig_user_id=ig_user_id)


def preload_session_objects(
    session: "SessionPublishTransport",
    job: Mapping[str, Any] | None,
) -> None:
    for oid in stored_job_graph_object_ids(job):
        if _session_object_format_valid(str(oid)):
            session.preload_stored_object(str(oid))
        else:
            logger.warning("content graph skip invalid stored object id")


def target_in_pilot_allowlist(
    environ: Mapping[str, str] | None,
    target: Mapping[str, Any] | None,
) -> bool:
    allowed = pilot_target_ids(environ)
    page_id = str((target or {}).get("page_id") or "")
    ig_user_id = str((target or {}).get("ig_user_id") or "")
    return (page_id in allowed) or (ig_user_id in allowed)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        raise urllib.error.HTTPError(req.full_url, code, msg, headers, fp)


def _safe_path_only(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    raw_path = parsed.path or "/"
    if "%2e" in raw_path.lower() or "%2E" in raw_path:
        raise ValueError(E_PATH)
    parts = raw_path.strip("/").split("/")
    if parts and parts[0].startswith("v"):
        parts = parts[1:]
    normalized: list[str] = []
    for part in parts:
        segment = urllib.parse.unquote(part)
        if segment in ("", "."):
            continue
        if segment == ".." or "/" in segment:
            raise ValueError(E_PATH)
        normalized.append(segment)
    return "/" + "/".join(normalized) if normalized else "/"


def _first_object_segment(url: str) -> str:
    path = _safe_path_only(url)
    body = path.strip("/")
    return body.split("/", 1)[0] if body else ""


def _reject_token_in_mapping(values: Mapping[str, Any] | None) -> None:
    if not values:
        return
    for key, value in values.items():
        if str(key).lower() == "access_token":
            raise ValueError(E_BODY_TOKEN)
        if isinstance(value, str) and "access_token" in value.lower():
            raise ValueError(E_BODY_TOKEN)


def _read_limited(stream: Any, *, limit: int = MAX_RESPONSE_BYTES) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        piece = stream.read(65536)
        if not piece:
            break
        total += len(piece)
        if total > limit:
            raise ValueError(E_RESPONSE)
        chunks.append(piece)
    return b"".join(chunks)


class SessionPublishTransport:
    """Scoped publish transport; session object ids are allowed only after allowlisted root."""

    def __init__(
        self,
        http: "ContentGraphHttp",
        allowed_targets: frozenset[str],
        *,
        page_id: str = "",
        ig_user_id: str = "",
        flow: str = "publish",
    ) -> None:
        self._http = http
        self._allowed = allowed_targets
        self._page_id = page_id
        self._ig_user_id = ig_user_id
        self._flow = flow
        self._session_ids: set[str] = set()

    def preload_stored_object(self, object_id: str) -> None:
        oid = str(object_id or "").strip()
        if not _session_object_format_valid(oid):
            raise ValueError(E_SESSION_OBJECT)
        _session_root_prefix_allowed(oid, page_id=self._page_id, ig_user_id=self._ig_user_id)
        self._session_ids.add(oid)

    def register_object(self, object_id: str, *, from_response: bool = False) -> None:
        oid = str(object_id or "").strip()
        _session_object_allowed(
            oid, page_id=self._page_id, ig_user_id=self._ig_user_id, from_response=from_response,
        )
        self._session_ids.add(oid)

    def __call__(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: Mapping[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        return self._http._publish_call(
            method,
            url,
            headers,
            body,
            allowed=self._allowed,
            page_id=self._page_id,
            ig_user_id=self._ig_user_id,
            extra=frozenset(self._session_ids),
            flow=self._flow,
        )


class ContentGraphHttp:
    def __init__(
        self,
        *,
        environ: Mapping[str, str] | None = None,
        base_url: str = GRAPH_BASE,
        timeout: float = TIMEOUT_SECONDS,
        opener: Callable[..., Any] | None = None,
    ) -> None:
        self._environ = environ
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._opener = opener or urllib.request.build_opener(_NoRedirect()).open
        self.request_count = 0

    def _environ_live(self) -> Mapping[str, str]:
        return _resolve_environ(self._environ)

    @staticmethod
    def _effective_port(parsed: urllib.parse.ParseResult) -> int:
        if parsed.port is not None:
            return int(parsed.port)
        if parsed.scheme == "https":
            return 443
        if parsed.scheme == "http":
            return 80
        return 0

    def _assert_runtime_host(self, url: str) -> None:
        parsed = urllib.parse.urlparse(url)
        base = urllib.parse.urlparse(self.base_url)
        if parsed.scheme != base.scheme or parsed.hostname != base.hostname:
            raise ValueError(E_HOST)
        if self._effective_port(parsed) != self._effective_port(base):
            raise ValueError(E_HOST)

    def _remap_graph_url(self, url: str) -> str:
        parsed = urllib.parse.urlparse(url)
        base = urllib.parse.urlparse(self.base_url)
        if base.hostname in {None, "graph.facebook.com"}:
            return url
        if parsed.hostname not in {"graph.facebook.com", "graph.instagram.com"}:
            return url
        port = f":{base.port}" if base.port else ""
        netloc = f"{base.hostname}{port}"
        return urllib.parse.urlunparse((
            base.scheme, netloc, parsed.path, parsed.params, parsed.query, parsed.fragment,
        ))

    def _send(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: bytes | None,
    ) -> tuple[int, dict[str, Any]]:
        self.request_count += 1
        url = self._remap_graph_url(url)
        self._assert_runtime_host(url)
        parsed = urllib.parse.urlparse(url)
        _safe_path_only(url)
        _reject_token_in_mapping(dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)))
        req = urllib.request.Request(url, data=body, method=method.upper())
        for key, value in headers.items():
            req.add_header(key, value)
        try:
            with self._opener(req, timeout=self.timeout) as resp:
                status = int(getattr(resp, "status", resp.getcode()))
                if 300 <= status < 400:
                    raise ValueError(E_REDIRECT)
                raw = _read_limited(resp)
        except urllib.error.HTTPError as exc:
            if 300 <= exc.code < 400:
                raise ValueError(E_REDIRECT) from exc
            fp = exc.fp
            try:
                raw = _read_limited(fp) if fp is not None else b""
            except ValueError:
                raise
            except Exception as exc2:
                raise ValueError(E_RESPONSE) from exc2
            try:
                payload = json.loads(raw.decode("utf-8", errors="replace"))
            except Exception:
                payload = {}
            if not isinstance(payload, dict):
                payload = {}
            logger.warning(
                "content graph http %s %s",
                exc.code,
                mask_text(str((payload.get("error") or {}).get("code", ""))),
            )
            return exc.code, payload
        except (TimeoutError, urllib.error.URLError, ConnectionResetError, ConnectionError, OSError) as exc:
            logger.warning("content graph transport error: %s", mask_text(type(exc).__name__))
            raise
        try:
            payload = json.loads(raw.decode("utf-8", errors="replace"))
        except json.JSONDecodeError as exc:
            raise ValueError(E_RESPONSE) from exc
        if not isinstance(payload, dict):
            raise ValueError(E_RESPONSE)
        if status >= 500:
            logger.warning("content graph 5xx: %s", status)
        return status, payload

    def _allowed_path(
        self,
        url: str,
        *,
        allowed: frozenset[str],
        page_id: str,
        ig_user_id: str,
        extra: frozenset[str],
        me_ok: bool,
    ) -> bool:
        path = _safe_path_only(url)
        segment = _first_object_segment(url)
        roots = {item for item in (page_id, ig_user_id) if item and item in allowed}
        if path in _ME_PATHS or segment == "me":
            return me_ok and bool(roots)
        if segment in roots:
            return True
        if segment in extra:
            return bool(roots)
        return False

    def _publish_call(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: Mapping[str, Any] | None,
        *,
        allowed: frozenset[str],
        page_id: str,
        ig_user_id: str,
        extra: frozenset[str],
        flow: str,
    ) -> tuple[int, dict[str, Any]]:
        refusal = content_real_gate_ok(self._environ_live(), flow)
        if refusal is not None:
            raise ConnectionError(refusal)
        roots_ok = (page_id and page_id in allowed) or (ig_user_id and ig_user_id in allowed)
        if not roots_ok:
            raise ValueError(E_PILOT_DENIED)
        if not self._allowed_path(
            url, allowed=allowed, page_id=page_id, ig_user_id=ig_user_id, extra=extra, me_ok=True,
        ):
            raise ValueError(E_PILOT_DENIED)
        _reject_token_in_mapping(body)
        upper = method.upper()
        if upper not in {"GET", "POST", "DELETE"}:
            raise ValueError(E_METHOD)
        data: bytes | None = None
        if upper == "POST" and body:
            data = urllib.parse.urlencode({k: "" if v is None else str(v) for k, v in body.items()}).encode("utf-8")
        return self._send(upper, url, headers, data)

    def session_publish_transport(
        self,
        allowed_targets: frozenset[str],
        *,
        page_id: str = "",
        ig_user_id: str = "",
        flow: str = "publish",
    ) -> SessionPublishTransport:
        return SessionPublishTransport(
            self, allowed_targets, page_id=page_id, ig_user_id=ig_user_id, flow=flow,
        )

    def publish_transport(
        self,
        allowed_targets: frozenset[str],
        *,
        page_id: str = "",
        ig_user_id: str = "",
        flow: str = "publish",
    ) -> SessionPublishTransport:
        return self.session_publish_transport(
            allowed_targets, page_id=page_id, ig_user_id=ig_user_id, flow=flow,
        )

    def channel_transport(
        self,
        allowed_targets: frozenset[str],
        *,
        me_allowed: bool = True,
    ) -> ChannelTransport:
        def _transport(url: str, headers: Mapping[str, str]) -> tuple[int, dict[str, Any]]:
            refusal = content_real_gate_ok(self._environ_live(), "channel")
            if refusal is not None:
                raise ConnectionError(refusal)
            path = _safe_path_only(url)
            if path in _ME_PATHS or path == "/me":
                if not allowed_targets or not me_allowed:
                    raise ValueError(E_PILOT_EMPTY if not allowed_targets else E_PILOT_DENIED)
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
    me_allowed: bool = True,
    k0_db_active: bool | None = None,
) -> ChannelTransport | None:
    if injected is not None:
        return injected
    if content_real_gate_ok(environ, "channel", k0_db_active=k0_db_active) is not None:
        return None
    allowed = pilot_target_ids(environ)
    return _http_client(environ, base_url=base_url).channel_transport(allowed, me_allowed=me_allowed)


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
    if not target_in_pilot_allowlist(environ, target):
        return None
    allowed = pilot_target_ids(environ)
    page_id = str(target.get("page_id") or "")
    ig_user_id = str(target.get("ig_user_id") or "")
    session = _http_client(environ, base_url=base_url).session_publish_transport(
        allowed, page_id=page_id, ig_user_id=ig_user_id, flow=flow,
    )
    preload_session_objects(session, job)
    return session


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
    if not target_in_pilot_allowlist(environ, target):
        return None
    allowed = pilot_target_ids(environ)
    page_id = str((target or {}).get("page_id") or "")
    ig_user_id = str((target or {}).get("ig_user_id") or "")
    session = _http_client(environ, base_url=base_url).session_publish_transport(
        allowed, page_id=page_id, ig_user_id=ig_user_id, flow=flow,
    )
    preload_session_objects(session, job)
    return session


def channel_k0_db_blocks(cur: Any) -> bool | None:
    """True if K0 active, False if not; None if the DB check could not run (permissions, etc.)."""
    from ptt_meta.kill_switches import K0_ACTIVE_SQL

    try:
        cur.execute(K0_ACTIVE_SQL)
        row = cur.fetchone()
    except Exception:
        return None
    return bool(row and row[0])