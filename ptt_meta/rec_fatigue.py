"""Ad fatigue score. Weights stay null, so there is no blended formula.

A score is 100 only when every signal that has a threshold fires, else 0.
The warm-audience frequency threshold is null, so that signal is not used.
Pausing a tired ad still requires another ad in the ad set that is not tired.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.policy_params import policy_param


def score_ad(ad: dict[str, Any]) -> dict[str, Any]:
    min_impressions = policy_param("PB-03.min_impressions").value
    frequency_limit = policy_param("PB-03.frequency_7d").value
    warm_limit = policy_param("PB-03.frequency_7d_warm").value
    ctr_drop_limit = policy_param("PB-03.ctr_drop_from_peak_pct").value
    threshold = policy_param("PB-03.fatigue_score_threshold").value
    weights = policy_param("PB-03.weights").value
    impressions = int(ad.get("impressions") or 0)
    notes = ["trọng số chưa cấu hình; chỉ dùng tín hiệu có ngưỡng"]
    if impressions < int(min_impressions or 0):
        return {"eligible": False, "score": None, "signals": [], "notes": notes + ["dưới ngưỡng impressions"], "recommend": False}
    applicable: list[str] = []
    fired: list[str] = []
    audience = str(ad.get("audience") or "cold")
    if audience == "warm":
        notes.append("frequency_7d_warm chưa cấu hình" if warm_limit is None else "audience ấm")
        if warm_limit is not None and float(ad.get("frequency_7d") or 0) > float(warm_limit):
            applicable.append("frequency_7d_warm")
            fired.append("frequency_7d_warm")
        elif warm_limit is not None:
            applicable.append("frequency_7d_warm")
    else:
        applicable.append("frequency_7d")
        if frequency_limit is not None and float(ad.get("frequency_7d") or 0) > float(frequency_limit):
            fired.append("frequency_7d")
    if ctr_drop_limit is not None:
        applicable.append("ctr_drop")
        if float(ad.get("ctr_drop_pct") or 0) > float(ctr_drop_limit):
            fired.append("ctr_drop")
    all_fired = bool(applicable) and all(name in fired for name in applicable)
    score = 100 if all_fired else 0
    recommend = bool(threshold is not None and weights is None and score >= int(threshold))
    return {"eligible": True, "score": score, "signals": fired, "notes": notes, "recommend": recommend, "weights": weights}


def propose_fatigue_pauses(ads: list[dict[str, Any]]) -> list[dict[str, Any]]:
    scored = [(ad, score_ad(ad)) for ad in ads]
    by_adset: dict[str, list[tuple[dict[str, Any], dict[str, Any]]]] = {}
    for ad, score in scored:
        by_adset.setdefault(str(ad.get("adset_id") or ""), []).append((ad, score))
    proposals: list[dict[str, Any]] = []
    for adset_id, rows in by_adset.items():
        good = [ad for ad, score in rows if not score["recommend"]]
        for ad, score in rows:
            if not score["recommend"]:
                continue
            if not good:
                continue
            backup = ad.get("backup_creative_id")
            proposals.append(
                {
                    "type": "pause_ad",
                    "playbook_code": "PB-03",
                    "object_id": str(ad.get("id") or ""),
                    "adset_id": adset_id,
                    "score": score["score"],
                    "evidence": {"signals": score["signals"], "notes": score["notes"], "weights": score["weights"]},
                    "backup_creative_id": backup,
                    "creative_task": None if backup else "tạo việc cho đội creative",
                }
            )
    return proposals
