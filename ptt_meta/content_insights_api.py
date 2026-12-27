"""Signed internal routes for Content Agent E10.

Flag off answers 404 before any database access, body parse, or token decrypt.
Staff routes refuse kind=client. Unexpected errors are logged with masking and return 500.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Mapping

from ptt_meta.content_boost import ContentBoost
from ptt_meta.content_insights import INSIGHTS_DISABLED, ContentInsights, insights_enabled
from ptt_meta.content_publish import PublishError
from ptt_meta.content_ranking import ContentRanking
from ptt_meta.content_report import ContentReport
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

_ID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID = re.compile(rf"^{_ID}$")

STAFF_ROUTES = (
    ("GET", re.compile(r"^/content-insights/me$")),
    ("GET", re.compile(r"^/content-insights/posts$")),
    ("GET", re.compile(r"^/content-insights/ranking$")),
    ("GET", re.compile(r"^/content-insights/boost-proposals$")),
    ("POST", re.compile(r"^/content-insights/boost-proposals/(?P<proposal_id>[^/]+)/confirm$")),
    ("POST", re.compile(r"^/content-insights/boost-proposals/(?P<proposal_id>[^/]+)/reject$")),
    ("POST", re.compile(r"^/content-insights/boost-proposals/(?P<proposal_id>[^/]+)/cancel$")),
    ("GET", re.compile(r"^/content-insights/report/weekly$")),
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


def dispatch_insights(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                      body: bytes) -> tuple[int, dict[str, Any]]:
    if not insights_enabled(getattr(deps, "environ", None)):
        return 404, {"error": INSIGHTS_DISABLED}
    matched, params, known = _match(method, path)
    if not matched:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    if params.get("proposal_id") and not _UUID.fullmatch(params["proposal_id"]):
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
    insights = ContentInsights(
        deps.connect,
        clock=getattr(deps, "clock", None),
        environ=getattr(deps, "environ", None),
        decrypt=getattr(deps, "content_publish_decrypt", None),
        transport=getattr(deps, "content_insights_transport", None) or getattr(deps, "content_publish_transport", None),
    )
    ranking = ContentRanking(insights)
    boost = ContentBoost(insights)
    report = ContentReport(insights)
    try:
        return _staff(insights, ranking, boost, report, who, method, path, params, query, payload)
    except PublishError as exc:
        return exc.status, {"error": exc.code, **exc.extra}
    except Exception as exc:
        logger.exception("content insights failed: %s", mask_text(type(exc).__name__))
        return 500, {"error": "content_insights_failed"}


def _staff(insights: ContentInsights, ranking: ContentRanking, boost: ContentBoost, report: ContentReport,
           who: Any, method: str, path: str, params: Mapping[str, str], query: Mapping[str, str],
           payload: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    tenant = who.tenant
    actor = who.actor
    scope = who.client_scope
    if path == "/content-insights/me":
        return 200, {"ok": True, **insights.me(tenant, actor, client_scope=scope)}
    if path == "/content-insights/posts":
        return 200, {"ok": True, **insights.list_posts(tenant, actor, query, client_scope=scope)}
    if path == "/content-insights/ranking":
        client_id = str(query.get("client_id") or "")
        return 200, {"ok": True, **ranking.rank_client(
            tenant, actor, client_id, channel=query.get("channel") or None, client_scope=scope,
        )}
    if path == "/content-insights/boost-proposals" and method.upper() == "GET":
        return 200, {"ok": True, **boost.list_proposals(tenant, actor, query, client_scope=scope)}
    if path.endswith("/confirm"):
        return 200, {"ok": True, "proposal": boost.confirm(
            tenant, actor, params["proposal_id"], payload, client_scope=scope,
        )}
    if path.endswith("/reject"):
        return 200, {"ok": True, "proposal": boost.reject(
            tenant, actor, params["proposal_id"], payload, client_scope=scope,
        )}
    if path.endswith("/cancel"):
        return 200, {"ok": True, "proposal": boost.cancel(
            tenant, actor, params["proposal_id"], payload, client_scope=scope,
        )}
    if path == "/content-insights/report/weekly":
        return 200, {"ok": True, **report.weekly(tenant, actor, query, client_scope=scope)}
    return 404, {"error": "not_found"}
