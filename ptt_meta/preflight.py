"""Pre-flight for a draft or a live ad. Missing evidence is not a pass.

The banned-term dictionary starts empty. This module does not fetch a
landing page and does not open a socket. AUD-29 reuses the same landing
check. BLOCK means no change request. WARN means a person must approve.
"""
from __future__ import annotations

import ipaddress
from typing import Any
from urllib.parse import urlparse

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import policy_param
from ptt_meta.sac_policy import default_policy

FLAG = "PTT_META_AGENT_PREFLIGHT_ENABLED"


def preflight_enabled() -> bool:
    return flag_enabled(FLAG)


def run_preflight(draft: dict[str, Any], *, dictionary: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    if not preflight_enabled():
        return {"ran": False, "verdict": None, "cr_allowed": False, "checks": []}
    checks = [
        _terms(draft, dictionary if dictionary is not None else draft.get("dictionary")),
        _industry(draft),
        _sac(draft),
        _landing(draft),
        _geo(draft),
    ]
    verdict = _overall(checks)
    return {
        "ran": True,
        "verdict": verdict,
        "cr_allowed": verdict == "PASS",
        "needs_approval": verdict == "WARN",
        "checks": checks,
        "ruleset_version": "gd2-c8",
    }


def audit_landing_pages(ads: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """AUD-29. Same landing rules, still no network."""
    if not preflight_enabled():
        return []
    reports = []
    for ad in ads:
        check = _landing(ad)
        reports.append({"object_id": ad.get("id"), "check": check, "verdict": check["verdict"]})
    return reports


def _terms(draft: dict[str, Any], dictionary: list[dict[str, Any]] | None) -> dict[str, Any]:
    if not dictionary:
        return _check("FR-10.10", "WARN", "từ điển trống, chưa cấu hình")
    text = str(draft.get("text") or "")
    if not text:
        return _check("FR-10.10", "BLOCK", "thiếu nội dung để đối chiếu từ điển")
    worst = "PASS"
    for row in dictionary:
        term = str(row.get("term") or "")
        if term and term.casefold() in text.casefold():
            severity = str(row.get("severity") or policy_param("preflight.new_rule_default_verdict").value or "WARN")
            if severity not in {"PASS", "WARN", "BLOCK"}:
                severity = "WARN"
            worst = _worse(worst, severity)
    return _check("FR-10.10", worst, "đã đối chiếu từ điển")


def _industry(draft: dict[str, Any]) -> dict[str, Any]:
    industry = draft.get("industry")
    restricted = draft.get("restricted_industries")
    if industry is None or restricted is None:
        return _check("FR-10.11", "WARN", "ngành hạn chế chưa cấu hình")
    if industry in set(restricted):
        return _check("FR-10.11", "WARN", "ngành hạn chế, cần người duyệt")
    return _check("FR-10.11", "PASS", "ngành không nằm trong danh sách hạn chế")


def _sac(draft: dict[str, Any]) -> dict[str, Any]:
    if "special_ad_categories" not in draft:
        return _check("FR-10.12", "BLOCK", "thiếu special_ad_categories")
    countries = draft.get("target_countries")
    if not isinstance(countries, list):
        return _check("FR-10.22", "BLOCK", "không đọc được quốc gia nhắm")
    advertiser = draft.get("advertiser_country")
    if advertiser is None:
        return _check("FR-10.22", "BLOCK", "chưa biết quốc gia nhà quảng cáo")
    restricted = set(default_policy()["restricted_countries"])
    categories = set(draft.get("sac_categories") or [])
    declared = set(draft.get("special_ad_categories") or [])
    if categories & {"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES"} and set(countries) & restricted:
        needed = categories & {"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES"}
        if not needed <= declared:
            return _check("FR-10.22", "BLOCK", "campaign chạm quốc gia hạn chế nhưng chưa khai SAC")
    return _check("FR-10.22", "PASS", "khai báo SAC đủ để kiểm")


def _landing(draft: dict[str, Any]) -> dict[str, Any]:
    url = draft.get("landing_url")
    if not url:
        return _check("FR-10.13", "BLOCK", "thiếu URL landing")
    parsed = urlparse(str(url))
    if parsed.scheme != "https":
        return _check("FR-10.13", "BLOCK", "landing phải là HTTPS")
    if _internal_host(parsed.hostname):
        return _check("FR-10.13", "BLOCK", "chặn địa chỉ nội bộ")
    probe = draft.get("landing_probe")
    if not isinstance(probe, dict):
        return _check("FR-10.13", "BLOCK", "chưa có kết quả kiểm landing, không gọi mạng")
    timeout = policy_param("preflight.landing_timeout_seconds").value
    elapsed = probe.get("elapsed_seconds")
    if elapsed is None or (timeout is not None and float(elapsed) > float(timeout)):
        return _check("FR-10.13", "BLOCK", "landing quá thời gian hoặc thiếu thời gian đo")
    if int(probe.get("status") or 0) < 200 or int(probe.get("status") or 0) >= 400:
        return _check("FR-10.13", "BLOCK", "landing không trả về thành công")
    redirects = probe.get("redirect_hosts")
    if not isinstance(redirects, list):
        return _check("FR-10.13", "BLOCK", "chưa biết chuỗi chuyển hướng")
    allowed = {str(parsed.hostname or "").casefold()}
    allowed.update(str(host).casefold() for host in draft.get("allowed_domains") or [])
    for host in redirects:
        if str(host).casefold() not in allowed:
            return _check("FR-10.13", "BLOCK", "chuyển hướng sang tên miền lạ")
    keywords = draft.get("keywords") or []
    body = str(probe.get("body_text") or "")
    if not keywords:
        return _check("FR-10.13", "WARN", "thiếu từ khoá để đối chiếu landing")
    matched = sum(1 for word in keywords if str(word).casefold() in body.casefold())
    ratio = matched * 100 / len(keywords)
    minimum = policy_param("preflight.landing_keyword_match_min_pct").value
    if minimum is not None and ratio < float(minimum):
        return _check("FR-10.13", "WARN", "nội dung landing khớp dưới ngưỡng")
    return _check("FR-10.13", "PASS", "landing nằm trong ngưỡng đã cấu hình")


def _geo(draft: dict[str, Any]) -> dict[str, Any]:
    allowed = draft.get("allowed_locations", policy_param("geo.allowed_locations").value)
    if allowed is None:
        return _check("FR-10.14", "WARN", "geo.allowed_locations chưa cấu hình")
    countries = draft.get("target_countries")
    if not isinstance(countries, list):
        return _check("FR-10.14", "BLOCK", "thiếu targeting địa lý")
    if any(country not in set(allowed) for country in countries):
        return _check("FR-10.14", "BLOCK", "targeting ngoài danh sách địa lý")
    return _check("FR-10.14", "PASS", "targeting nằm trong danh sách")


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
    return (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
        or address.is_multicast
    )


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
