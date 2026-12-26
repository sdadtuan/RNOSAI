"""Signed internal routes for Content Agent E8.

Flag off answers 404 before any database access, body parse, or token decrypt.
Staff routes refuse kind=client. Unexpected errors are logged with masking and return 500.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Mapping

from ptt_meta.content_publish import ContentPublish, PublishError, publish_enabled
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

_ID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID = re.compile(rf"^{_ID}$")

STAFF_ROUTES = (
    ("GET", re.compile(r"^/content-publish/jobs$")),
    ("GET", re.compile(r"^/content-publish/jobs/(?P<job_id>[^/]+)$")),
    ("GET", re.compile(r"^/content-publish/me$")),
    ("POST", re.compile(r"^/content-publish/jobs$")),
    ("POST", re.compile(r"^/content-publish/jobs/(?P<job_id>[^/]+)/cancel$")),
    ("POST", re.compile(r"^/content-publish/jobs/(?P<job_id>[^/]+)/reschedule$")),
    ("POST", re.compile(r"^/content-publish/jobs/(?P<job_id>[^/]+)/retry$")),
    ("POST", re.compile(r"^/content-publish/jobs/(?P<job_id>[^/]+)/confirm-disclosure$")),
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


def dispatch_publish(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                     body: bytes) -> tuple[int, dict[str, Any]]:
    if not publish_enabled(getattr(deps, "environ", None)):
        return 404, {"error": "content_publish_disabled"}
    matched, params, known = _match(method, path)
    if not matched:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    if params.get("job_id") and not _UUID.fullmatch(params["job_id"]):
        return 400, {"error": "invalid_id"}
    for key in ("client_id", "target_id"):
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
    service = ContentPublish(
        deps.connect,
        clock=getattr(deps, "clock", None),
        environ=getattr(deps, "environ", None),
        decrypt=getattr(deps, "content_publish_decrypt", None),
        media_url=getattr(deps, "content_publish_media_url", None),
        transport=getattr(deps, "content_publish_transport", None),
    )
    try:
        return _staff(service, who, method, path, query, params, payload)
    except PublishError as exc:
        return exc.status, {"error": exc.code, **exc.extra}
    except Exception as exc:
        logger.exception("content publish failed: %s", mask_text(type(exc).__name__))
        return 500, {"error": "content_publish_failed"}


def _staff(service: ContentPublish, who: Any, method: str, path: str, query: Mapping[str, str],
           params: Mapping[str, str], payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    tenant = who.tenant
    actor = who.actor
    scope = who.client_scope
    if path == "/content-publish/me":
        return 200, {"ok": True, **service.staff_caps(tenant, actor, client_scope=scope)}
    if path == "/content-publish/jobs" and method.upper() == "GET":
        client_id = str(query.get("client_id") or "") or None
        return 200, {"ok": True, **service.list_jobs(
            tenant, actor, client_id=client_id, state=str(query.get("state") or "") or None,
            planned_from=str(query.get("from") or "") or None, planned_to=str(query.get("to") or "") or None,
            target_id=str(query.get("target_id") or "") or None, client_scope=scope,
        )}
    if path.startswith("/content-publish/jobs/") and method.upper() == "GET":
        client_id = str(query.get("client_id") or "")
        if not client_id or not _UUID.fullmatch(client_id):
            return 400, {"error": "invalid_id"}
        return 200, {"ok": True, "job": service.get_job(
            tenant, actor, params["job_id"], client_id=client_id, client_scope=scope,
        )}
    if path == "/content-publish/jobs" and method.upper() == "POST":
        for key in ("client_id", "content_item_id", "target_id"):
            if not _UUID.fullmatch(str(payload.get(key) or "")):
                return 400, {"error": "invalid_id"}
        variant = str(payload.get("variant_id") or "")
        if variant and not _UUID.fullmatch(variant):
            return 400, {"error": "invalid_id"}
        job = service.enqueue(tenant, actor, payload, client_scope=scope)
        return 200, {"ok": True, "job": job, "idempotent": bool(job.get("idempotent"))}
    if path.endswith("/cancel"):
        return 200, {"ok": True, "job": service.cancel(
            tenant, actor, params["job_id"], reason=str(payload.get("reason") or ""), client_scope=scope,
        )}
    if path.endswith("/reschedule"):
        planned = str(payload.get("planned_at") or "")
        if not planned:
            return 400, {"error": "planned_at_invalid"}
        return 200, {"ok": True, "job": service.reschedule(
            tenant, actor, params["job_id"], planned, client_scope=scope,
        )}
    if path.endswith("/retry"):
        return 200, {"ok": True, "job": service.retry(tenant, actor, params["job_id"], client_scope=scope)}
    if path.endswith("/confirm-disclosure"):
        return 200, {"ok": True, "job": service.confirm_disclosure(
            tenant, actor, params["job_id"], client_scope=scope,
        )}
    return 404, {"error": "not_found"}
