"""Signed internal routes for Content Agent E9.

Flag off answers 404 before any database access, body parse, or token decrypt.
Staff routes refuse kind=client. Unexpected errors are logged with masking and return 500.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Mapping

from ptt_meta.content_breaker import ContentBreaker
from ptt_meta.content_kill import ContentKill, safety_enabled
from ptt_meta.content_post_requests import ContentPostRequests
from ptt_meta.content_publish import ContentPublish, PublishError
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

_ID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID = re.compile(rf"^{_ID}$")

STAFF_ROUTES = (
    ("GET", re.compile(r"^/content-safety/me$")),
    ("GET", re.compile(r"^/content-safety/kill-switches$")),
    ("POST", re.compile(r"^/content-safety/kill-switches/activate$")),
    ("POST", re.compile(r"^/content-safety/kill-switches/deactivate$")),
    ("GET", re.compile(r"^/content-safety/kill-switches/report$")),
    ("GET", re.compile(r"^/content-safety/breakers$")),
    ("POST", re.compile(r"^/content-safety/breakers/reset$")),
    ("GET", re.compile(r"^/content-safety/post-requests$")),
    ("POST", re.compile(r"^/content-safety/post-requests$")),
    ("POST", re.compile(r"^/content-safety/post-requests/(?P<request_id>[^/]+)/approve$")),
    ("POST", re.compile(r"^/content-safety/post-requests/(?P<request_id>[^/]+)/reject$")),
    ("POST", re.compile(r"^/content-safety/post-requests/(?P<request_id>[^/]+)/execute$")),
    ("POST", re.compile(r"^/content-safety/post-requests/(?P<request_id>[^/]+)/cancel$")),
)


def _match(method: str, path: str) -> tuple[bool, dict[str, str], bool]:
    known = False
    for route_method, pattern in STAFF_ROUTES:
        found = pattern.fullmatch(path)
        if found:
            known = True
            if route_method == method.upper():
                return True, found.groupdict(), True
    return False, {}, known


def dispatch_safety(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                    body: bytes) -> tuple[int, dict[str, Any]]:
    if not safety_enabled(getattr(deps, "environ", None)):
        return 404, {"error": "content_safety_disabled"}
    matched, params, known = _match(method, path)
    if not matched:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    if params.get("request_id") and not _UUID.fullmatch(params["request_id"]):
        return 400, {"error": "invalid_id"}
    for key in ("client_id", "target_id", "job_id"):
        value = str(query.get(key) or "")
        if value and not _UUID.fullmatch(value):
            return 400, {"error": "invalid_id"}
    if deps.connect is None:
        return 503, {"error": "content_unavailable"}
    payload: dict[str, Any] = {}
    if method.upper() == "POST":
        try:
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return 400, {"error": "body_invalid"}
        if not isinstance(payload, dict):
            return 400, {"error": "body_invalid"}
        payload.pop("tenant_id", None)
        for key in ("client_id", "target_id", "job_id"):
            value = str(payload.get(key) or "")
            if value and not _UUID.fullmatch(value):
                return 400, {"error": "invalid_id"}
    service = ContentPublish(
        deps.connect,
        clock=getattr(deps, "clock", None),
        environ=getattr(deps, "environ", None),
        decrypt=getattr(deps, "content_publish_decrypt", None),
        media_url=getattr(deps, "content_publish_media_url", None),
        transport=getattr(deps, "content_publish_transport", None),
    )
    kill = ContentKill(service)
    breaker = ContentBreaker(service)
    posts = ContentPostRequests(service, transport=getattr(deps, "content_publish_transport", None))
    try:
        return _staff(kill, breaker, posts, who, method, path, params, payload)
    except PublishError as exc:
        return exc.status, {"error": exc.code, **exc.extra}
    except Exception as exc:
        logger.exception("content safety failed: %s", mask_text(type(exc).__name__))
        return 500, {"error": "content_safety_failed"}


def _staff(kill: ContentKill, breaker: ContentBreaker, posts: ContentPostRequests, who: Any,
           method: str, path: str, params: Mapping[str, str], payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    tenant = who.tenant
    actor = who.actor
    scope = who.client_scope
    if path == "/content-safety/me":
        return 200, {"ok": True, **kill.me(tenant, actor, client_scope=scope)}
    if path == "/content-safety/kill-switches" and method.upper() == "GET":
        return 200, {"ok": True, **kill.list_switches(tenant, actor, client_scope=scope)}
    if path == "/content-safety/kill-switches/activate":
        return 200, {"ok": True, "switch": kill.activate(tenant, actor, payload, client_scope=scope)}
    if path == "/content-safety/kill-switches/deactivate":
        return 200, {"ok": True, "switch": kill.deactivate(tenant, actor, payload, client_scope=scope)}
    if path == "/content-safety/kill-switches/report":
        return 200, {"ok": True, **kill.report(tenant, actor, client_scope=scope)}
    if path == "/content-safety/breakers" and method.upper() == "GET":
        return 200, {"ok": True, **breaker.list_breakers(tenant, actor, client_scope=scope)}
    if path == "/content-safety/breakers/reset":
        return 200, {"ok": True, "breaker": breaker.reset(tenant, actor, payload, client_scope=scope)}
    if path == "/content-safety/post-requests" and method.upper() == "GET":
        return 200, {"ok": True, **posts.list_requests(tenant, actor, client_scope=scope)}
    if path == "/content-safety/post-requests" and method.upper() == "POST":
        return 200, {"ok": True, "request": posts.create(tenant, actor, payload, client_scope=scope)}
    if path.endswith("/approve"):
        return 200, {"ok": True, "request": posts.decide(
            tenant, actor, params["request_id"], approve=True,
            note=str(payload.get("note") or ""), client_scope=scope,
        )}
    if path.endswith("/reject"):
        return 200, {"ok": True, "request": posts.decide(
            tenant, actor, params["request_id"], approve=False,
            note=str(payload.get("note") or ""), client_scope=scope,
        )}
    if path.endswith("/execute"):
        return 200, {"ok": True, "request": posts.execute(
            tenant, actor, params["request_id"], client_scope=scope,
        )}
    if path.endswith("/cancel"):
        return 200, {"ok": True, "request": posts.cancel(
            tenant, actor, params["request_id"], client_scope=scope,
        )}
    return 404, {"error": "not_found"}
