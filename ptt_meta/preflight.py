"""Pre-flight for a draft or a live ad. Missing evidence is not a pass.

Trusted configuration comes from the tenant, not from the draft. The draft
only carries text, the landing URL, declared categories, and targeting.
This module does not fetch a page and does not open a socket.
"""
from __future__ import annotations

import json
import logging
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping
from urllib.parse import urlparse
from uuid import uuid4
import ipaddress

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit
from ptt_meta.autonomy import ActorSession
from ptt_meta.policy_params import policy_param
from ptt_meta.sac_audit import required_sac_decision
from ptt_meta.sac_policy import default_policy
from ptt_meta.tenant_scope import apply_connection_scope, current_tenant_id, tenant_context

logger = logging.getLogger(__name__)

FLAG = "PTT_META_AGENT_PREFLIGHT_ENABLED"
RULESET = "gd2-c9"
DECLARE_CAP = "meta_agent_preflight:declare"
APPROVE_CAP = "meta_campaign_write:approve_high"
STATUS_DRAFT = "nháp"
STATUS_APPROVED = "đã duyệt"


@dataclass
class TrustedConfig:
    loaded: bool = False
    dictionary: list[dict[str, Any]] | None = None
    industry: str | None = None
    restricted_industries: list[str] | None = None
    sac_categories: list[str] | None = None
    advertiser_country: str | None = None
    allowed_locations: list[str] | None = None
    allowed_domains: list[str] | None = None
    client_loaded: bool = False


def preflight_enabled() -> bool:
    return flag_enabled(FLAG)


def run_preflight(
    draft: dict[str, Any],
    *,
    trusted: TrustedConfig | None = None,
    conn: Any | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    if not preflight_enabled():
        return {"ran": False, "verdict": None, "cr_allowed": False, "checks": []}
    source = trusted if trusted is not None else load_trusted(conn, draft)
    checks = [
        _terms(draft, source),
        _industry(draft, source),
        _sac(draft, source),
        _landing(draft, source, now or datetime.now(timezone.utc)),
        _geo(draft, source),
    ]
    verdict = _overall(checks)
    result = {
        "ran": True,
        "verdict": verdict,
        "cr_allowed": False,
        "needs_approval": verdict == "WARN",
        "checks": checks,
        "ruleset_version": RULESET,
        "write_requests": [],
    }
    if conn is not None:
        save_check(conn, draft, result)
    return result


def preflight_gate(result: Mapping[str, Any] | None, *, required: bool = True) -> dict[str, Any]:
    """Step 12 of the live policy (GĐ3 D5, AC-19). Reads a run_preflight result; runs nothing itself.

    BLOCK -> FAIL (no CR / DENY). WARN -> WARN + require_approval. PASS -> PASS. Not run while the action
    needs pre-flight -> not a pass: WARN + require_approval (proposal). Audit metadata keeps the ruleset
    version and rule_id / verdict per check, not the reasons (same as save_check)."""
    if not result or not result.get("ran"):
        if not required:
            return _gate("PASS", "Hành động không cần pre-flight nội dung.")
        return _gate("WARN", "Pre-flight chưa chạy nên không coi là đạt; cần người duyệt (đề xuất).",
                     require_approval=True, reason_code="E_PREFLIGHT_NOT_RUN")
    audit = {
        "ruleset_version": result.get("ruleset_version"),
        "verdict": result.get("verdict"),
        "checks": [{"rule_id": row.get("rule_id"), "verdict": row.get("verdict")}
                   for row in result.get("checks") or [] if isinstance(row, Mapping)],
    }
    verdict = result.get("verdict")
    if verdict == "BLOCK":
        return _gate("FAIL", "Pre-flight BLOCK: không tạo CR.", reason_code="E_PREFLIGHT_BLOCK", preflight=audit)
    if verdict == "WARN":
        return _gate("WARN", "Pre-flight WARN: cần người duyệt.", require_approval=True,
                     reason_code="E_PREFLIGHT_WARN", preflight=audit)
    if verdict == "PASS":
        return _gate("PASS", "Pre-flight PASS.", preflight=audit)
    return _gate("FAIL", "Kết quả pre-flight không đọc được; không coi là đạt.", reason_code="E_PREFLIGHT_BLOCK",
                 preflight=audit)


def _gate(result: str, explanation: str, **extra: Any) -> dict[str, Any]:
    row = {"step": 12, "rule_id": "PREFLIGHT", "result": result, "explanation": explanation}
    row.update(extra)
    return row


def load_trusted(conn: Any | None, draft: dict[str, Any]) -> TrustedConfig:
    """Read the approved client config. The draft cannot supply domains, locations, or industry."""
    tenant = current_tenant_id()
    client_id = str(draft.get("client_id") or "")
    if conn is None or not tenant or not client_id:
        return TrustedConfig(loaded=False)
    try:
        with tenant_context(tenant):
            apply_connection_scope(conn)
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT industry, allowed_domains, allowed_locations
                    FROM meta_client_preflight_config
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND status = %s
                    ORDER BY created_at DESC
                    LIMIT 1
                    """,
                    (tenant, client_id, STATUS_APPROVED),
                )
                config = cur.fetchone()
                cur.execute(
                    """
                    SELECT sac_categories, advertiser_country
                    FROM meta_client_context
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                    ORDER BY created_at DESC
                    LIMIT 1
                    """,
                    (tenant, client_id),
                )
                client = cur.fetchone()
                industry = None if config is None else config[0]
                domains = None if config is None else _json_list(config[1])
                locations = None if config is None else _json_list(config[2])
                dictionary: list[dict[str, Any]] | None = None
                if industry:
                    cur.execute(
                        """
                        SELECT term, severity
                        FROM meta_preflight_dictionaries
                        WHERE tenant_id = %s::uuid
                          AND client_id = %s::uuid
                          AND industry = %s
                        """,
                        (tenant, client_id, industry),
                    )
                    dictionary = [{"term": row[0], "severity": row[1]} for row in cur.fetchall()]
        categories: list[str] = []
        advertiser = None
        if client is not None:
            raw_categories = client[0]
            if isinstance(raw_categories, str):
                raw_categories = json.loads(raw_categories or "[]")
            categories = list(raw_categories or [])
            advertiser = client[1]
        return TrustedConfig(
            loaded=True,
            dictionary=dictionary,
            industry=industry,
            sac_categories=categories,
            advertiser_country=advertiser,
            allowed_locations=locations,
            allowed_domains=domains,
            client_loaded=client is not None,
        )
    except Exception as exc:
        logger.warning("load_trusted_failed exception=%s", type(exc).__name__)
        return TrustedConfig(loaded=False)


def declare_client_preflight(
    conn: Any,
    *,
    session: ActorSession,
    industry: str | None,
    allowed_domains: list[str] | None,
    allowed_locations: list[str] | None,
) -> dict[str, Any]:
    """AM declares a draft. It is not trusted until an Approver approves it."""
    if session.role == "client_viewer" or DECLARE_CAP not in session.caps:
        return {"ok": False, "error": "role_denied"}
    if not session.tenant_id or not session.client_id or not session.actor_id:
        return {"ok": False, "error": "tenant_mismatch"}
    row_id = str(uuid4())
    with tenant_context(session.tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_client_preflight_config (
                    id, tenant_id, client_id, industry, allowed_domains, allowed_locations, declared_by, status
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s::jsonb, %s::jsonb, %s, %s)
                """,
                (
                    row_id,
                    session.tenant_id,
                    session.client_id,
                    industry,
                    json.dumps(allowed_domains) if allowed_domains is not None else None,
                    json.dumps(allowed_locations) if allowed_locations is not None else None,
                    session.actor_id,
                    STATUS_DRAFT,
                ),
            )
    record_audit(
        AuditEvent(
            action="client_preflight_declare",
            actor=session.actor_id,
            object_ref=row_id,
            tenant_id=session.tenant_id,
            after={
                "status": STATUS_DRAFT,
                "has_industry": industry is not None,
                "domain_count": None if allowed_domains is None else len(allowed_domains),
                "location_count": None if allowed_locations is None else len(allowed_locations),
            },
        )
    )
    return {"ok": True, "id": row_id, "status": STATUS_DRAFT}


def approve_client_preflight(conn: Any, *, session: ActorSession, row_id: str) -> dict[str, Any]:
    """A different Approver approves the draft. The AM who declared it cannot approve it."""
    if APPROVE_CAP not in session.caps:
        return {"ok": False, "error": "role_denied"}
    if not session.tenant_id or not session.client_id:
        return {"ok": False, "error": "tenant_mismatch"}
    with tenant_context(session.tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT declared_by, status
                FROM meta_client_preflight_config
                WHERE id = %s::uuid AND tenant_id = %s::uuid AND client_id = %s::uuid
                """,
                (row_id, session.tenant_id, session.client_id),
            )
            row = cur.fetchone()
            if row is None:
                return {"ok": False, "error": "not_found"}
            if str(row[0]) == session.actor_id:
                return {"ok": False, "error": "creator_cannot_approve"}
            if str(row[1]) != STATUS_DRAFT:
                return {"ok": False, "error": "not_draft"}
            cur.execute(
                """
                UPDATE meta_client_preflight_config
                SET status = %s, approved_by = %s
                WHERE id = %s::uuid AND tenant_id = %s::uuid AND client_id = %s::uuid AND status = %s
                """,
                (STATUS_APPROVED, session.actor_id, row_id, session.tenant_id, session.client_id, STATUS_DRAFT),
            )
    record_audit(
        AuditEvent(
            action="client_preflight_approve",
            actor=session.actor_id,
            object_ref=row_id,
            tenant_id=session.tenant_id,
            before={"status": STATUS_DRAFT},
            after={"status": STATUS_APPROVED},
        )
    )
    return {"ok": True, "id": row_id, "status": STATUS_APPROVED}


def save_check(conn: Any, draft: dict[str, Any], result: dict[str, Any]) -> None:
    tenant = current_tenant_id()
    client_id = str(draft.get("client_id") or "")
    if not tenant or not client_id or not result.get("ran"):
        return
    safe_results = [{"rule_id": row["rule_id"], "verdict": row["verdict"]} for row in result["checks"]]
    with tenant_context(tenant):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_preflight_checks (
                    id, tenant_id, client_id, object_ref, ruleset_version, verdict, results
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s::jsonb)
                """,
                (
                    str(uuid4()),
                    tenant,
                    client_id,
                    str(draft.get("object_ref") or draft.get("id") or ""),
                    result["ruleset_version"],
                    result["verdict"],
                    json.dumps(safe_results, ensure_ascii=False),
                ),
            )


def audit_landing_pages(ads: list[dict[str, Any]], *, trusted: TrustedConfig | None = None) -> list[dict[str, Any]]:
    if not preflight_enabled():
        return []
    source = trusted or TrustedConfig(loaded=False)
    reports = []
    for ad in ads:
        check = _landing(ad, source, datetime.now(timezone.utc))
        reports.append(
            {
                "object_id": ad.get("id"),
                "code": "AUD-29",
                "severity": "critical",
                "check": {"rule_id": check["rule_id"], "verdict": check["verdict"]},
                "verdict": check["verdict"],
            }
        )
    return reports


def _terms(draft: dict[str, Any], source: TrustedConfig) -> dict[str, Any]:
    if not source.loaded:
        return _check("FR-10.10", "BLOCK", "không đọc được từ điển")
    if not source.industry:
        return _check("FR-10.10", "BLOCK", "chưa khai ngành, không lọc từ theo ngành")
    if source.dictionary is None:
        return _check("FR-10.10", "BLOCK", "không đọc được từ điển")
    if not source.dictionary:
        return _check("FR-10.10", "WARN", "từ điển trống, chưa cấu hình")
    text = _norm(str(draft.get("text") or ""))
    if not text:
        return _check("FR-10.10", "BLOCK", "thiếu nội dung để đối chiếu từ điển")
    worst = "PASS"
    for row in source.dictionary:
        term = _norm(str(row.get("term") or ""))
        if not term or term not in text:
            continue
        severity = str(row.get("severity") or "")
        if severity not in {"WARN", "BLOCK"}:
            severity = str(policy_param("preflight.new_rule_default_verdict").value or "WARN")
            if severity not in {"WARN", "BLOCK"}:
                severity = "WARN"
        worst = _worse(worst, severity)
    return _check("FR-10.10", worst, "đã đối chiếu từ điển của tenant")


def _industry(draft: dict[str, Any], source: TrustedConfig) -> dict[str, Any]:
    del draft
    if not source.loaded or source.industry is None or source.restricted_industries is None:
        return _check("FR-10.11", "WARN", "ngành hạn chế chưa cấu hình")
    if source.industry in set(source.restricted_industries):
        return _check("FR-10.11", "WARN", "ngành hạn chế, cần người duyệt")
    return _check("FR-10.11", "PASS", "ngành không nằm trong danh sách hạn chế")


def _sac(draft: dict[str, Any], source: TrustedConfig) -> dict[str, Any]:
    if not source.loaded or not source.client_loaded:
        return _check("FR-10.18", "BLOCK", "không đọc được hồ sơ khách")
    if "special_ad_categories" not in draft:
        return _check("FR-10.12", "BLOCK", "thiếu special_ad_categories")
    countries = draft.get("target_countries")
    if not isinstance(countries, list) or not countries:
        return _check("FR-10.22", "BLOCK", "không đọc được quốc gia nhắm")
    decision = required_sac_decision(
        {"sac_categories": source.sac_categories or [], "advertiser_country": source.advertiser_country},
        {"countries": countries},
        default_policy(),
    )
    if decision["status"] != "decided":
        return _check("FR-10.22", "BLOCK", "chưa đủ căn cứ để tự chọn SAC, chờ Approver")
    declared = {str(item).upper() for item in (draft.get("special_ad_categories") or [])}
    required = {str(item).upper() for item in decision["required"]}
    if declared != required and not (required == {"NONE"} and declared in (set(), {"NONE"})):
        return _check("FR-10.22", "BLOCK", f"khai báo khác quyết định {decision['rule']}")
    if required & {"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES"} and not draft.get("special_ad_category_country"):
        return _check("FR-10.12", "BLOCK", "thiếu special_ad_category_country")
    if required & {"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES"}:
        return _check("FR-10.19", "WARN", "chưa kiểm targeting SAC")
    return _check("FR-10.22", "PASS", decision["rule"])


def _landing(draft: dict[str, Any], source: TrustedConfig, now: datetime) -> dict[str, Any]:
    url = draft.get("landing_url")
    if not url:
        return _check("FR-10.13", "BLOCK", "thiếu URL landing")
    parsed = urlparse(str(url))
    if parsed.scheme != "https":
        return _check("FR-10.13", "BLOCK", "landing phải là HTTPS")
    if _internal_host(parsed.hostname):
        return _check("FR-10.13", "BLOCK", "chặn địa chỉ nội bộ")
    domains = source.allowed_domains
    if not domains:
        return _check("FR-10.13", "BLOCK", "khách chưa khai danh sách tên miền")
    if not _host_allowed(parsed.hostname, domains):
        return _check("FR-10.13", "BLOCK", "tên miền landing chưa được khách khai")
    probe = draft.get("landing_probe")
    if not isinstance(probe, dict):
        return _check("FR-10.13", "BLOCK", "chưa có kết quả kiểm landing, không gọi mạng")
    if str(probe.get("url") or "") != str(url):
        return _check("FR-10.13", "BLOCK", "kết quả đo không khớp URL")
    measured = probe.get("measured_at")
    if not measured:
        return _check("FR-10.13", "BLOCK", "thiếu thời điểm đo")
    max_age = policy_param("preflight.probe_max_age_minutes").value
    if max_age is not None:
        try:
            stamp = datetime.fromisoformat(str(measured).replace("Z", "+00:00"))
            age = (now - stamp).total_seconds() / 60
            if age > float(max_age):
                return _check("FR-10.13", "BLOCK", "kết quả đo đã cũ")
        except (TypeError, ValueError):
            return _check("FR-10.13", "BLOCK", "thời điểm đo không đọc được")
    elapsed = _number(probe.get("elapsed_seconds"))
    status = _number(probe.get("status"))
    if elapsed is None or status is None:
        return _check("FR-10.13", "BLOCK", "số đo landing không đọc được")
    timeout = policy_param("preflight.landing_timeout_seconds").value
    if timeout is not None and elapsed > float(timeout):
        return _check("FR-10.13", "BLOCK", "landing quá thời gian")
    if status < 200 or status >= 400:
        return _check("FR-10.13", "BLOCK", "landing không trả về thành công")
    redirects = probe.get("redirect_hosts")
    if not isinstance(redirects, list):
        return _check("FR-10.13", "BLOCK", "chưa biết chuỗi chuyển hướng")
    for host in redirects:
        if not _host_allowed(str(host), domains):
            return _check("FR-10.13", "BLOCK", "chuyển hướng sang tên miền chưa khai")
    keywords = draft.get("keywords") or []
    body = str(probe.get("body_text") or "")
    if not keywords:
        return _check("FR-10.13", "WARN", "thiếu từ khoá để đối chiếu landing")
    matched = sum(1 for word in keywords if _norm(str(word)) in _norm(body))
    ratio = matched * 100 / len(keywords)
    minimum = policy_param("preflight.landing_keyword_match_min_pct").value
    if minimum is not None and ratio < float(minimum):
        return _check("FR-10.13", "WARN", "nội dung landing khớp dưới ngưỡng")
    return _check("FR-10.13", "PASS", "landing nằm trong danh sách tên miền của khách")


def _geo(draft: dict[str, Any], source: TrustedConfig) -> dict[str, Any]:
    if not source.loaded:
        return _check("FR-10.14", "BLOCK", "không đọc được cấu hình địa lý")
    allowed = source.allowed_locations
    if allowed is None:
        return _check("FR-10.14", "WARN", "khách chưa khai geo.allowed_locations")
    countries = draft.get("target_countries")
    if not isinstance(countries, list):
        return _check("FR-10.14", "BLOCK", "thiếu targeting địa lý")
    if any(country not in set(allowed) for country in countries):
        return _check("FR-10.14", "BLOCK", "targeting ngoài danh sách địa lý")
    return _check("FR-10.14", "PASS", "targeting nằm trong danh sách")


def _host_allowed(hostname: str | None, domains: list[str]) -> bool:
    host = str(hostname or "").casefold().rstrip(".")
    if not host:
        return False
    for domain in domains:
        allowed = str(domain).casefold().rstrip(".")
        if not allowed:
            continue
        if host == allowed or host.endswith("." + allowed):
            return True
    return False


def _internal_host(hostname: str | None) -> bool:
    if not hostname:
        return True
    host = hostname.strip("[]").casefold()
    if host in {"localhost", "metadata", "metadata.google.internal"}:
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_private or address.is_loopback or address.is_link_local or address.is_reserved or address.is_multicast


def _json_list(value: Any) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, str):
        value = json.loads(value)
    if value is None:
        return None
    if isinstance(value, list):
        return [str(item) for item in value]
    return None


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None


def _norm(value: str) -> str:
    return unicodedata.normalize("NFC", value).casefold()


def _overall(checks: list[dict[str, Any]]) -> str:
    verdict = "PASS"
    for check in checks:
        verdict = _worse(verdict, str(check["verdict"]))
    return verdict


def _worse(left: str, right: str) -> str:
    rank = {"PASS": 0, "WARN": 1, "BLOCK": 2}
    return left if rank.get(left, 1) >= rank.get(right, 1) else right


def _check(rule_id: str, verdict: str, reason: str) -> dict[str, Any]:
    return {"rule_id": rule_id, "verdict": verdict, "reason": reason}
