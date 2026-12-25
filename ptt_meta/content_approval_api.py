"""Signed internal routes for Content Agent E6.

PTT_META_AGENT_CONTENT_APPROVAL_ENABLED off answers 404 before any database access.
Staff routes refuse kind=client. Portal routes refuse kind=staff. Python rechecks rights.
"""
from __future__ import annotations

import json
import re
from typing import Any, Mapping

from ptt_meta.content_approval import ApprovalError, ContentApproval, approval_enabled
from ptt_meta.content_compliance import compliance_enabled

_ID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID = re.compile(rf"^{_ID}$")

STAFF_ROUTES = (
    ("GET", re.compile(r"^/content-approvals$")),
    ("GET", re.compile(r"^/content-approvals/me$")),
    ("GET", re.compile(r"^/content-approvals/delegations$")),
    ("GET", re.compile(r"^/content-approvals/templates$")),
    ("GET", re.compile(r"^/content-approvals/crisis$")),
    ("GET", re.compile(rf"^/content-approvals/(?P<approval_id>{_ID})/assets/(?P<asset_id>{_ID})$")),
    ("GET", re.compile(rf"^/content-approvals/(?P<approval_id>{_ID})$")),
    ("POST", re.compile(r"^/content-approvals/submit$")),
    ("POST", re.compile(rf"^/content-approvals/(?P<approval_id>{_ID})/decide$")),
    ("POST", re.compile(r"^/content-approvals/raise-level$")),
    ("POST", re.compile(r"^/content-approvals/expedite$")),
    ("POST", re.compile(rf"^/content-approvals/(?P<approval_id>{_ID})/expedite-confirm$")),
    ("POST", re.compile(rf"^/content-approvals/(?P<approval_id>{_ID})/export$")),
    ("GET", re.compile(r"^/content-approvals/calendar$")),
    ("POST", re.compile(r"^/content-approvals/calendar$")),
    ("POST", re.compile(r"^/content-approvals/holidays$")),
    ("POST", re.compile(r"^/content-approvals/holidays/delete$")),
    ("POST", re.compile(r"^/content-approvals/delegations$")),
    ("POST", re.compile(rf"^/content-approvals/delegations/(?P<delegation_id>{_ID})/revoke$")),
    ("POST", re.compile(r"^/content-approvals/crisis/enable$")),
    ("POST", re.compile(r"^/content-approvals/crisis/reopen$")),
    ("POST", re.compile(r"^/content-approvals/templates/approve$")),
)

PORTAL_ROUTES = (
    ("GET", re.compile(r"^/content-approvals/portal$")),
    ("GET", re.compile(rf"^/content-approvals/portal/(?P<approval_id>{_ID})/assets/(?P<asset_id>{_ID})$")),
    ("GET", re.compile(rf"^/content-approvals/portal/(?P<approval_id>{_ID})$")),
    ("POST", re.compile(rf"^/content-approvals/portal/(?P<approval_id>{_ID})/decide$")),
)


def _scope_ok(who: Any, client_id: str) -> bool:
    if who.client_scope == "*":
        return True
    return client_id.lower() in {str(item).lower() for item in who.client_scope}


def _match(method: str, path: str, routes: tuple[tuple[str, re.Pattern[str]], ...]) -> tuple[bool, dict[str, str]]:
    known = False
    for route_method, pattern in routes:
        found = pattern.fullmatch(path)
        if found:
            known = True
            if route_method == method.upper():
                return True, found.groupdict()
    return known, {}


def dispatch_approvals(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                       body: bytes) -> tuple[int, dict[str, Any]]:
    portal = path.startswith("/content-approvals/portal")
    routes = PORTAL_ROUTES if portal else STAFF_ROUTES
    matched, params = _match(method, path, routes)
    known = matched or any(pattern.fullmatch(path) for _method, pattern in routes)
    if not matched:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if not approval_enabled(deps.environ):
        return 404, {"error": "content_approval_disabled"}
    if portal and who.kind != "client":
        return 404, {"error": "not_found"}
    if not portal and who.kind != "staff":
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
    service = ContentApproval(
        deps.connect,
        clock=deps.clock,
        environ=deps.environ,
        compliance=getattr(deps, "content_compliance", None),
        signer=getattr(deps, "content_asset_signer", None),
    )
    try:
        if portal:
            return _portal(service, who, method, path, params, payload)
        return _staff(service, who, method, path, query, params, payload)
    except ApprovalError as exc:
        body_out = {"error": exc.code, **exc.extra}
        return exc.status, body_out


def _staff(service: ContentApproval, who: Any, method: str, path: str, query: Mapping[str, str],
           params: Mapping[str, str], payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    tenant = who.tenant
    actor = who.actor
    if path == "/content-approvals" and method.upper() == "GET":
        client_id = str(query.get("client_id") or "") or None
        if client_id and not _scope_ok(who, client_id):
            return 403, {"error": "client_scope_denied"}
        level = str(query.get("level") or "") or None
        return 200, {"ok": True, "rows": service.queue(
            tenant, actor, client_id=client_id, level=level, client_scope=who.client_scope,
        )}
    if path == "/content-approvals/me":
        return 200, {"ok": True, **service.staff_caps(tenant, actor, client_scope=who.client_scope)}
    if path == "/content-approvals/delegations" and method.upper() == "GET":
        client_id = str(query.get("client_id") or "") or None
        if client_id and not _UUID.fullmatch(client_id):
            return 400, {"error": "invalid_id"}
        return 200, {"ok": True, "rows": service.list_delegations(
            tenant, actor, client_id=client_id, client_scope=who.client_scope,
        )}
    if path == "/content-approvals/templates" and method.upper() == "GET":
        client_id = str(query.get("client_id") or "") or None
        return 200, {"ok": True, "rows": service.list_templates(
            tenant, actor, client_id=client_id, client_scope=who.client_scope,
        )}
    if path == "/content-approvals/crisis" and method.upper() == "GET":
        client_id = str(query.get("client_id") or "")
        if not client_id or not _UUID.fullmatch(client_id):
            return 400, {"error": "client_id_required"}
        if not _scope_ok(who, client_id):
            return 403, {"error": "client_scope_denied"}
        return 200, {"ok": True, **service.crisis_status(tenant, client_id, actor, client_scope=who.client_scope)}
    if path == "/content-approvals/calendar" and method.upper() == "GET":
        return 200, {"ok": True, "calendar": service.get_calendar(tenant, actor)}
    if path == "/content-approvals/calendar":
        return 200, {"ok": True, "calendar": service.save_calendar(
            tenant, actor,
            timezone_name=str(payload.get("timezone") or ""),
            weekly_hours=payload.get("weekly_hours"),
            confirmed_years=payload.get("confirmed_years"),
        )}
    if path == "/content-approvals/holidays":
        return 200, {"ok": True, "holiday": service.add_holiday(
            tenant, actor, str(payload.get("date") or ""), str(payload.get("label") or ""),
        )}
    if path == "/content-approvals/holidays/delete":
        return 200, {"ok": True, **service.delete_holiday(tenant, actor, str(payload.get("date") or ""))}
    if path == "/content-approvals/delegations":
        return 200, {"ok": True, "delegation": service.save_delegation(
            tenant, actor, payload, client_scope=who.client_scope,
        )}
    if path.endswith("/revoke"):
        return 200, {"ok": True, **service.revoke_delegation(
            tenant, actor, params["delegation_id"], str(payload.get("reason") or ""),
            client_scope=who.client_scope,
        )}
    client_id = str(payload.get("client_id") or query.get("client_id") or "")
    if path.startswith("/content-approvals/") and params.get("approval_id") and not client_id:
        # Detail and decisions still need the client for scope. The service also checks the row.
        client_id = str(query.get("client_id") or payload.get("client_id") or "")
    if path == "/content-approvals/submit" or path.endswith("/decide") or path.endswith("/export") or path.endswith("/expedite-confirm") or path in {
        "/content-approvals/raise-level", "/content-approvals/expedite", "/content-approvals/crisis/enable",
        "/content-approvals/crisis/reopen", "/content-approvals/templates/approve",
    } or params.get("approval_id"):
        if not client_id:
            return 400, {"error": "client_id_required"}
        if not _UUID.fullmatch(client_id):
            return 400, {"error": "invalid_id"}
        if not _scope_ok(who, client_id):
            return 403, {"error": "client_scope_denied"}
    if path == "/content-approvals/submit":
        if not compliance_enabled(service._environ):
            return 409, {"error": "content_compliance_disabled"}
        variant = payload.get("variant_id")
        return 200, {"ok": True, "cycle": service.submit(
            tenant, client_id, actor, str(payload.get("content_item_id") or ""),
            variant_id=str(variant) if variant else None,
            manual_sac=bool(payload.get("manual_sac")),
            expedite=bool(payload.get("expedite")),
            client_scope=who.client_scope,
        )}
    if path == "/content-approvals/raise-level":
        return 200, {"ok": True, "item": service.raise_level(
            tenant, client_id, actor, str(payload.get("content_item_id") or ""),
            str(payload.get("level") or ""), str(payload.get("reason") or ""),
            client_scope=who.client_scope,
        )}
    if path == "/content-approvals/expedite":
        variant = payload.get("variant_id")
        return 200, {"ok": True, **service.request_expedite(
            tenant, client_id, actor, str(payload.get("content_item_id") or ""),
            str(payload.get("reason") or ""), variant_id=str(variant) if variant else None,
            client_scope=who.client_scope,
        )}
    if path == "/content-approvals/crisis/enable":
        return 200, {"ok": True, **service.enable_crisis(
            tenant, client_id, actor, str(payload.get("reason") or ""), client_scope=who.client_scope,
        )}
    if path == "/content-approvals/crisis/reopen":
        return 200, {"ok": True, **service.reopen_crisis(
            tenant, client_id, actor, str(payload.get("reason") or ""), client_scope=who.client_scope,
        )}
    if path == "/content-approvals/templates/approve":
        return 200, {"ok": True, **service.approve_template(
            tenant, client_id, actor, str(payload.get("template_id") or ""), client_scope=who.client_scope,
        )}
    approval_id = params.get("approval_id") or ""
    if method.upper() == "GET" and params.get("asset_id"):
        return 200, {"ok": True, "asset": service.read_asset(
            tenant, client_id, actor, approval_id, params["asset_id"], client_scope=who.client_scope,
        )}
    if method.upper() == "GET":
        return 200, {"ok": True, "cycle": service.detail(
            tenant, client_id, actor, approval_id, client_scope=who.client_scope,
        )}
    if path.endswith("/decide"):
        return 200, {"ok": True, "cycle": service.decide(
            tenant, client_id, actor, approval_id,
            decision=str(payload.get("decision") or ""),
            cycle_id=str(payload.get("cycle_id") or ""),
            fingerprint=str(payload.get("fingerprint") or ""),
            reason=payload.get("reason") if isinstance(payload.get("reason"), str) else None,
            kind="staff",
            client_scope=who.client_scope,
        )}
    if path.endswith("/expedite-confirm"):
        return 200, {"ok": True, **service.confirm_expedite(
            tenant, client_id, actor, approval_id, str(payload.get("reason") or ""),
            client_scope=who.client_scope,
        )}
    if path.endswith("/export"):
        return 200, {"ok": True, "package": service.export_package(
            tenant, client_id, actor, approval_id, client_scope=who.client_scope,
        )}
    return 404, {"error": "not_found"}


def _portal(service: ContentApproval, who: Any, method: str, path: str, params: Mapping[str, str],
            payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    client_id = str(who.client or "")
    if not client_id:
        return 403, {"error": "client_id_required"}
    # client_id in the body or query is ignored. The signed identity is the only source.
    if path == "/content-approvals/portal" and method.upper() == "GET":
        return 200, {"ok": True, "rows": service.portal_list(who.tenant, client_id, who.actor)}
    approval_id = params.get("approval_id") or ""
    if method.upper() == "GET" and params.get("asset_id"):
        return 200, {"ok": True, "asset": service.read_asset(
            who.tenant, client_id, who.actor, approval_id, params["asset_id"], kind="client",
        )}
    if method.upper() == "GET":
        return 200, {"ok": True, "cycle": service.portal_detail(who.tenant, client_id, who.actor, approval_id)}
    return 200, {"ok": True, "cycle": service.decide(
        who.tenant, client_id, who.actor, approval_id,
        decision=str(payload.get("decision") or ""),
        cycle_id=str(payload.get("cycle_id") or ""),
        fingerprint=str(payload.get("fingerprint") or ""),
        reason=payload.get("reason") if isinstance(payload.get("reason"), str) else None,
        kind="client",
    )}
