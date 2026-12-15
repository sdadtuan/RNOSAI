"""Read-only campaign audit (T1.10, T1.14). Findings are display-only.

Thresholds come from spec appendix A. A blank spec value stays unset and
that clause does not fire. This module does not write to Meta.
"""
from __future__ import annotations

from typing import Any
from urllib.parse import parse_qs, urlparse

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.anomaly import frequency_high, spend_without_leads
from ptt_meta.entity_sync import audit_rules_enabled
from ptt_meta.log_mask import mask_text

SPEC_COOLDOWN_DAYS = 7
SPEC_LIMITED_ALERT_DAYS = 7
SPEC_FREQUENCY = 3.0
SPEC_MIN_IMPRESSIONS = 5000
SPEC_SPEND_MULTIPLE = 2.0
SPEC_MIN_HOURS = 24
SPEC_MIN_ADS = 3
SPEC_WEEKLY_RESULTS = 50
SPEC_OUT_OF_AREA_PCT = 5
SPEC_SEVERITY = {"critical": 25, "high": 10, "medium": 4, "low": 1}
SPEC_GROUPS = {
    "measurement": 0.25,
    "structure": 0.20,
    "audience": 0.15,
    "creative": 0.15,
    "budget": 0.15,
    "policy": 0.10,
}
SPEC_INFLUENCE_FLOOR = 0.2
SPEC_GOOD = 80
SPEC_WATCH = 60
SPEC_TOP_N = 5
UTM_KEYS = ("utm_source", "utm_medium", "utm_campaign", "utm_content")


def _finding(
    code: str,
    severity: str,
    group: str,
    object_id: str,
    evidence: str,
    remedy: str,
    *,
    spend: float = 0,
    suggestion_only: bool = False,
    counts_score: bool = True,
) -> dict[str, Any]:
    return {
        "code": code,
        "severity": severity,
        "group": group,
        "object_id": object_id,
        "evidence": evidence,
        "remedy": remedy,
        "spend": spend,
        "suggestion_only": suggestion_only,
        "counts_score": counts_score,
        "writes_meta": False,
    }


def _cfg(config: dict[str, Any] | None, key: str, default: Any) -> Any:
    if config is None or key not in config:
        return default
    return config[key]


def _utm_problem(url: str, ad_id: str, adset_id: str) -> bool:
    query = parse_qs(urlparse(url or "").query)
    if any(key not in query or not query[key] for key in UTM_KEYS):
        return True
    blob = url or ""
    return ad_id not in blob and adset_id not in blob


def _influence(spend: float, total: float) -> float:
    if total <= 0:
        return SPEC_INFLUENCE_FLOOR
    share = spend / total
    if share < 0:
        share = 0
    if share > 1:
        share = 1
    return max(SPEC_INFLUENCE_FLOOR, share)


def evaluate_rules(snapshot: dict[str, Any], config: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    total = float(snapshot.get("account_spend") or 0)
    pixels = snapshot.get("pixels") or []
    if not pixels:
        found.append(_finding("AUD-01", "critical", "measurement", "account", "Không gắn pixel", "Gắn pixel", spend=total))
    else:
        silent_days = _cfg(config, "pixel_silent_days", None)
        age = pixels[0].get("last_event_age_days")
        if silent_days is not None and age is not None and age > silent_days:
            found.append(_finding("AUD-01", "critical", "measurement", "account", "Pixel im lặng quá ngưỡng cấu hình", "Kiểm sự kiện", spend=total))

    if snapshot.get("capi_enabled") is False:
        found.append(_finding("AUD-02", "high", "measurement", "account", "CAPI chưa bật", "Bật CAPI", spend=total))
    error_limit = _cfg(config, "capi_error_rate_pct", None)
    error_rate = snapshot.get("capi_error_rate_pct")
    if error_limit is not None and error_rate is not None and error_rate > error_limit:
        found.append(_finding("AUD-02", "high", "measurement", "account", "Tỷ lệ lỗi CAPI vượt ngưỡng cấu hình", "Sửa CAPI", spend=total))

    for ad in snapshot.get("ads") or []:
        if _utm_problem(str(ad.get("url") or ""), str(ad.get("id") or ""), str(ad.get("adset_id") or "")):
            found.append(_finding("AUD-04", "high", "measurement", str(ad.get("id") or ""), "Thiếu UTM hoặc thiếu id ad", "Thêm URL parameters", spend=float(ad.get("spend") or 0)))
        status = str(ad.get("status") or "").lower()
        if status in {"disapproved", "rejected", "with_issues"}:
            found.append(_finding("AUD-20", "critical", "policy", str(ad.get("id") or ""), "Ad bị từ chối", "Sửa nội dung, chỉ thông báo", spend=float(ad.get("spend") or 0)))
        max_age = _cfg(config, "creative_max_age_days", None)
        if max_age is not None and ad.get("age_days") is not None and ad.get("has_new_creative") is False and ad["age_days"] > max_age:
            found.append(_finding("AUD-13", "medium", "creative", str(ad.get("id") or ""), "Creative cũ quá ngưỡng cấu hình", "Thêm creative", spend=float(ad.get("spend") or 0)))

    for campaign in snapshot.get("campaigns") or []:
        if campaign.get("mapped") is False and float(campaign.get("spend") or 0) > 0:
            found.append(_finding("AUD-05", "medium", "measurement", str(campaign.get("id") or ""), "Chi tiêu chưa map khách", "Map campaign", spend=float(campaign.get("spend") or 0)))
        if campaign.get("advantage_plus") is False and campaign.get("advantage_plus_eligible") is True:
            found.append(
                _finding(
                    "AUD-26",
                    "low",
                    "structure",
                    str(campaign.get("id") or ""),
                    "Có thể thử Advantage+",
                    "Chỉ gợi ý, không tự bật",
                    suggestion_only=True,
                )
            )

    limited_days = _cfg(config, "limited_alert_days", SPEC_LIMITED_ALERT_DAYS)
    no_delivery_days = _cfg(config, "no_delivery_days", None)
    for adset in snapshot.get("adsets") or []:
        object_id = str(adset.get("id") or "")
        spend = float(adset.get("spend") or 0)
        status = str(adset.get("learning_status") or "UNKNOWN")
        days = adset.get("days_in_learning")
        if status == "FAIL" or (status == "LEARNING" and days is not None and limited_days is not None and days >= limited_days):
            found.append(
                _finding(
                    "AUD-08",
                    "high",
                    "structure",
                    object_id,
                    f"learning {status}, conversions {adset.get('learning_conversions')}",
                    "Đề xuất gộp hoặc mở audience, không tự sửa",
                    spend=spend,
                )
            )
        if (
            str(adset.get("status") or "") == "ACTIVE"
            and no_delivery_days is not None
            and adset.get("days_without_delivery") is not None
            and adset["days_without_delivery"] >= no_delivery_days
        ):
            found.append(_finding("AUD-12", "low", "structure", object_id, "ACTIVE nhưng không phân phối quá ngưỡng cấu hình", "Dọn dẹp", spend=spend))
        if frequency_high(
            adset.get("frequency"),
            int(adset.get("impressions") or 0),
            limit=float(_cfg(config, "frequency_limit", SPEC_FREQUENCY)),
            min_impressions=int(_cfg(config, "min_impressions", SPEC_MIN_IMPRESSIONS)),
            audience=adset.get("audience"),
            warm_limit=_cfg(config, "frequency_7d_warm", None),
        ):
            found.append(_finding("AUD-16", "high", "budget", object_id, "Tần suất cao trên audience lạnh", "Đề xuất xoay creative", spend=spend))
        if spend_without_leads(
            spend,
            int(adset.get("conversions") or 0),
            adset.get("target_cpa"),
            _cfg(config, "zero_result_multiple", SPEC_SPEND_MULTIPLE),
            hours_since_start=adset.get("hours_since_start"),
            min_hours_since_start=float(_cfg(config, "min_hours_since_start", SPEC_MIN_HOURS)),
            is_last_active_adset=bool(adset.get("is_last_active_adset")),
        ):
            found.append(_finding("AUD-19", "critical", "budget", object_id, "Chi không ra kết quả", "Đề xuất tạm dừng, không tự dừng", spend=spend))

    pacing_pct = _cfg(config, "pacing_alert_pct", None)
    forecast = snapshot.get("forecast_spend")
    budget = snapshot.get("month_budget")
    if pacing_pct is not None and forecast is not None and budget not in (None, 0):
        gap = abs(float(forecast) - float(budget)) / float(budget) * 100.0
        if gap > pacing_pct:
            found.append(_finding("AUD-18", "high", "budget", "account", "Pacing lệch ngưỡng cấu hình", "Đề xuất chỉnh ngân sách", spend=total))

    for lead in snapshot.get("crm_leads") or []:
        if not lead.get("ad_id") and not lead.get("adset_id"):
            found.append(_finding("AUD-23", "high", "measurement", str(lead.get("id") or ""), "Lead không gắn ad", "Sửa UTM", spend=0))
    match_floor = _cfg(config, "min_crm_match_pct", None)
    match_rate = snapshot.get("crm_match_pct")
    if match_floor is not None and match_rate is not None and match_rate < match_floor:
        found.append(_finding("AUD-23", "high", "measurement", "crm", "Tỷ lệ khớp lead dưới ngưỡng cấu hình", "Sửa webhook", spend=0))

    by_goal: dict[str, list[dict[str, Any]]] = {}
    for adset in snapshot.get("adsets") or []:
        by_goal.setdefault(str(adset.get("goal") or ""), []).append(adset)
    min_ads = int(_cfg(config, "min_ads_per_adset", SPEC_MIN_ADS))
    weekly_target = _cfg(config, "min_weekly_results", SPEC_WEEKLY_RESULTS)
    for goal, rows in by_goal.items():
        if len(rows) < 2 or not goal:
            continue
        fragmented = False
        for row in rows:
            ads_count = row.get("ads_count")
            if ads_count is not None and ads_count < min_ads:
                fragmented = True
            cpa = row.get("cpa")
            weekly_budget = row.get("weekly_budget")
            if cpa not in (None, 0) and weekly_budget is not None and weekly_target is not None:
                if float(weekly_budget) < float(weekly_target) * float(cpa):
                    fragmented = True
            if row.get("overlap") is True:
                fragmented = True
        if fragmented:
            found.append(_finding("AUD-25", "high", "structure", goal, "Cùng mục tiêu bị chia vụn", "Đề xuất gom, không tự gom", spend=sum(float(row.get("spend") or 0) for row in rows)))

    allowed = _cfg(config, "allowed_locations", None)
    if allowed is None:
        found.append(
            _finding(
                "AUD-27",
                "info",
                "audience",
                "geo",
                "Chưa có geo.allowed_locations, bỏ qua luật địa lý",
                "Cấu hình danh sách địa lý",
                counts_score=False,
            )
        )
    else:
        allowed_set = {str(item).upper() for item in allowed}
        outside_spend = 0.0
        for adset in snapshot.get("adsets") or []:
            places = [str(item).upper() for item in (adset.get("targeting_locations") or [])]
            if any(place not in allowed_set for place in places):
                spend = float(adset.get("spend") or 0)
                outside_spend += spend
                if spend > 0:
                    found.append(_finding("AUD-27", "critical", "audience", str(adset.get("id") or ""), "Targeting ngoài danh sách", "Đề xuất sửa targeting", spend=spend))
        alert_pct = _cfg(config, "out_of_area_spend_alert_pct", SPEC_OUT_OF_AREA_PCT)
        if total > 0 and alert_pct is not None and outside_spend / total * 100.0 > alert_pct:
            if not any(row["code"] == "AUD-27" and row["severity"] == "critical" for row in found):
                found.append(_finding("AUD-27", "critical", "audience", "breakdown", "Chi ngoài vùng vượt ngưỡng", "Đề xuất sửa targeting", spend=outside_spend))

    checklist = snapshot.get("checklist") or {}
    missing = []
    if checklist.get("business_verified") is not True:
        missing.append("business")
    admins = checklist.get("admins_with_2fa")
    if admins is None or int(admins) < 2:
        missing.append("2fa")
    if checklist.get("backup_payment") is not True:
        missing.append("payment")
    if checklist.get("dedicated_ad_account") is not True:
        missing.append("ad_account")
    if missing:
        found.append(_finding("AUD-28", "high", "policy", "onboarding", "Checklist chưa đủ: " + ",".join(missing), "Xác nhận tay", spend=0))
    if flag_enabled("PTT_META_AGENT_AUDIT_FULL_ENABLED"):
        found.extend(_gd2_full_rules(snapshot))
    return found


def _unconfigured(code: str, group: str) -> dict[str, Any]:
    return _finding(code, "low", group, "account", "chưa cấu hình", "Chờ ngưỡng", spend=0, counts_score=False)


def _gd2_full_rules(snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    primary = snapshot.get("primary_event")
    if primary is None:
        found.append(_unconfigured("AUD-03", "measurement"))
    else:
        for adset in snapshot.get("adsets") or []:
            event = adset.get("optimization_event")
            if event is not None and str(event) != str(primary):
                found.append(_finding("AUD-03", "high", "measurement", str(adset.get("id") or ""), "Sự kiện tối ưu lệch sự kiện chính", "Đề xuất đổi sự kiện", spend=float(adset.get("spend") or 0)))
    audiences: dict[str, list[str]] = {}
    for adset in snapshot.get("adsets") or []:
        if str(adset.get("status") or "") != "active":
            continue
        audience = adset.get("custom_audience_id")
        if audience:
            audiences.setdefault(str(audience), []).append(str(adset.get("id") or ""))
    for audience, ids in audiences.items():
        if len(ids) >= 2:
            found.append(_finding("AUD-06", "high", "structure", audience, "Cùng custom audience trên nhiều ad set", "Đề xuất gộp hoặc loại trừ", spend=0))
    found.append(_unconfigured("AUD-06", "structure"))
    goals: dict[str, list[dict[str, Any]]] = {}
    for campaign in snapshot.get("campaigns") or []:
        goal = campaign.get("objective")
        if goal:
            goals.setdefault(str(goal), []).append(campaign)
    for goal, rows in goals.items():
        countries = [tuple(sorted(row.get("countries") or [])) for row in rows]
        if len(rows) >= 2 and len(set(countries)) == 1 and countries[0]:
            found.append(_finding("AUD-07", "medium", "structure", goal, "Campaign cùng mục tiêu và cùng quốc gia. Công cụ overlap Meta chưa kiểm", "Đề xuất gộp", spend=0, suggestion_only=True))
    if snapshot.get("max_adsets_per_campaign") is None:
        found.append(_unconfigured("AUD-09", "structure"))
    for adset in snapshot.get("adsets") or []:
        if adset.get("ads_count") == 1:
            found.append(_finding("AUD-15", "low", "creative", str(adset.get("id") or ""), "Ad set chỉ có 1 ad", "Thêm biến thể", spend=float(adset.get("spend") or 0)))
    found.append(_unconfigured("AUD-10", "structure"))
    found.append(_unconfigured("AUD-11", "structure"))
    found.append(_unconfigured("AUD-15", "creative"))
    found.append(_unconfigured("AUD-17", "budget"))
    found.append(_unconfigured("AUD-22", "policy"))
    return found


def audit_public_lines(findings: list[dict[str, Any]]) -> list[str]:
    hidden = {"name", "full_name", "lead_name", "phone", "email", "sdt"}
    lines: list[str] = []
    for row in findings:
        visible = {key: value for key, value in row.items() if key not in hidden}
        evidence = mask_text(str(visible.get("evidence") or visible.get("note") or ""))
        lines.append(mask_text(f"{visible.get('code')} {visible.get('severity')} {visible.get('object_id')} {evidence}".strip()))
    return lines


def health_score(findings: list[dict[str, Any]], account_spend: float) -> dict[str, Any]:
    grouped = {name: 100.0 for name in SPEC_GROUPS}
    for row in findings:
        if not row.get("counts_score", True):
            continue
        weight = SPEC_SEVERITY.get(str(row.get("severity") or "").lower())
        group = row.get("group")
        if weight is None or group not in grouped:
            continue
        grouped[group] -= weight * _influence(float(row.get("spend") or 0), account_spend)
    for name in grouped:
        if grouped[name] < 0:
            grouped[name] = 0
    score = sum(grouped[name] * SPEC_GROUPS[name] for name in SPEC_GROUPS)
    if score >= SPEC_GOOD:
        rank = "Tốt"
    elif score >= SPEC_WATCH:
        rank = "Cần chú ý"
    else:
        rank = "Nguy cơ"
    return {"score": round(score, 2), "by_group": grouped, "rank": rank, "formula": "4.5.3"}


def priority_list(findings: list[dict[str, Any]], *, top_n: int = SPEC_TOP_N) -> list[dict[str, Any]]:
    ranked = []
    for row in findings:
        if not row.get("counts_score", True):
            continue
        weight = SPEC_SEVERITY.get(str(row.get("severity") or "").lower(), 0)
        fixable = 0.5 if row.get("suggestion_only") else 1
        ranked.append({**row, "priority": weight * float(row.get("spend") or 0) * fixable})
    ranked.sort(key=lambda item: item["priority"], reverse=True)
    return ranked[:top_n]


def run_audit(snapshot: dict[str, Any], config: dict[str, Any] | None = None, conn: Any | None = None) -> dict[str, Any]:
    if not audit_rules_enabled():
        return {"ok": True, "skipped": True, "reason": "audit_rules_disabled", "findings": [], "writes_meta": False}
    findings = evaluate_rules(snapshot, config)
    if conn is not None and snapshot.get("tenant_id"):
        from ptt_meta.pg_rows import save_finding

        for finding in findings:
            if finding.get("skipped"):
                continue
            save_finding(conn, str(snapshot["tenant_id"]), finding)
    return {
        "ok": True,
        "skipped": False,
        "findings": findings,
        "health": health_score(findings, float(snapshot.get("account_spend") or 0)),
        "priority": priority_list(findings),
        "writes_meta": False,
    }
