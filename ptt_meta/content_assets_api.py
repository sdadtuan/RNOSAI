"""Signed internal routes for Content Agent E5. Flag off answers 404 before any database or file access."""

from __future__ import annotations

import json
import re
from typing import Any, Mapping

from ptt_meta.asset_generation.errors import AssetError
from ptt_meta.asset_generation import FLAG
from ptt_meta.asset_generation.flags import asset_generation_enabled
from ptt_meta.asset_generation.service import ContentAssets

_ID = r"[0-9a-fA-F-]{36}"
ROUTES = (
    ("POST", re.compile(r"^/content-assets/jobs$"), "write"),
    ("GET", re.compile(rf"^/content-assets/jobs/(?P<job_id>{_ID})$"), "read"),
    ("POST", re.compile(r"^/content-assets/import$"), "write"),
    ("GET", re.compile(rf"^/content-assets/items/(?P<item_id>{_ID})$"), "read"),
    ("POST", re.compile(rf"^/content-assets/(?P<asset_id>{_ID})/crop$"), "write"),
    ("POST", re.compile(rf"^/content-assets/(?P<asset_id>{_ID})/select$"), "write"),
    ("POST", re.compile(rf"^/content-assets/(?P<asset_id>{_ID})/review$"), "write"),
    ("POST", re.compile(rf"^/content-assets/(?P<asset_id>{_ID})/signed-url$"), "read"),
    ("GET", re.compile(rf"^/content-assets/(?P<asset_id>{_ID})/preview$"), "read"),
)
MAX_IMPORT = 36 * 1024 * 1024


def _status(code: str) -> int:
    if code.endswith("_disabled"):
        return 404
    if code in {"client_not_found", "item_not_found", "job_not_found", "asset_not_found", "not_found", "variant_not_found"}:
        return 404
    if code in {"client_scope_denied", "forbidden"}:
        return 403
    if code in {"asset_storage_unset", "asset_signing_key_unset"}:
        return 503
    return 400


def _scope_ok(who: Any, client_id: str) -> bool:
    if who.kind != "staff":
        return False
    if who.client_scope == "*":
        return True
    return client_id.lower() in {str(item).lower() for item in who.client_scope}


def dispatch_assets(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                    body: bytes) -> tuple[int, dict[str, Any]]:
    if not asset_generation_enabled(getattr(deps, "environ", None)):
        return 404, {"error": "asset_generation_disabled"}
    matched = None
    params: dict[str, str] = {}
    known = False
    for route_method, pattern, access in ROUTES:
        found = pattern.fullmatch(path)
        if found:
            known = True
            if route_method == method.upper():
                matched = access
                params = found.groupdict()
                break
    if matched is None:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    if deps.connect is None:
        return 503, {"error": "content_unavailable"}
    if len(body or b"") > MAX_IMPORT:
        return 413, {"error": "body_too_large"}
    payload: dict[str, Any] = {}
    if method.upper() == "POST":
        try:
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return 400, {"error": "body_invalid"}
        if not isinstance(payload, dict):
            return 400, {"error": "body_invalid"}
    client_id = str(payload.get("client_id") or query.get("client_id") or "")
    if not client_id:
        return 400, {"error": "client_id_required"}
    if not _scope_ok(who, client_id):
        return 403, {"error": "client_scope_denied"}
    service = ContentAssets(deps.connect, environ=getattr(deps, "environ", None))
    try:
        if path == "/content-assets/jobs":
            return 202, {"ok": True, "job": service.create_job(who.tenant, client_id, str(payload.get("item_id") or ""), payload, who.actor)}
        if path.startswith("/content-assets/jobs/"):
            return 200, {"ok": True, "job": service.get_job(who.tenant, client_id, params["job_id"])}
        if path == "/content-assets/import":
            return 200, {"ok": True, "asset": service.import_asset(who.tenant, client_id, str(payload.get("item_id") or ""), payload, who.actor)}
        if path.startswith("/content-assets/items/"):
            return 200, {"ok": True, "rows": service.list_assets(who.tenant, client_id, params["item_id"])}
        if path.endswith("/crop"):
            return 200, {"ok": True, "asset": service.crop(who.tenant, client_id, params["asset_id"], payload, who.actor)}
        if path.endswith("/select"):
            return 200, {"ok": True, "asset": service.set_selected(who.tenant, client_id, params["asset_id"], bool(payload.get("selected", True)))}
        if path.endswith("/review"):
            return 200, {"ok": True, "review": service.review(who.tenant, client_id, params["asset_id"], payload, who.actor)}
        if path.endswith("/preview"):
            return 200, {"ok": True, "preview": service.preview(who.tenant, client_id, params["asset_id"])}
        return 200, {"ok": True, "url": service.signed_url(who.tenant, client_id, params["asset_id"])}
    except AssetError as exc:
        return _status(exc.code), {"error": exc.code}
    except Exception:
        return 503, {"error": "content_unavailable"}
