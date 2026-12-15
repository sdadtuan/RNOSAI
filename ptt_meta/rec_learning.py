"""Learning gate, change batches, and PB-12/13/14. Nothing is applied.

UNKNOWN is treated as still learning. A budget move above the third-party
20% mark is only a label. PB-13 never pauses by itself (FR-9.30). PB-14
stays off until its parameter is turned on.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import basis_points, policy_param

_EXCEPTIONS = frozenset({"PB-01", "PB-07", "AUD-27"})
_WEEKDAY = {"MON": 0, "TUE": 1, "WED": 2, "THU": 3, "FRI": 4, "SAT": 5, "SUN": 6}
POLICY_FLAG = "PTT_META_AGENT_POLICY_SIM_ENABLED"
RECOMMENDATION_FLAG = "PTT_META_AGENT_RECOMMENDATIONS_ENABLED"


class LearningStore:
    def __init__(self) -> None:
        self.batches: list[dict[str, Any]] = []
        self.write_requests: list[dict[str, Any]] = []

    def add_batch(self, row: dict[str, Any]) -> None:
        self.batches.append(row)


def optimization_block(
    status: Any,
    days_since_significant: int | None,
    *,
    playbook: str = "",
    hard_cap_breach: bool = False,
) -> str | None:
    """Return a Vietnamese reason when an optimisation must not be proposed."""
    if hard_cap_breach or playbook in _EXCEPTIONS:
        return None
    if status is None or status is True or status in {"UNKNOWN", "LEARNING"}:
        return "đang học hoặc UNKNOWN, coi như đang học"
    cooldown = policy_param("learning.cooldown_days_after_significant_edit").value
    if days_since_significant is not None and cooldown is not None and int(days_since_significant) < int(cooldown):
        return f"còn cooldown {cooldown} ngày sau thay đổi lớn"
    return None


def significant_edit_label(pct: Any) -> str | None:
    threshold = policy_param("learning.budget_change_significant_pct").value
    if pct is None or threshold is None:
        return None
    if basis_points(abs(Decimal(str(pct)))) > basis_points(threshold):
        return "có nguy cơ học lại"
    return None


def propose_merge(adsets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    minimum = int(policy_param("structure.min_ads_per_adset").value or 0)
    reference = policy_param("structure.min_weekly_results_per_adset_target").value
    groups: dict[str, list[dict[str, Any]]] = {}
    for row in adsets:
        if row.get("objective") is None or int(row.get("ads") or 0) >= minimum:
            continue
        groups.setdefault(str(row["objective"]), []).append(row)
    proposals: list[dict[str, Any]] = []
    for objective, rows in groups.items():
        if len(rows) < 2:
            continue
        known = [row.get("weekly_results") for row in rows]
        if any(value is None for value in known):
            estimate = None
            question = "không có đủ kết quả tuần để ước tính sau khi gom"
        else:
            estimate = sum(int(value) for value in known)
            question = None
        proposals.append(
            {
                "playbook_code": "PB-12",
                "type": "merge_adsets",
                "risk_level": "R3",
                "needs_approval": True,
                "confidence": "thấp",
                "objective": objective,
                "adset_ids": [str(row["id"]) for row in rows],
                "weekly_results_estimate": estimate,
                "weekly_results_reference": reference,
                "question": question,
                "action": {"code": "targeting_change", "playbook_code": "PB-12"},
            }
        )
    return proposals


def propose_consecutive_breach(obj: dict[str, Any], checks: list[dict[str, Any]]) -> dict[str, Any] | None:
    needed = int(policy_param("consecutive_breach.checks").value or 0)
    threshold = policy_param("consecutive_breach.threshold_pct").value
    target = obj.get("target_cpl")
    if target is None or threshold is None or len(checks) < needed:
        return None
    recent = checks[-needed:]
    if not all(_over_target(row.get("cpl"), target, threshold) for row in recent):
        return None
    return {
        "playbook_code": "PB-13",
        "type": "pause_review",
        "code": "pause_adset",
        "object_id": str(obj.get("id") or ""),
        "risk_level": "R2",
        "needs_approval": True,
        "auto_pause": bool(policy_param("PB-13.auto_pause").value),
        "confidence": "thấp",
        "note": "FR-9.30: CPL vượt ngưỡng liên tiếp chỉ là đề xuất chờ duyệt, không tự tạm dừng",
        "action": {"code": "pause_adset", "playbook_code": "PB-13"},
    }


def propose_scale_step(obj: dict[str, Any], *, enabled: bool | None = None) -> dict[str, Any]:
    turned_on = policy_param("PB-14.enabled").value if enabled is None else enabled
    if not turned_on:
        return {"proposed": False, "playbook_code": "PB-14", "reason": "PB-14 mặc định tắt"}
    blocked = optimization_block(
        obj.get("learning_status"),
        obj.get("days_since_significant_edit"),
        playbook="PB-14",
    )
    if blocked:
        return {"proposed": False, "playbook_code": "PB-14", "reason": blocked}
    gap = obj.get("days_since_scale_step")
    minimum = policy_param("scaling.min_days_between_steps").value
    if gap is None or minimum is None or int(gap) < int(minimum):
        return {"proposed": False, "playbook_code": "PB-14", "reason": "chưa đủ ngày giữa hai bậc"}
    if obj.get("crm_conflict"):
        return {"proposed": False, "playbook_code": "PB-14", "reason": "dữ liệu CRM mâu thuẫn"}
    step = int(policy_param("scaling.max_step_pct").value or 0)
    return {
        "proposed": True,
        "playbook_code": "PB-14",
        "code": "budget_increase",
        "pct": step,
        "risk_level": "R2",
        "needs_approval": False,
        "confidence": "thấp",
        "action": {"code": "budget_increase", "pct": step, "playbook_code": "PB-14", "currency": obj.get("currency")},
    }


def propose_creative_batch(
    adset: dict[str, Any],
    creative_ids: list[str],
    *,
    batches_in_window: int,
) -> dict[str, Any] | None:
    window = policy_param("change_batching.window_days").value
    if not creative_ids:
        return None
    blocked = optimization_block(adset.get("learning_status"), adset.get("days_since_significant_edit"))
    if blocked or int(batches_in_window) >= 1:
        return None
    return {
        "playbook_code": "FR-6.10",
        "adset_id": str(adset.get("id") or ""),
        "creative_ids": list(creative_ids),
        "window_days": window,
        "batches": 1,
        "confidence": "thấp",
    }


def place_change_batch(
    changes: list[dict[str, Any]],
    *,
    existing: list[dict[str, Any]],
    now: datetime,
    tenant_id: str,
    ad_account_id: str,
) -> dict[str, Any]:
    week = now.strftime("%G-W%V")
    cap = int(policy_param("change_batching.max_batches_per_week").value or 0)
    used = [row for row in existing if row.get("week") == week and row.get("status") == "simulated"]
    adset_ids = sorted({str(row["adset_id"]) for row in changes if row.get("adset_id")})
    recommendation_ids = [str(row["recommendation_id"]) for row in changes if row.get("recommendation_id")]
    if len(used) >= cap:
        return {
            "tenant_id": tenant_id,
            "ad_account_id": ad_account_id,
            "status": "skipped_full",
            "scheduled_at": None,
            "week": week,
            "adset_ids": adset_ids,
            "recommendation_ids": recommendation_ids,
        }
    preferred = policy_param("change_batching.preferred_days").value or ()
    return {
        "tenant_id": tenant_id,
        "ad_account_id": ad_account_id,
        "status": "simulated",
        "scheduled_at": _next_preferred(now, preferred),
        "week": week,
        "adset_ids": adset_ids,
        "recommendation_ids": recommendation_ids,
    }


def attach_policy(proposal: dict[str, Any], context: dict[str, Any]) -> dict[str, Any]:
    row = dict(proposal)
    if not flag_enabled(POLICY_FLAG):
        row["policy_note"] = "chưa đánh giá policy"
        return row
    from ptt_meta.meta_policy import simulate_policy

    action = dict(row.get("action") or {})
    row["policy"] = simulate_policy(action, context)
    return row


def publish_batch(store: LearningStore | None, batch: dict[str, Any]) -> dict[str, Any] | None:
    if not flag_enabled(RECOMMENDATION_FLAG) or store is None:
        return None
    store.add_batch(batch)
    return batch


def _over_target(cpl: Any, target: Any, threshold: Any) -> bool:
    if cpl is None:
        return False
    return Decimal(str(cpl)) * Decimal(100) > Decimal(str(target)) * (Decimal(100) + Decimal(str(threshold)))


def _next_preferred(now: datetime, days: Any) -> datetime:
    wanted = {_WEEKDAY[str(name)] for name in days if str(name) in _WEEKDAY}
    for offset in range(0, 14):
        candidate = now + timedelta(days=offset)
        if candidate.weekday() in wanted:
            return candidate.replace(hour=9, minute=0, second=0, microsecond=0)
    return now
