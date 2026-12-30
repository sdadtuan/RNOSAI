"""Signed internal routes for Content Agent E4.

PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED off answers 404 before any database access.
Compliance is code, so the LLM flag is not required.
"""
from __future__ import annotations

import json
import re
from typing import Any, Mapping

from ptt_meta.content_compliance import ComplianceError, compliance_enabled
from ptt_meta.content_image_checks import build_content_compliance

_ITEM = r"[0-9a-fA-F-]{36}"
ROUTES = (
    ("POST", re.compile(rf"^/content-compliance/items/(?P<item_id>{_ITEM})/check$"), "write"),
    ("GET", re.compile(rf"^/content-compliance/items/(?P<item_id>{_ITEM})$"), "read"),
    ("GET", re.compile(rf"^/content-compliance/items/(?P<item_id>{_ITEM})/history$"), "read"),
)


def _status(code: str) -> int:
    if code.endswith("_disabled"):
        return 404
    if code in {"item_not_found", "not_found"}:
        return 404
    if code in {"client_scope_denied", "forbidden"}:
        return 403
    return 400


def _scope_ok(who: Any, client_id: str) -> bool:
    if who.kind != "staff":
        return False
    if who.client_scope == "*":
        return True
    return client_id.lower() in {str(item).lower() for item in who.client_scope}


def dispatch_compliance(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                        body: bytes) -> tuple[int, dict[str, Any]]:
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
    if not compliance_enabled(deps.environ):
        return 404, {"error": "content_compliance_disabled"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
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
    client_id = str(payload.get("client_id") or query.get("client_id") or "")
    if not client_id:
        return 400, {"error": "client_id_required"}
    if not _scope_ok(who, client_id):
        return 403, {"error": "client_scope_denied"}
    service = build_content_compliance(deps.connect)
    item_id = params.get("item_id") or ""
    try:
        if path.endswith("/check"):
            return 200, {"ok": True, "item": service.check_item(who.tenant, client_id, item_id)}
        if path.endswith("/history"):
            return 200, {"ok": True, "rows": service.history(who.tenant, client_id, item_id)}
        return 200, {"ok": True, "item": service.latest(who.tenant, client_id, item_id)}
    except ComplianceError as exc:
        return _status(exc.code), {"error": exc.code}
