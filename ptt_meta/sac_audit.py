"""Read-only SAC audit. Country lists come from policy, not from this file."""
from __future__ import annotations

import json
import uuid
from typing import Any

from ptt_meta.sac_policy import sac_audit_enabled

SAC_VALUES = {"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES", "ISSUES_ELECTIONS_POLITICS"}
SKIPPED = {
    "AUD-35e": "sync chưa có tuổi, giới tính, loại trừ vị trí, lookalike",
    "AUD-35f": "sync chưa có authorization_category",
}


def parse_campaign_sac(raw: dict[str, Any]) -> dict[str, Any]:
    geo = raw.get("geo_locations") if isinstance(raw.get("geo_locations"), dict) else {}
    countries = [str(item).upper() for item in (geo.get("countries") or raw.get("countries") or [])]
    return {
        "id": str(raw.get("id") or ""),
        "declared": [str(item).upper() for item in (raw.get("special_ad_categories") or [])],
        "category_country": (str(raw.get("special_ad_category_country")).upper() if raw.get("special_ad_category_country") else ""),
        "countries": countries,
        "worldwide": bool(geo.get("worldwide") or raw.get("worldwide")),
        "writes_meta": False,
    }


def _finding(code: str, severity: str, evidence: str, object_id: str) -> dict[str, Any]:
    return {"code": code, "severity": severity, "evidence": evidence, "object_id": object_id, "writes_meta": False, "blocks": False}


def required_sac_decision(
    client: dict[str, Any],
    campaign: dict[str, Any],
    policy: dict[str, Any],
) -> dict[str, Any]:
    """FR-10.22. Does not invent a category when the case is not decided."""
    advertiser = str(client.get("advertiser_country") or "").upper()
    countries = {str(item).upper() for item in (campaign.get("countries") or [])}
    restricted = {str(item).upper() for item in (policy.get("restricted_countries") or [])}
    client_categories = {str(item).upper() for item in (client.get("sac_categories") or []) if item}
    if not advertiser or not countries:
        return {"status": "manual", "rule": "missing", "required": []}
    if advertiser == "VN" and countries == {"VN"}:
        return {"status": "decided", "rule": "vn_only_default_none", "required": ["NONE"]}
    housing_client = "HOUSING" in client_categories
    hits = bool(countries & restricted) or advertiser == "US"
    if housing_client and hits:
        rule = "us_advertiser" if advertiser == "US" else "restricted_country"
        return {"status": "decided", "rule": rule, "required": ["HOUSING"]}
    return {"status": "manual", "rule": "manual", "required": []}


def evaluate_sac(
    client: dict[str, Any],
    campaigns: list[dict[str, Any]],
    policy: dict[str, Any],
    decisions: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if not sac_audit_enabled():
        return {"ok": True, "skipped": True, "reason": "sac_audit_disabled", "findings": [], "skipped_parts": SKIPPED}
    restricted = {str(item).upper() for item in (policy.get("restricted_countries") or [])}
    client_categories = {str(item).upper() for item in (client.get("sac_categories") or []) if item}
    advertiser = str(client.get("advertiser_country") or "").upper()
    findings: list[dict[str, Any]] = []
    if not client_categories and client.get("sac_categories") is None:
        findings.append(_finding("sac_undeclared", "high", "Khách chưa khai SAC", str(client.get("id") or "")))
    if not advertiser:
        findings.append(_finding("advertiser_country", "high", "cần người xác nhận", str(client.get("id") or "")))
    known_decisions = decisions or []
    for campaign in campaigns:
        declared = [item for item in campaign.get("declared") or [] if item]
        declared_set = set(declared)
        countries = {str(item).upper() for item in (campaign.get("countries") or [])}
        object_id = str(campaign.get("id") or "")
        hits_restricted = bool(countries & restricted) or bool(campaign.get("worldwide"))
        declared_none = not declared_set or declared_set == {"NONE"}
        if "HOUSING" in client_categories and declared_none and (hits_restricted or advertiser == "US"):
            findings.append(_finding("AUD-35a", "critical", "Khai NONE khi phải HOUSING", object_id))
        real_sac = declared_set & SAC_VALUES
        if real_sac:
            country = str(campaign.get("category_country") or "")
            if not country or (countries and country not in countries):
                findings.append(_finding("AUD-35b", "high", "Thiếu hoặc lệch special_ad_category_country", object_id))
        if "CREDIT" in declared_set:
            findings.append(_finding("AUD-35c", "high", "Còn giá trị CREDIT", object_id))
        extra = real_sac - client_categories
        if extra:
            findings.append(_finding("AUD-35d", "high", "Danh mục khác sac_categories của khách", object_id))
        vn_only = advertiser == "VN" and countries == {"VN"} and declared_none
        has_reason = any(str(item.get("campaign_id") or "") == object_id for item in known_decisions)
        if vn_only and not has_reason:
            findings.append(_finding("AUD-21", "medium", "chưa có lý do", object_id))
    return {"ok": True, "skipped": False, "findings": findings, "skipped_parts": SKIPPED, "writes_meta": False}


def approve_declaration(
    *,
    declared_by: str,
    approver_id: str,
    caps: list[str],
) -> dict[str, Any]:
    if approver_id == declared_by:
        return {"ok": False, "error": "creator_cannot_approve"}
    if "meta_campaign_write:approve_high" not in caps:
        return {"ok": False, "error": "role_denied"}
    return {"ok": True}


def save_declaration(conn: Any, *, tenant_id: str, client_id: str, categories: list[str], advertiser_country: str | None, declared_by: str) -> str:
    row_id = str(uuid.uuid4())
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_client_context (
                id, tenant_id, client_id, sac_categories, advertiser_country, declared_by, status
            ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s::jsonb, %s, %s, 'nháp')
            """,
            (row_id, tenant_id, client_id, json.dumps(categories), advertiser_country, declared_by),
        )
    return row_id


def load_declaration(conn: Any, tenant_id: str, client_id: str) -> dict[str, Any] | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT sac_categories, advertiser_country, declared_by
            FROM meta_client_context
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (tenant_id, client_id),
        )
        row = cur.fetchone()
    if not row:
        return None
    return {"sac_categories": list(row[0]), "advertiser_country": row[1], "declared_by": row[2]}
