"""Learning gate, change batches, and PB-12/13/14. Nothing is applied.

UNKNOWN is treated as still learning. A budget move above the third-party
20% mark is only a label. PB-13 never pauses by itself (FR-9.30). PB-14
stays off until its parameter is turned on. The live autonomy level is L1,
so a scale step always needs a person; shadow_if_l2 is the L2 preview.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import PLATFORM_AUTO_CAP_PCT, basis_points, policy_param
from ptt_meta.spend_guard import assess_spend_increase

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


def propose_merge(
    adsets: list[dict[str, Any]],
    *,
    now: datetime,
    timezone_name: str,
    existing: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    minimum = policy_param("structure.min_ads_per_adset").value
    reference = policy_param("structure.min_weekly_results_per_adset_target").value
    groups: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    for row in adsets:
        key = _merge_key(row)
        if key is None or not _merge_signals(row, minimum, reference)[0]:
            continue
        groups.setdefault(key, []).append(row)
    proposals: list[dict[str, Any]] = []
    for key, rows in groups.items():
        if len(rows) < 2:
            continue
        signal_rows = []
        for row in rows:
            fired, budget_note = _merge_signals(row, minimum, reference)
            signal_rows.append({"id": str(row["id"]), "signals": fired, "budget": budget_note})
        known = [row.get("weekly_results") for row in rows]
        total = None if any(value is None for value in known) else sum(int(value) for value in known)
        question = "số ad set đích không có trong spec nên không chia kết quả cho từng ad set đích"
        proposals.append(
            {
                "playbook_code": "PB-12",
                "type": "merge_adsets",
                "risk_level": "R3",
                "needs_approval": True,
                "confidence": "thấp",
                "tenant_id": key[0],
                "client_id": key[1],
                "ad_account_id": key[2],
                "objective": key[4],
                "adset_ids": [str(row["id"]) for row in rows],
                "signals": signal_rows,
                "audience_overlap": "chưa kiểm",
                "weekly_results_total": total,
                "destination_adset_count": None,
                "weekly_results_per_destination": None,
                "weekly_results_reference": reference,
                "question": question,
                "action": {"code": "targeting_change", "playbook_code": "PB-12"},
                "batch": place_change_batch(
                    [{"adset_id": str(row["id"]), "playbook_code": "PB-12"} for row in rows],
                    existing=list(existing or []),
                    now=now,
                    tenant_id=str(key[0]),
                    ad_account_id=str(key[2]),
                    timezone_name=timezone_name,
                ),
            }
        )
    return proposals


def propose_consecutive_breach(obj: dict[str, Any], checks: list[dict[str, Any]]) -> dict[str, Any] | None:
    needed = policy_param("consecutive_breach.checks").value
    threshold = policy_param("consecutive_breach.threshold_pct").value
    target = obj.get("target_cpl")
    if needed is None or threshold is None or target is None:
        return None
    needed_count = int(needed)
    if needed_count <= 0:
        return None
    recent = _consecutive_tail(checks, needed_count)
    if recent is None:
        return None
    if not all(_over_target(row.get("cpl"), target, threshold) for row in recent):
        return None
    min_results = policy_param("PB-13.min_results").value
    min_spend = policy_param("PB-13.min_spend").value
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
        "evidence": {
            "min_results": min_results,
            "min_spend": min_spend,
            "min_data": "chưa cấu hình dữ liệu tối thiểu mỗi lần kiểm" if min_results is None or min_spend is None else "đã cấu hình",
        },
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
    if obj.get("crm_confirmed") is not True:
        return {"proposed": False, "playbook_code": "PB-14", "reason": "thiếu xác nhận CRM"}
    if obj.get("crm_conflict"):
        return {"proposed": False, "playbook_code": "PB-14", "reason": "dữ liệu CRM mâu thuẫn"}
    if obj.get("protective_worsened") is True:
        return {"proposed": False, "playbook_code": "PB-14", "reason": "chỉ số bảo vệ xấu đi"}
    stable = policy_param("PB-14.stable_criteria").value
    step_cap = policy_param("scaling.max_step_pct").value
    tenant_cap = obj.get("tenant_auto_increase_pct")
    if tenant_cap is None:
        tenant_cap = PLATFORM_AUTO_CAP_PCT
    auto_cap = min(basis_points(PLATFORM_AUTO_CAP_PCT), basis_points(tenant_cap), basis_points(step_cap))
    prior = 0 if obj.get("prior_pct_24h") is None else basis_points(obj["prior_pct_24h"])
    room = auto_cap - prior
    if room <= 0:
        return {"proposed": False, "playbook_code": "PB-14", "reason": "cộng dồn 24 giờ đã chạm trần tự áp dụng"}
    pct = room // 100 if room % 100 == 0 else Decimal(room) / Decimal(100)
    guard = assess_spend_increase(
        proposed_pct=pct,
        increases=list(obj.get("increase_history") or []),
        now=obj.get("now"),
        object_id=str(obj.get("id") or ""),
        ad_account_id=str(obj.get("ad_account_id") or ""),
        meta_suggested_pct=obj.get("meta_suggested_pct"),
    )
    if guard["over_count"] or guard["over_total"] or guard["over_count_account"] or guard["over_total_account"]:
        return {
            "proposed": False,
            "playbook_code": "PB-14",
            "reason": "chạm spend_increase_guard",
            "guard": guard,
        }
    shadow = "REQUIRE_APPROVAL" if guard["needs_approval"] else "ALLOW_AUTO"
    return {
        "proposed": True,
        "playbook_code": "PB-14",
        "code": "budget_increase",
        "pct": pct,
        "risk_level": "R2",
        "needs_approval": True,
        "shadow_if_l2": shadow,
        "confidence": guard["confidence"],
        "guard": guard,
        "evidence": {
            "stable_criteria": stable,
            "question": None if stable is not None else "PB-14 không nêu tiêu chí đối tượng tốt ổn định",
            "prior_pct_24h": obj.get("prior_pct_24h"),
        },
        "action": {
            "code": "budget_increase",
            "pct": pct,
            "playbook_code": "PB-14",
            "currency": obj.get("currency"),
        },
    }


def propose_creative_batch(
    adset: dict[str, Any],
    creative_ids: list[str],
    *,
    batches_in_window: int,
) -> dict[str, Any] | None:
    window = policy_param("change_batching.window_days").value
    cap = policy_param("change_batching.max_creative_batches_per_window").value
    if not creative_ids or cap is None:
        return None
    blocked = optimization_block(adset.get("learning_status"), adset.get("days_since_significant_edit"))
    if blocked or int(batches_in_window) >= int(cap):
        return None
    new_cap = policy_param("creative_bandit.max_new_ads_per_batch").value
    explore = policy_param("creative_bandit.max_explore_share").value
    return {
        "playbook_code": "FR-6.10",
        "adset_id": str(adset.get("id") or ""),
        "creative_ids": list(creative_ids),
        "window_days": window,
        "batches": int(cap),
        "confidence": "thấp",
        "evidence": {
            "max_new_ads_per_batch": new_cap,
            "max_explore_share": explore,
            "question": None
            if new_cap is not None and explore is not None
            else "FR-6.22 để trống số creative mới mỗi lô và tỷ lệ thăm dò",
        },
    }


def place_change_batch(
    changes: list[dict[str, Any]],
    *,
    existing: list[dict[str, Any]],
    now: datetime,
    tenant_id: str,
    ad_account_id: str,
    timezone_name: str,
) -> dict[str, Any]:
    quiet = [row for row in changes if not _is_urgent(row)]
    base = {
        "tenant_id": tenant_id,
        "ad_account_id": ad_account_id,
        "scheduled_at": None,
        "adset_ids": sorted({str(row["adset_id"]) for row in quiet if row.get("adset_id")}),
        "recommendation_ids": [str(row["recommendation_id"]) for row in quiet if row.get("recommendation_id")],
    }
    if not quiet:
        return {**base, "status": "not_batched", "week": None, "reason": "thay đổi bảo vệ không xếp đợt"}
    local_now = now.astimezone(ZoneInfo(timezone_name))
    hour = policy_param("change_batching.preferred_hour").value
    preferred = policy_param("change_batching.preferred_days").value or ()
    scheduled_on = _next_preferred_date(local_now, preferred, hour)
    week = _week_key(scheduled_on)
    question = None if hour is not None else "change_batching.preferred_hour không có trong spec, không tự đặt giờ"
    owned = [
        row
        for row in existing
        if row.get("tenant_id") == tenant_id
        and row.get("ad_account_id") == ad_account_id
        and row.get("week") == week
        and row.get("status") == "simulated"
    ]
    incoming = set(base["adset_ids"])
    for batch in owned:
        already = {str(item) for item in batch.get("adset_ids") or []}
        if incoming and incoming <= already:
            return {
                **base,
                "status": "attached",
                "week": week,
                "batch_id": batch.get("id"),
                "scheduled_on": batch.get("scheduled_on", scheduled_on),
                "question": question,
            }
    cap = policy_param("change_batching.max_batches_per_week").value
    if cap is not None and len(owned) >= int(cap):
        return {**base, "status": "skipped_full", "week": week, "scheduled_on": None, "question": question}
    return {
        **base,
        "status": "simulated",
        "week": week,
        "scheduled_on": scheduled_on,
        "question": question,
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


def _merge_key(row: dict[str, Any]) -> tuple[Any, ...] | None:
    if row.get("level") not in {None, "adset"}:
        return None
    parts = (
        row.get("tenant_id"),
        row.get("client_id"),
        row.get("ad_account_id"),
        row.get("campaign_id"),
        row.get("objective"),
        row.get("optimization_event"),
        row.get("currency"),
    )
    if any(part in {None, ""} for part in parts):
        return None
    return tuple(str(part) for part in parts)


def _merge_signals(row: dict[str, Any], minimum: Any, reference: Any) -> tuple[list[str], str]:
    fired: list[str] = []
    if minimum is not None and row.get("ads") is not None and int(row["ads"]) < int(minimum):
        fired.append("ít creative")
    budget = row.get("weekly_budget")
    cpa = row.get("cpa")
    if budget is None or cpa is None or reference is None or int(cpa) <= 0:
        budget_note = "chưa kiểm"
    elif int(budget) // int(cpa) < int(reference):
        fired.append("ngân sách không đủ kết quả tuần")
        budget_note = "kích hoạt"
    else:
        budget_note = "đủ"
    return fired, budget_note


def _consecutive_tail(checks: list[dict[str, Any]], needed: int) -> list[dict[str, Any]] | None:
    if len(checks) < needed:
        return None
    if any(row.get("checked_at") is None or row.get("sequence") is None for row in checks):
        return None
    ordered = sorted(checks, key=lambda row: int(row["sequence"]))
    times = [str(row["checked_at"]) for row in ordered]
    if len(times) != len(set(times)):
        return None
    tail = ordered[-needed:]
    sequences = [int(row["sequence"]) for row in tail]
    if sequences != list(range(sequences[0], sequences[0] + needed)):
        return None
    return tail


def _over_target(cpl: Any, target: Any, threshold: Any) -> bool:
    if cpl is None:
        return False
    return Decimal(str(cpl)) * Decimal(100) > Decimal(str(target)) * (Decimal(100) + Decimal(str(threshold)))


def _is_urgent(row: dict[str, Any]) -> bool:
    return bool(row.get("hard_cap_breach")) or str(row.get("playbook_code") or "") in _EXCEPTIONS


def _next_preferred_date(local_now: datetime, days: Any, hour: Any) -> date:
    wanted = {_WEEKDAY[str(name)] for name in days if str(name) in _WEEKDAY}
    start = 1 if hour is None or _hour_has_passed(local_now, hour) else 0
    for offset in range(start, 21):
        candidate = local_now.date() + timedelta(days=offset)
        if candidate.weekday() in wanted:
            if offset == 0 and hour is not None and _hour_has_passed(local_now, hour):
                continue
            return candidate
    return local_now.date()


def _hour_has_passed(local_now: datetime, hour: Any) -> bool:
    if hour is None:
        return True
    return (local_now.hour, local_now.minute, local_now.second) >= (int(hour), 0, 0)


def _week_key(day: date) -> str:
    year, week, _weekday = day.isocalendar()
    return f"{year}-W{week:02d}"
