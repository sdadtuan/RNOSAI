"""Signed internal routes for Content Agent E7.

Flag off answers 404 before any database access, body parse, or token decrypt.
Staff routes refuse kind=client.
"""
from __future__ import annotations

import json
import re
from typing import Any, Mapping

from ptt_meta.content_channels import ChannelError, ContentChannels, channels_enabled

_ID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID = re.compile(rf"^{_ID}$")

STAFF_ROUTES = (
    ("GET", re.compile(r"^/content-channels$")),
    ("GET", re.compile(r"^/content-channels/me$")),
    ("GET", re.compile(r"^/content-channels/targets/(?P<target_id>[^/]+)$")),
    ("POST", re.compile(r"^/content-channels/connections$")),
    ("POST", re.compile(r"^/content-channels/connections/(?P<connection_id>[^/]+)/disconnect$")),
    ("POST", re.compile(r"^/content-channels/targets$")),
    ("POST", re.compile(r"^/content-channels/targets/(?P<target_id>[^/]+)/refresh$")),
    ("POST", re.compile(r"^/content-channels/targets/(?P<target_id>[^/]+)/disconnect$")),
)


def _scope_ok(who: Any, client_id: str) -> bool:
    if who.client_scope == "*":
        return True
    if not who.client_scope:
        return False
    return client_id.lower() in {str(item).lower() for item in who.client_scope}


def _match(method: str, path: str) -> tuple[bool, dict[str, str], bool]:
    known = False
    for route_method, pattern in STAFF_ROUTES:
        found = pattern.fullmatch(path)
        if found:
            known = True
            if route_method == method.upper():
                return True, found.groupdict(), True
    return False, {}, known


def dispatch_channels(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                      body: bytes) -> tuple[int, dict[str, Any]]:
    if not channels_enabled(getattr(deps, "environ", None)):
        return 404, {"error": "content_channel_connect_disabled"}
    matched, params, known = _match(method, path)
    if not matched:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    for key in ("target_id", "connection_id"):
        if params.get(key) and not _UUID.fullmatch(params[key]):
            return 400, {"error": "invalid_id"}
    client_q = str(query.get("client_id") or "")
    if client_q and not _UUID.fullmatch(client_q):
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
    injected_transport = getattr(deps, "content_channel_transport", None)
    environ = getattr(deps, "environ", None)
    if injected_transport is None:
        from ptt_meta.content_graph_http import (
            channel_k0_db_blocks,
            content_real_gate_ok,
            resolve_content_channel_transport,
        )

        k0_db = False
        if deps.connect is not None and content_real_gate_ok(environ, "channel") is None:
            conn_k0 = deps.connect()
            try:
                with conn_k0.cursor() as cur:
                    k0_state = channel_k0_db_blocks(cur)
            finally:
                conn_k0.close()
            if k0_state is None:
                return 503, {"error": "kill_switch_check_failed"}
            if k0_state:
                return 503, {"error": "kill_switch_active:K0"}
        injected_transport = resolve_content_channel_transport(environ, k0_db_active=k0_db)
    service = ContentChannels(
        deps.connect,
        clock=getattr(deps, "clock", None),
        environ=getattr(deps, "environ", None),
        transport=injected_transport,
        decrypt=getattr(deps, "content_channel_decrypt", None),
    )
    try:
        return _staff(service, who, method, path, query, params, payload)
    except ChannelError as exc:
        return exc.status, {"error": exc.code, **exc.extra}
    except Exception:
        return 400, {"error": "content_channel_failed"}


def _staff(service: ContentChannels, who: Any, method: str, path: str, query: Mapping[str, str],
           params: Mapping[str, str], payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    tenant = who.tenant
    actor = who.actor
    scope = who.client_scope
    if path == "/content-channels" and method.upper() == "GET":
        client_id = str(query.get("client_id") or "") or None
        if client_id and not _scope_ok(who, client_id):
            return 403, {"error": "client_scope_denied"}
        return 200, {"ok": True, **service.list_channels(tenant, actor, client_id=client_id, client_scope=scope)}
    if path == "/content-channels/me":
        return 200, {"ok": True, **service.staff_caps(tenant, actor, client_scope=scope)}
    if path.startswith("/content-channels/targets/") and method.upper() == "GET":
        client_id = str(query.get("client_id") or "")
        if not client_id or not _UUID.fullmatch(client_id):
            return 400, {"error": "invalid_id"}
        return 200, {"ok": True, "target": service.get_target(
            tenant, actor, params["target_id"], client_id=client_id, client_scope=scope,
        )}
    if path == "/content-channels/connections":
        client_id = str(payload.get("client_id") or "")
        if not _UUID.fullmatch(client_id):
            return 400, {"error": "invalid_id"}
        reconnect = str(payload.get("connection_id") or "")
        if reconnect and not _UUID.fullmatch(reconnect):
            return 400, {"error": "invalid_id"}
        return 200, {"ok": True, "connection": service.register_connection(
            tenant, actor, payload, client_scope=scope,
        )}
    if path.endswith("/disconnect") and params.get("connection_id"):
        return 200, {"ok": True, "connection": service.disconnect_connection(
            tenant, actor, params["connection_id"], client_scope=scope,
        )}
    if path == "/content-channels/targets":
        client_id = str(payload.get("client_id") or "")
        connection_id = str(payload.get("connection_id") or "")
        if not _UUID.fullmatch(client_id) or not _UUID.fullmatch(connection_id):
            return 400, {"error": "invalid_id"}
        return 200, {"ok": True, "target": service.connect_target(
            tenant, actor, payload, client_scope=scope,
        )}
    if path.endswith("/refresh"):
        return 200, {"ok": True, "target": service.refresh_target(
            tenant, actor, params["target_id"], client_scope=scope,
        )}
    if path.endswith("/disconnect") and params.get("target_id"):
        return 200, {"ok": True, "target": service.disconnect_target(
            tenant, actor, params["target_id"], client_scope=scope,
        )}
    return 404, {"error": "not_found"}
