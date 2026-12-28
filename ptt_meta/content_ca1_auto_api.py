"""Signed internal routes for Content Agent E11.

Flag off answers 404 before any database access, body parse, or token decrypt.
Staff routes refuse kind=client. Unexpected errors are logged with masking and return 500.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Mapping

from ptt_meta.content_ca1_auto import DISABLED, Ca1AutoError, ContentCa1Auto, ca1_auto_enabled
from ptt_meta.content_publish import PublishError
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

_ID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID = re.compile(rf"^{_ID}$")

STAFF_ROUTES = (
    ("GET", re.compile(r"^/content-ca1-auto/me$")),
    ("GET", re.compile(r"^/content-ca1-auto/log$")),
    ("GET", re.compile(r"^/content-ca1-auto/trust-scores$")),
    ("GET", re.compile(r"^/content-ca1-auto/jobs$")),
    ("POST", re.compile(r"^/content-ca1-auto/trust-scores/(?P<trust_id>[^/]+)/reenable$")),
    ("POST", re.compile(r"^/content-ca1-auto/jobs/(?P<job_id>[^/]+)/quick-takedown$")),
    ("POST", re.compile(r"^/content-ca1-auto/jobs/(?P<job_id>[^/]+)/cancel$")),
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


def dispatch_ca1_auto(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                      body: bytes) -> tuple[int, dict[str, Any]]:
    if not ca1_auto_enabled(getattr(deps, "environ", None)):
        return 404, {"error": DISABLED}
    matched, params, known = _match(method, path)
    if not matched:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    for key in ("trust_id", "job_id"):
        if params.get(key) and not _UUID.fullmatch(params[key]):
            return 400, {"error": "invalid_id"}
    client_id = str(query.get("client_id") or "")
    if client_id and not _UUID.fullmatch(client_id):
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
    service = ContentCa1Auto(
        deps.connect,
        clock=getattr(deps, "clock", None),
        environ=getattr(deps, "environ", None),
        decrypt=getattr(deps, "content_publish_decrypt", None),
        media_url=getattr(deps, "content_publish_media_url", None),
        transport=getattr(deps, "content_publish_transport", None),
    )
    try:
        return _staff(service, who, method, path, params, query, payload)
    except Ca1AutoError as exc:
        return exc.status, {"error": exc.code, **exc.extra}
    except PublishError as exc:
        return exc.status, {"error": exc.code, **exc.extra}
    except Exception as exc:
        logger.exception("content ca1 auto failed: %s", mask_text(type(exc).__name__))
        return 500, {"error": "content_ca1_auto_failed"}


def _staff(service: ContentCa1Auto, who: Any, method: str, path: str, params: Mapping[str, str],
           query: Mapping[str, str], payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    tenant = who.tenant
    actor = who.actor
    scope = who.client_scope
    if path == "/content-ca1-auto/me":
        return 200, {"ok": True, **service.me(tenant, actor, client_scope=scope)}
    if path == "/content-ca1-auto/log":
        if scope not in ("*",) and not scope:
            return 200, {"ok": True, "rows": []}
        return 200, {"ok": True, **service.list_log(
            tenant, actor, str(query.get("client_id") or ""), client_scope=scope,
        )}
    if path == "/content-ca1-auto/trust-scores":
        if scope not in ("*",) and not scope:
            return 200, {"ok": True, "rows": []}
        return 200, {"ok": True, **service.list_trust(
            tenant, actor, str(query.get("client_id") or ""), client_scope=scope,
        )}
    if path == "/content-ca1-auto/jobs":
        if scope not in ("*",) and not scope:
            return 200, {"ok": True, "rows": []}
        return 200, {"ok": True, **service.list_jobs(
            tenant, actor, str(query.get("client_id") or ""), client_scope=scope,
        )}
    if path.endswith("/reenable"):
        return 200, {"ok": True, **service.reenable(
            tenant, actor, params["trust_id"], str(payload.get("reason") or ""), client_scope=scope,
        )}
    if path.endswith("/quick-takedown"):
        return 200, {"ok": True, "request": service.quick_takedown(
            tenant, actor, params["job_id"], str(payload.get("reason") or ""), client_scope=scope,
        )}
    if path.endswith("/cancel"):
        return 200, {"ok": True, "job": service.cancel_job(
            tenant, actor, params["job_id"], reason=str(payload.get("reason") or ""), client_scope=scope,
        )}
    return 404, {"error": "not_found"}
