"""Policy evaluation for GĐ2. The result is a score, not an execution.

The live autonomy level is L1, so a change that would auto-apply at L2 is
stored as REQUIRE_APPROVAL. `shadow_if_l2` is only a preview for later shadow
runs. Kill switch, the write breaker, and the write quota are not installed;
those steps warn that they belong to GĐ3 instead of passing.
"""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import PLATFORM_AUTO_CAP_PCT, exceeds_platform_auto_cap, policy_param

FLAG = "PTT_META_AGENT_POLICY_SIM_ENABLED"

# Phụ lục A. These codes are never auto-applied.
NEVER_AUTO = frozenset(
    {
        "content_publish_unreviewed",
        "post_delete",
        "ai_disclosure_remove",
        "private_reply_auto",
        "sac_targeting_or_creative_change",
        "activate",
        "targeting_change",
        "bid_strategy_change",
        "ad_copy_apply",
        "ab_test",
        "customer_list_upload",
        "delete",
        "policy_change",
        "raise_cap",
    }
)
# Question 22 is open: a pause is not treated as a 100% cut, and it always needs a person.
PAUSE_NEEDS_APPROVAL = frozenset({"pause"})
AUTO_AT_L2 = frozenset(
    {
        "pause_ad",
        "pause_adset",
        "budget_decrease",
        "budget_increase",
        "budget_reallocate",
        "rename",
        "create_draft",
        "create_audience_rule",
        "create_lookalike",
        "add_exclusion",
        "url_tags",
    }
)
_RISK = {
    "rename": "R1",
    "create_draft": "R1",
    "create_audience_rule": "R1",
    "create_lookalike": "R1",
    "add_exclusion": "R2",
    "url_tags": "R2",
    "pause": "R2",
    "activate": "R3",
    "targeting_change": "R3",
    "bid_strategy_change": "R3",
    "ad_copy_apply": "R3",
    "ab_test": "R3",
    "customer_list_upload": "R3",
    "post_delete": "R3",
    "ai_disclosure_remove": "R3",
    "content_publish_unreviewed": "R3",
    "private_reply_auto": "R2",
    "sac_targeting_or_creative_change": "R3",
    "raise_cap": "R4",
    "policy_change": "R4",
    "delete": "R4",
}
_FRESHNESS = {"protect": "protect", "budget": "budget", "structure": "structure_creative"}
_PROTECTIVE = frozenset({"PB-01", "PB-07"})


class PolicyStore:
    def __init__(self) -> None:
        self.evaluations: list[dict[str, Any]] = []
        self.write_requests: list[dict[str, Any]] = []

    def add(self, row: dict[str, Any]) -> None:
        self.evaluations.append(row)


def simulate_policy(action: dict[str, Any], context: dict[str, Any] | None = None) -> dict[str, Any]:
    """Score one action. Does not write to Meta and does not open a change request."""
    ctx = dict(context or {})
    code = str(action.get("code") or "")
    checks = [
        _step_kill_switch(),
        _step_breaker(),
        _step_permission(ctx),
        _step_freshness(ctx),
        _step_matrix(action),
        _step_money(action, ctx),
        _step_velocity(action, ctx),
        _step_blackout(action, ctx),
        _step_conflict(ctx),
        _step_quota(),
        _step_learning(action, ctx),
        _step_guards(action, ctx),
        _step_risk(action, ctx),
    ]
    failed = [item for item in checks if item["result"] == "FAIL"]
    risk = checks[-1]["risk_level"]
    if failed:
        rule_id = failed[0]["rule_id"]
        shadow = "DENY"
        decision = "DENY"
        decision_code = f"DENY({rule_id})"
        explanation = " ".join(item["explanation"] for item in failed)
    else:
        shadow = checks[-1]["shadow_if_l2"]
        risk = checks[-1]["risk_level"] or "R2"
        decision = "REQUIRE_APPROVAL" if policy_param("autonomy.max_level").value == "L1" or shadow != "ALLOW_AUTO" else "ALLOW_AUTO"
        if decision == "DENY":
            decision_code = "DENY"
        elif decision == "ALLOW_AUTO":
            decision_code = "ALLOW_AUTO"
        else:
            decision_code = f"REQUIRE_APPROVAL({risk})"
        explanation = checks[-1]["explanation"]
    return {
        "decision": decision,
        "decision_code": decision_code,
        "risk_level": risk,
        "shadow_if_l2": shadow,
        "stage": "simulate",
        "recommendation_id": None,
        "checks": checks,
        "explanation": explanation,
        "applied_level": policy_param("autonomy.max_level").value,
        "action": code,
    }


def publish_simulation(
    *,
    store: PolicyStore | None,
    action: dict[str, Any],
    context: dict[str, Any] | None = None,
    recommendation_id: str | None = None,
) -> dict[str, Any]:
    """Persist a simulation only when the policy flag is on."""
    if not flag_enabled(FLAG) or store is None:
        return {
            "evaluated": False,
            "note": "chưa đánh giá policy",
            "stage": "simulate",
            "recommendation_id": recommendation_id,
        }
    row = simulate_policy(action, context)
    row["evaluated"] = True
    row["recommendation_id"] = recommendation_id
    row["evaluated_at"] = datetime.now(timezone.utc).isoformat()
    store.add(row)
    return row


def _check(step: int, rule_id: str, result: str, explanation: str, **extra: Any) -> dict[str, Any]:
    row = {"step": step, "rule_id": rule_id, "result": result, "explanation": explanation}
    row.update(extra)
    return row


def _step_kill_switch() -> dict[str, Any]:
    return _check(1, "KILL_SWITCH", "WARN", "Kill switch chưa triển khai (GĐ3).")


def _step_breaker() -> dict[str, Any]:
    return _check(2, "WRITE_BREAKER", "WARN", "Circuit breaker ghi chưa triển khai (GĐ3).")


def _step_permission(ctx: dict[str, Any]) -> dict[str, Any]:
    caps = ctx.get("caps") or []
    if "meta_agent_rec:decide" not in caps:
        return _check(3, "CAP", "FAIL", "Thiếu quyền meta_agent_rec:decide.")
    if not ctx.get("in_client_scope"):
        return _check(3, "CLIENT_SCOPE", "FAIL", "Khách không nằm trong phạm vi được giao.")
    return _check(3, "CAP", "PASS", "Đủ quyền và đúng phạm vi khách.")


def _step_freshness(ctx: dict[str, Any]) -> dict[str, Any]:
    limits = policy_param("data_freshness.max_age_minutes_by_action").value or {}
    kind = _FRESHNESS.get(str(ctx.get("freshness_kind") or "budget"), "budget")
    limit = limits.get(kind) if isinstance(limits, dict) else None
    age = ctx.get("data_age_minutes")
    if age is None or limit is None:
        return _check(4, "E_STALE_DATA", "WARN", "Không có tuổi dữ liệu để kiểm độ tươi.")
    if int(age) > int(limit):
        return _check(4, "E_STALE_DATA", "FAIL", f"Dữ liệu cũ hơn {limit} phút. E_STALE_DATA.")
    return _check(4, "E_STALE_DATA", "PASS", "Dữ liệu còn trong hạn độ tươi.")


def _step_matrix(action: dict[str, Any]) -> dict[str, Any]:
    code = str(action.get("code") or "")
    if code not in _RISK and code not in {"budget_increase", "budget_decrease", "budget_reallocate"}:
        return _check(5, "MATRIX", "FAIL", "Hành động không có trong ma trận nên bị từ chối.")
    if code == "create_draft" and str(action.get("status") or "PAUSED") != "PAUSED":
        return _check(5, "CREATE_PAUSED", "FAIL", "Đối tượng mới tạo phải ở trạng thái PAUSED.")
    return _check(5, "MATRIX", "PASS", "Hành động có trong ma trận.")


def _step_money(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    code = str(action.get("code") or "")
    if code in {"budget_increase", "budget_decrease", "budget_reallocate"} and not action.get("currency"):
        return _check(6, "CURRENCY", "FAIL", "Thiếu tiền tệ của ad account.")
    increase = ctx.get("tenant_auto_increase_pct", PLATFORM_AUTO_CAP_PCT)
    decrease = ctx.get("tenant_auto_decrease_pct", PLATFORM_AUTO_CAP_PCT)
    if exceeds_platform_auto_cap(float(increase)) or exceeds_platform_auto_cap(float(decrease)):
        return _check(6, "D2", "FAIL", "Tenant không được đặt trần tự áp dụng trên 10%.")
    caps = ctx.get("hard_caps")
    if not caps:
        return _check(6, "HARD_CAP", "WARN", "Chưa kiểm trần, thiếu cấu hình.")
    currency = str(action.get("currency") or "")
    total = int(ctx.get("configured_total") or 0)
    for name, raw in caps.items():
        if not isinstance(raw, dict) or raw.get("value") is None:
            continue
        if raw.get("currency") != currency:
            return _check(6, "CURRENCY", "FAIL", "Trần khai báo khác tiền tệ ad account. Không quy đổi.")
        if int(raw["value"]) < total:
            return _check(6, "HARD_CAP", "FAIL", f"Vi phạm trần cứng {name}. Không chuyển thành chờ duyệt.")
    return _check(6, "HARD_CAP", "PASS", "Đã kiểm trần cứng, không vượt.")


def _step_velocity(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    playbook = str(action.get("playbook_code") or "")
    hours_rule = policy_param("velocity.min_hours_between_edits").value or {}
    minimum = int(hours_rule.get("budget", 0)) if isinstance(hours_rule, dict) else 0
    if playbook not in _PROTECTIVE and int(ctx.get("hours_since_edit") or 0) < minimum:
        return _check(7, "MIN_HOURS", "FAIL", f"Chưa đủ {minimum} giờ kể từ lần sửa ngân sách trước.")
    limit = int(policy_param("velocity.max_agent_crs_per_day_per_ad_account").value or 0)
    if int(ctx.get("cr_count_today") or 0) >= limit:
        return _check(7, "CR_PER_DAY", "FAIL", f"Đã đủ {limit} đề xuất trong ngày cho ad account này.")
    shift_cap = int(policy_param("velocity.max_budget_shift_pct_per_day").value or 0)
    if int(ctx.get("shift_pct_today") or 0) > shift_cap:
        return _check(7, "SHIFT_PCT", "FAIL", f"Tổng ngân sách dịch chuyển trong ngày vượt {shift_cap}%.")
    if policy_param("risk.budget.max_abs_change_per_day").value is None:
        return _check(7, "MAX_ABS", "WARN", "Chưa kiểm số tiền tuyệt đối trong ngày vì tham số đang null.")
    return _check(7, "VELOCITY", "PASS", "Tốc độ thay đổi nằm trong giới hạn.")


def _step_blackout(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    playbook = str(action.get("playbook_code") or "")
    if playbook in _PROTECTIVE:
        return _check(8, "BLACKOUT", "PASS", "Hành động bảo vệ được phép trong giờ cấm.")
    window = str(policy_param("blackout.windows_ad_account_tz").value or "")
    if _inside_window(str(ctx.get("local_time") or ""), window):
        return _check(8, "BLACKOUT", "WARN", f"Đang trong giờ cấm {window} theo múi giờ ad account. CR sẽ ON_HOLD.")
    return _check(8, "BLACKOUT", "PASS", "Ngoài giờ cấm.")


def _step_conflict(ctx: dict[str, Any]) -> dict[str, Any]:
    if ctx.get("pinned"):
        return _check(9, "PIN", "FAIL", "Đối tượng đang được ghim, không đề xuất.")
    yield_hours = int(policy_param("velocity.manual_edit_yield_hours").value or 0)
    if int(ctx.get("hours_since_manual_edit") or yield_hours) < yield_hours:
        return _check(9, "MANUAL_EDIT", "FAIL", "Vừa có chỉnh tay, đang trong thời gian nhường.")
    if ctx.get("open_cr"):
        return _check(9, "OPEN_CR", "FAIL", "Đang có đề xuất khác mở trên đối tượng này.")
    return _check(9, "CONFLICT", "PASS", "Không ghim, không đụng chỉnh tay, không có đề xuất khác.")


def _step_quota() -> dict[str, Any]:
    return _check(10, "WRITE_QUOTA", "WARN", "Quota ghi Meta chưa triển khai (GĐ3).")


def _step_learning(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    code = str(action.get("code") or "")
    playbook = str(action.get("playbook_code") or "")
    learning = ctx.get("learning")
    if code not in {"budget_increase", "budget_decrease", "budget_reallocate"}:
        return _check(11, "LEARNING", "PASS", "Hành động này không bị chặn bởi giai đoạn học.")
    if playbook in _PROTECTIVE:
        return _check(11, "LEARNING", "PASS", "Playbook bảo vệ vẫn được xét khi đối tượng đang học.")
    if learning is None:
        return _check(11, "LEARNING", "FAIL", "Không rõ giai đoạn học. Coi như đang học và không đề xuất tối ưu.")
    if learning:
        return _check(11, "LEARNING", "FAIL", "Đối tượng đang học. Không đề xuất đổi ngân sách.")
    return _check(11, "LEARNING", "PASS", "Đối tượng không trong giai đoạn học.")


def _step_guards(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    notes = ["Sức khoẻ tài khoản chưa kiểm (GĐ3)."]
    code = str(action.get("code") or "")
    if code == "budget_increase" and policy_param("independent_model.method").value is None:
        notes.append("Mô hình độc lập chưa cấu hình. C6 sẽ siết tự áp dụng tăng chi.")
    if code in NEVER_AUTO or code in {"ad_copy_apply", "activate"}:
        notes.append("Pre-flight nội dung chưa chạy (C8).")
    if ctx.get("confidence", "thấp") == "thấp" or policy_param("confidence.sample_thresholds").value is None:
        notes.append("Ngưỡng cỡ mẫu đang null nên độ tin cậy thấp. Không dùng để tự áp dụng ở mức đang chạy.")
    return _check(12, "GUARD", "WARN", " ".join(notes))


def _step_risk(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    code = str(action.get("code") or "")
    risk, auto = _score(action, ctx)
    if code in PAUSE_NEEDS_APPROVAL:
        auto = False
        note = "Câu 22 chưa chốt: tạm dừng luôn cần người duyệt."
    elif code in NEVER_AUTO:
        auto = False
        note = "Hành động nằm trong danh sách không bao giờ tự áp dụng."
    elif auto:
        note = "Nếu mức tự chủ là L2 thì thay đổi này nằm trong trần 10%."
    else:
        note = "Thay đổi vượt trần tự áp dụng hoặc thuộc mức phải có người duyệt."
    if policy_param("autonomy.max_level").value == "L1":
        note = f"Mức tự chủ hiệu lực là L1, không tự áp dụng. {note}"
    return _check(
        13,
        "RISK",
        "PASS",
        note,
        risk_level=risk,
        shadow_if_l2="ALLOW_AUTO" if auto else "REQUIRE_APPROVAL",
    )


def _score(action: dict[str, Any], ctx: dict[str, Any]) -> tuple[str | None, bool]:
    code = str(action.get("code") or "")
    if code in {"budget_increase", "budget_decrease"}:
        return _budget_score(code, action.get("pct", 0), ctx.get("prior_pct_24h", 0), ctx)
    if code == "budget_reallocate":
        children = list(action.get("changes") or [])
        worst = max((int(item.get("pct") or 0) for item in children), default=0)
        risk = "R3" if worst > int(policy_param("allocation.max_step_pct").value or 0) else "R2"
        auto = risk == "R2" and code in AUTO_AT_L2
        return risk, auto
    if code not in _RISK:
        return None, False
    risk = _RISK[code]
    auto = code in AUTO_AT_L2 and risk in {"R1", "R2"} and code not in NEVER_AUTO and code not in PAUSE_NEEDS_APPROVAL
    return risk, auto


def _budget_score(code: str, pct: Any, prior: Any, ctx: dict[str, Any]) -> tuple[str, bool]:
    current = _bp(pct)
    cumulative = current + _bp(prior)
    if code == "budget_increase":
        r2 = _bp(policy_param("risk.budget.r2_max_increase_pct").value)
        tenant_cap = _bp(ctx.get("tenant_auto_increase_pct", PLATFORM_AUTO_CAP_PCT))
    else:
        r2 = _bp(policy_param("risk.budget.r2_max_decrease_pct").value)
        tenant_cap = _bp(ctx.get("tenant_auto_decrease_pct", PLATFORM_AUTO_CAP_PCT))
    platform = _bp(PLATFORM_AUTO_CAP_PCT)
    auto_cap = min(platform, tenant_cap)
    risk = "R3" if current > r2 else "R2"
    auto = risk == "R2" and cumulative <= auto_cap and current <= auto_cap
    return risk, auto


def _bp(value: Any) -> int:
    return int((Decimal(str(value)) * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _inside_window(local_time: str, window: str) -> bool:
    if "-" not in window or ":" not in local_time:
        return False
    start_text, end_text = window.split("-", 1)
    start = _minutes(start_text)
    end = _minutes(end_text)
    current = _minutes(local_time)
    if start is None or end is None or current is None:
        return False
    if start <= end:
        return start <= current < end
    return current >= start or current < end


def _minutes(value: str) -> int | None:
    parts = value.strip().split(":")
    if len(parts) < 2:
        return None
    try:
        return int(parts[0]) * 60 + int(parts[1])
    except ValueError:
        return None
