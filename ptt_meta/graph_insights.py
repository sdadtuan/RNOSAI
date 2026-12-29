"""Meta Graph Marketing API — campaign insights (Phase 2 M2)."""
from __future__ import annotations

import json
import logging
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version

logger = logging.getLogger(__name__)
_INSIGHTS_FIELDS = (
    "campaign_id,campaign_name,spend,impressions,clicks,reach,frequency,"
    "cpc,cpm,ctr,actions,date_start,date_stop"
)


def _insights_fields_base() -> str:
    from ptt_meta.agent_flags import crm_value_split_enabled

    if crm_value_split_enabled():
        return _INSIGHTS_FIELDS + ",action_values"
    return _INSIGHTS_FIELDS


def graph_error(data: dict[str, Any] | None) -> str | None:
    if not isinstance(data, dict):
        return None
    if data.get("_graph_error"):
        return str(data["_graph_error"])
    err = data.get("error")
    if isinstance(err, dict) and err.get("message"):
        return str(err["message"])
    return None


def _graph_get(path: str, *, access_token: str, params: dict[str, str] | None = None) -> dict[str, Any]:
    version = graph_api_version()
    if not version:
        return {"_graph_error": GRAPH_VERSION_UNSET}
    q = dict(params or {})
    q["access_token"] = access_token
    url = f"https://graph.facebook.com/{version}/{path.lstrip('/')}?{urllib.parse.urlencode(q)}"
    try:
        with urllib.request.urlopen(url, timeout=30) as resp:
            data = json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        try:
            body = json.loads(exc.read().decode())
            err = body.get("error") if isinstance(body, dict) else {}
            msg = str(err.get("message") or exc.reason or "Graph API HTTP error")
            code = err.get("code")
            return {"_graph_error": msg, "_graph_error_code": code}
        except (json.JSONDecodeError, OSError, AttributeError):
            return {"_graph_error": f"Graph API HTTP {exc.code}: {exc.reason}"}
    except (urllib.error.URLError, json.JSONDecodeError, TimeoutError, OSError) as exc:
        return {"_graph_error": str(exc) or "Graph API network error"}
    if isinstance(data, dict) and data.get("error"):
        err = data["error"]
        if isinstance(err, dict):
            return {"_graph_error": str(err.get("message") or "Graph API error"), "_graph_error_code": err.get("code")}
    return data if isinstance(data, dict) else {"data": data}


def _parse_actions(actions: Any) -> int:
    if not isinstance(actions, list):
        return 0
    total = 0
    for item in actions:
        if not isinstance(item, dict):
            continue
        action_type = str(item.get("action_type") or "").lower()
        if "lead" in action_type:
            try:
                total += int(float(item.get("value") or 0))
            except (TypeError, ValueError):
                continue
    return total


def normalize_insight_row(row: dict[str, Any]) -> dict[str, Any]:
    spend = float(row.get("spend") or 0)
    impressions = int(float(row.get("impressions") or 0))
    clicks = int(float(row.get("clicks") or 0))
    reach = row.get("reach")
    frequency = row.get("frequency")
    normalized = {
        "external_campaign_id": str(row.get("campaign_id") or ""),
        "external_campaign_name": str(row.get("campaign_name") or ""),
        "performance_date": str(row.get("date_start") or row.get("date_stop") or ""),
        "spend": spend,
        "impressions": impressions,
        "clicks": clicks,
        "reach": int(float(reach)) if reach not in (None, "") else None,
        "frequency": float(frequency) if frequency not in (None, "") else None,
        "cpc": float(row["cpc"]) if row.get("cpc") not in (None, "") else None,
        "cpm": float(row["cpm"]) if row.get("cpm") not in (None, "") else None,
        "ctr": float(row["ctr"]) if row.get("ctr") not in (None, "") else None,
        "leads_platform": _parse_actions(row.get("actions")),
        "raw_insights": row,
    }
    from ptt_meta.agent_flags import crm_value_split_enabled

    if crm_value_split_enabled():
        from ptt_meta.purchase_value import parse_purchase_value, parse_purchases

        normalized["conversions_platform"] = parse_purchases(row.get("actions"))
        normalized["conversion_value_platform"] = parse_purchase_value(row.get("action_values"))
    if row.get("ad_id"):
        normalized["insight_level"] = "ad"
        normalized["external_ad_id"] = str(row.get("ad_id") or "")
        normalized["external_ad_name"] = str(row.get("ad_name") or "")
        normalized["external_adset_id"] = str(row.get("adset_id") or "")
        normalized["external_adset_name"] = str(row.get("adset_name") or "")
    return normalized


def _insight_fields(level: str) -> str:
    base = _insights_fields_base()
    if level == "ad":
        return base + ",ad_id,ad_name,adset_id,adset_name"
    return base


def fetch_campaign_insights(
    *,
    ad_account_id: str,
    access_token: str,
    since: str,
    until: str,
    account: dict[str, Any] | None = None,
    level: str = "campaign",
) -> tuple[list[dict[str, Any]], str | None]:
    """Fetch daily insights for a date range (inclusive). Default level is campaign."""
    from ptt_meta.gateway import gateway_enabled, read_graph

    insight_level = level if level in {"campaign", "ad"} else "campaign"
    if gateway_enabled():
        data, _record = read_graph(
            account=account,
            ad_account_id=ad_account_id,
            path=f"{ad_account_id if ad_account_id.startswith('act_') else 'act_' + ad_account_id}/insights",
            params={
                "fields": _insight_fields(insight_level),
                "level": insight_level,
                "time_range": json.dumps({"since": since, "until": until}),
                "time_increment": "1",
                "limit": "500",
            },
            purpose="insights_ad" if insight_level == "ad" else "insights",
        )
        err = graph_error(data)
        if err:
            return [], err
        rows: list[dict[str, Any]] = []
        for item in data.get("data") or []:
            if isinstance(item, dict) and item.get("campaign_id"):
                rows.append(normalize_insight_row(item))
        return rows, None

    account_ref = ad_account_id if ad_account_id.startswith("act_") else f"act_{ad_account_id}"
    params = {
        "fields": _insight_fields(insight_level),
        "level": insight_level,
        "time_range": json.dumps({"since": since, "until": until}),
        "time_increment": "1",
        "limit": "500",
    }
    rows: list[dict[str, Any]] = []
    path = f"{account_ref}/insights"
    while path:
        if path.startswith("http"):
            url = path
            data = _graph_get_url(url)
        else:
            data = _graph_get(path, access_token=access_token, params=params)
            params = {}  # only first request uses query params

        err = graph_error(data)
        if err:
            return rows, err

        batch = data.get("data") or []
        if isinstance(batch, list):
            for item in batch:
                if isinstance(item, dict) and item.get("campaign_id"):
                    rows.append(normalize_insight_row(item))

        next_url = (data.get("paging") or {}).get("next")
        path = next_url if next_url else ""
    return rows, None


def normalize_breakdown_insight_row(row: dict[str, Any], breakdown_type: str) -> dict[str, Any]:
    base = normalize_insight_row(row)
    breakdown_value = str(row.get(breakdown_type) or row.get("breakdown_value") or "unknown")
    base["breakdown_type"] = breakdown_type
    base["breakdown_value"] = breakdown_value
    return base


def fetch_campaign_insights_breakdown(
    *,
    ad_account_id: str,
    access_token: str,
    since: str,
    until: str,
    breakdown_type: str = "publisher_platform",
    account: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Fetch campaign-level daily insights with a Graph breakdown dimension."""
    from ptt_meta.gateway import gateway_enabled, read_graph

    if gateway_enabled():
        data, _record = read_graph(
            account=account,
            ad_account_id=ad_account_id,
            path=f"{ad_account_id if ad_account_id.startswith('act_') else 'act_' + ad_account_id}/insights",
            params={
                "fields": _insights_fields_base(),
                "level": "campaign",
                "breakdowns": breakdown_type,
                "time_range": json.dumps({"since": since, "until": until}),
                "time_increment": "1",
                "limit": "500",
            },
            purpose="insights_breakdown",
        )
        err = graph_error(data)
        if err:
            return [], err
        rows: list[dict[str, Any]] = []
        for item in data.get("data") or []:
            if isinstance(item, dict) and item.get("campaign_id"):
                rows.append(normalize_breakdown_insight_row(item, breakdown_type))
        return rows, None

    account = ad_account_id if ad_account_id.startswith("act_") else f"act_{ad_account_id}"
    params = {
        "fields": _insights_fields_base(),
        "level": "campaign",
        "breakdowns": breakdown_type,
        "time_range": json.dumps({"since": since, "until": until}),
        "time_increment": "1",
        "limit": "500",
    }
    rows: list[dict[str, Any]] = []
    path = f"{account}/insights"
    while path:
        if path.startswith("http"):
            data = _graph_get_url(path)
        else:
            data = _graph_get(path, access_token=access_token, params=params)
            params = {}

        err = graph_error(data)
        if err:
            return rows, err

        batch = data.get("data") or []
        if isinstance(batch, list):
            for item in batch:
                if isinstance(item, dict) and item.get("campaign_id"):
                    rows.append(normalize_breakdown_insight_row(item, breakdown_type))

        next_url = (data.get("paging") or {}).get("next")
        path = next_url if next_url else ""
    return rows, None


def stub_campaign_breakdown_insights(
    *,
    since: str,
    until: str,
    ad_account_id: str,
    breakdown_type: str = "publisher_platform",
) -> list[dict[str, Any]]:
    day = since if since == until else since
    platforms = [
        ("facebook", "100000"),
        ("instagram", "50000"),
    ]
    out: list[dict[str, Any]] = []
    for platform, spend in platforms:
        row = {
            "campaign_id": "stub_campaign_1",
            "campaign_name": f"Stub Campaign ({ad_account_id})",
            "date_start": day,
            "date_stop": day,
            "spend": spend,
            "impressions": "6000" if platform == "facebook" else "3000",
            "clicks": "120" if platform == "facebook" else "60",
            breakdown_type: platform,
            "actions": [{"action_type": "lead", "value": "2" if platform == "facebook" else "1"}],
        }
        out.append(normalize_breakdown_insight_row(row, breakdown_type))
    return out


def _graph_get_url(url: str) -> dict[str, Any]:
    try:
        with urllib.request.urlopen(url, timeout=30) as resp:
            data = json.loads(resp.read().decode())
        return data if isinstance(data, dict) else {"data": data}
    except urllib.error.HTTPError as exc:
        try:
            body = json.loads(exc.read().decode())
            err = body.get("error") if isinstance(body, dict) else {}
            return {"_graph_error": str(err.get("message") or exc.reason)}
        except (json.JSONDecodeError, OSError, AttributeError):
            return {"_graph_error": f"Graph API HTTP {exc.code}"}
    except (urllib.error.URLError, json.JSONDecodeError, TimeoutError, OSError) as exc:
        return {"_graph_error": str(exc)}


def fetch_ad_account(
    *,
    ad_account_id: str,
    access_token: str,
    account: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], str | None]:
    """Read ad account fields. Flag off uses the existing Graph GET."""
    from ptt_meta.gateway import gateway_enabled, read_graph

    path = ad_account_id if ad_account_id.startswith("act_") else f"act_{ad_account_id}"
    params = {"fields": "currency,timezone_name,account_status"}
    if gateway_enabled():
        data, _record = read_graph(
            account=account,
            ad_account_id=ad_account_id,
            path=path,
            params=params,
            purpose="ad_account",
        )
        err = graph_error(data)
        return data, err
    data = _graph_get(path, access_token=access_token, params=params)
    return data, graph_error(data)


def stub_ad_insights(*, since: str, until: str, ad_account_id: str) -> list[dict[str, Any]]:
    """Deterministic ad-level rows. Used only when the ad-level flag is on."""
    day = since if since == until else since
    return [
        normalize_insight_row(
            {
                "campaign_id": "stub_campaign_1",
                "campaign_name": f"Stub Campaign ({ad_account_id})",
                "adset_id": "stub_adset_1",
                "adset_name": "Stub Ad Set",
                "ad_id": "stub_ad_1",
                "ad_name": "Stub Ad",
                "date_start": day,
                "date_stop": day,
                "spend": "40000",
                "impressions": "3000",
                "clicks": "40",
                "actions": [{"action_type": "lead", "value": "1"}],
            }
        )
    ]


def stub_campaign_insights(*, since: str, until: str, ad_account_id: str) -> list[dict[str, Any]]:
    """Deterministic stub rows for local dev without Meta token."""
    day = since if since == until else since
    return [
        normalize_insight_row(
            {
                "campaign_id": "stub_campaign_1",
                "campaign_name": f"Stub Campaign ({ad_account_id})",
                "date_start": day,
                "date_stop": day,
                "spend": "150000",
                "impressions": "12000",
                "clicks": "240",
                "reach": "9000",
                "frequency": "1.33",
                "cpc": "625",
                "cpm": "12500",
                "ctr": "0.02",
                "actions": [{"action_type": "lead", "value": "3"}],
            }
        )
    ]
