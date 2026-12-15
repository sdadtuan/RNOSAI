"""Ad fatigue score. Weights stay null, so there is no blended formula.

Cold and warm labels come from tenant rules. A missing rule, or a value the
rule does not name, is "unknown": frequency is not used. The recent CTR
window is not in the spec, so that parameter stays null and the drop is not
invented. A good ad is running, eligible, and not tired.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.policy_params import policy_param


def audience_label(ad: dict[str, Any], rules: dict[str, Any] | None) -> str:
    if not rules or not rules.get("field"):
        return "unknown"
    value = ad.get(str(rules["field"]))
    if value in set(rules.get("cold") or []):
        return "cold"
    if value in set(rules.get("warm") or []):
        return "warm"
    return "unknown"


def ctr_drop_from_daily(days: list[dict[str, Any]]) -> dict[str, Any]:
    """Peak CTR of the first three delivery days. Recent window stays null."""
    ordered = sorted(days, key=lambda row: str(row.get("date") or ""))
    delivery = [row for row in ordered if int(row.get("impressions") or 0) > 0]
    first = delivery[:3]
    peak = None
    if first:
        peak = max(int(row["clicks"]) / int(row["impressions"]) for row in first)
    window = policy_param("PB-03.recent_ctr_window_days").value
    evidence = {
        "first_delivery_days": [str(row.get("date")) for row in first],
        "peak_ctr": peak,
        "recent_window_days": window,
    }
    if window is None:
        evidence["question"] = "cửa sổ CTR gần nhất không có trong spec"
        return {"ctr_drop_pct": None, "evidence": evidence}
    recent = delivery[-int(window) :]
    recent_ctr = None
    if recent:
        clicks = sum(int(row.get("clicks") or 0) for row in recent)
        impressions = sum(int(row.get("impressions") or 0) for row in recent)
        if impressions:
            recent_ctr = clicks / impressions
    drop = None
    if peak and recent_ctr is not None and peak > 0:
        drop = (peak - recent_ctr) / peak * 100
    evidence["recent_days"] = [str(row.get("date")) for row in recent]
    evidence["recent_ctr"] = recent_ctr
    return {"ctr_drop_pct": drop, "evidence": evidence}


def score_ad(ad: dict[str, Any], *, audience_rules: dict[str, Any] | None = None) -> dict[str, Any]:
    min_impressions = policy_param("PB-03.min_impressions").value
    frequency_limit = policy_param("PB-03.frequency_7d").value
    warm_limit = policy_param("PB-03.frequency_7d_warm").value
    ctr_drop_limit = policy_param("PB-03.ctr_drop_from_peak_pct").value
    threshold = policy_param("PB-03.fatigue_score_threshold").value
    weights = policy_param("PB-03.weights").value
    impressions = int(ad.get("impressions") or 0)
    notes = ["trọng số chưa cấu hình; chỉ dùng tín hiệu có ngưỡng"]
    label = audience_label(ad, audience_rules)
    notes.append(f"audience={label}")
    ctr_evidence = None
    if ad.get("daily"):
        computed = ctr_drop_from_daily(ad["daily"])
        ctr_drop = computed["ctr_drop_pct"]
        ctr_evidence = computed["evidence"]
        if ctr_drop is None:
            notes.append(str(computed["evidence"].get("question") or "CTR gần nhất chưa cấu hình"))
    else:
        ctr_drop = ad.get("ctr_drop_pct")
    if impressions < int(min_impressions or 0):
        return {
            "eligible": False,
            "score": None,
            "signals": [],
            "notes": notes + ["dưới ngưỡng impressions"],
            "recommend": False,
            "audience": label,
            "ctr_evidence": ctr_evidence,
        }
    applicable: list[str] = []
    fired: list[str] = []
    if label == "unknown":
        notes.append("không xác định lạnh/ấm; không dùng tần suất")
    elif label == "warm":
        if warm_limit is None:
            notes.append("frequency_7d_warm chưa cấu hình")
        else:
            applicable.append("frequency_7d_warm")
            if float(ad.get("frequency_7d") or 0) > float(warm_limit):
                fired.append("frequency_7d_warm")
    else:
        applicable.append("frequency_7d")
        if frequency_limit is not None and float(ad.get("frequency_7d") or 0) > float(frequency_limit):
            fired.append("frequency_7d")
    if ctr_drop is not None and ctr_drop_limit is not None:
        applicable.append("ctr_drop")
        if float(ctr_drop) > float(ctr_drop_limit):
            fired.append("ctr_drop")
    all_fired = bool(applicable) and all(name in fired for name in applicable)
    score = 100 if all_fired else 0
    recommend = bool(threshold is not None and weights is None and score >= int(threshold))
    return {
        "eligible": True,
        "score": score,
        "signals": fired,
        "notes": notes,
        "recommend": recommend,
        "weights": weights,
        "audience": label,
        "ctr_evidence": ctr_evidence,
    }


def _is_good(ad: dict[str, Any], score: dict[str, Any]) -> bool:
    return str(ad.get("status") or "") == "active" and score.get("eligible") is True and not score.get("recommend")


def propose_fatigue_pauses(
    ads: list[dict[str, Any]],
    *,
    tenant_id: str = "",
    pins: set[str] | None = None,
    audience_rules: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    if pins is None:
        from ptt_meta.rec_pause import read_pin_state

        state = read_pin_state(tenant_id)
        if state.state != "known":
            return []
        held = set(state.ids)
    else:
        held = pins
    scored = [(ad, score_ad(ad, audience_rules=audience_rules)) for ad in ads]
    by_adset: dict[str, list[tuple[dict[str, Any], dict[str, Any]]]] = {}
    for ad, score in scored:
        by_adset.setdefault(str(ad.get("adset_id") or ""), []).append((ad, score))
    proposals: list[dict[str, Any]] = []
    for adset_id, rows in by_adset.items():
        good = [ad for ad, score in rows if _is_good(ad, score)]
        for ad, score in rows:
            object_id = str(ad.get("id") or "")
            if object_id in held or not score["recommend"] or not good:
                continue
            backup = ad.get("backup_creative_id")
            proposals.append(
                {
                    "type": "pause_ad",
                    "playbook_code": "PB-03",
                    "object_id": object_id,
                    "adset_id": adset_id,
                    "score": score["score"],
                    "evidence": {
                        "signals": score["signals"],
                        "notes": score["notes"],
                        "weights": score["weights"],
                        "audience": score["audience"],
                        "ctr": score["ctr_evidence"],
                    },
                    "backup_creative_id": backup,
                    "creative_task": None if backup else "tạo việc cho đội creative",
                }
            )
    return proposals
