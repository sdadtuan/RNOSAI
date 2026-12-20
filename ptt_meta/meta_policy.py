"""Policy evaluation for GĐ2. The result is a score, not an execution.

The live autonomy level is L1, so a change that would auto-apply at L2 is
stored as REQUIRE_APPROVAL. `shadow_if_l2` is only a preview for later shadow
runs. Kill switch, the write breaker, and the write quota are GĐ3 steps behind
their own flags; while a flag is off its step warns exactly as in GĐ2.
evaluate_policy (GĐ3 D5) is simulate_policy while PTT_META_AGENT_POLICY_LIVE_ENABLED is off.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import (
    PLATFORM_AUTO_CAP_PCT,
    basis_points,
    exceeds_platform_auto_cap,
    policy_live_enabled,
    policy_param,
)
from ptt_meta.rec_allocation import score_budget_changes
from ptt_meta.spend_guard import assess_spend_increase

FLAG = "PTT_META_AGENT_POLICY_SIM_ENABLED"
VALID_STAGES = frozenset({"simulate", "create", "approve", "pre_execute"})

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
# Question 22 and 10.2 are open. Every pause code needs a person, including the L2 preview.
PAUSE_CODES = frozenset({"pause_ad", "pause_adset", "pause_campaign_protective"})
AUTO_AT_L2 = frozenset(
    {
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
    "pause_ad": "R2",
    "pause_adset": "R2",
    "pause_campaign_protective": "R2",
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
_LEARNING_EXCEPTIONS = frozenset({"PB-01", "PB-07", "AUD-27"})
_EDIT_KIND = {
    "budget_increase": "budget",
    "budget_decrease": "budget",
    "budget_reallocate": "budget",
    "pause_ad": "status",
    "pause_adset": "status",
    "pause_campaign_protective": "status",
    "targeting_change": "targeting",
}


class PolicyStore:
    def __init__(self) -> None:
        self.evaluations: list[dict[str, Any]] = []
        self.write_requests: list[dict[str, Any]] = []

    def add(self, row: dict[str, Any]) -> None:
        self.evaluations.append(row)


def simulate_policy(action: dict[str, Any], context: dict[str, Any] | None = None) -> dict[str, Any]:
    """Score one action. Does not write to Meta and does not open a change request."""
    ctx = dict(context or {})
    raw_stage = ctx.get("stage")
    stage = str(raw_stage) if raw_stage in VALID_STAGES else "simulate"
    code = str(action.get("code") or "")
    checks = [
        _step_kill_switch(action, ctx, stage=stage),
        _step_breaker(action, ctx, stage=stage),
        _step_permission(ctx),
        _step_freshness(ctx),
        _step_matrix(action),
        _step_money(action, ctx),
        _step_velocity(action, ctx),
        _step_blackout(action, ctx),
        _step_conflict(ctx),
        _step_quota(action, ctx, stage=stage),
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
    on_hold = any(bool(item.get("on_hold")) for item in checks)
    if on_hold:
        decision_code = f"{decision_code};ON_HOLD"
    return {
        "decision": decision,
        "decision_code": decision_code,
        "risk_level": risk,
        "shadow_if_l2": shadow,
        "on_hold": on_hold,
        "stage": stage,
        "recommendation_id": None,
        "checks": checks,
        "explanation": explanation,
        "applied_level": policy_param("autonomy.max_level").value,
        "action": code,
    }


def evaluate_policy(
    action: dict[str, Any],
    context: dict[str, Any] | None = None,
    *,
    stage: str = "create",
    params: Any = None,
    environ: Mapping[str, str] | None = None,
    now: Any = None,
) -> dict[str, Any]:
    """GĐ3 D5 entry point. PTT_META_AGENT_POLICY_LIVE_ENABLED off: exactly simulate_policy(action, context).
    On: the live pipeline of meta_policy_live (blocking rules, parameters per level, next CR state)."""
    env = environ if environ is not None else (context or {}).get("environ")
    if not policy_live_enabled(env):
        return simulate_policy(action, context)
    from ptt_meta.meta_policy_live import evaluate_live

    return evaluate_live(action, context, stage=stage, params=params, environ=env, now=now)


def record_live_evaluation(cur: Any, **kwargs: Any) -> str | None:
    """Write a live evaluation to meta_policy_evaluations (flag on, stage create/approve/pre_execute only)."""
    from ptt_meta.meta_policy_live import record_live_evaluation as record

    return record(cur, **kwargs)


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


def _step_kill_switch(
    action: dict[str, Any] | None = None,
    ctx: dict[str, Any] | None = None,
    *,
    stage: str = "simulate",
) -> dict[str, Any]:
    from ptt_meta.kill_switches import (
        E_KILL_SWITCH,
        evaluate_kill_switches,
        k0_env_engaged,
        kill_switch_enabled,
    )

    act = action or {}
    context = ctx or {}
    environ = context.get("environ")
    if not k0_env_engaged(environ) and not kill_switch_enabled(environ):
        return _check(1, "KILL_SWITCH", "WARN", "Kill switch chưa triển khai (GĐ3).")

    source = str(context.get("source") or "agent")
    ks_ctx = {
        "tenant_id": context.get("tenant_id"),
        "client_id": context.get("client_id"),
        "ad_account_id": context.get("ad_account_id"),
        "playbook_code": context.get("playbook_code") or act.get("playbook_code"),
        "object_id": context.get("object_id") or act.get("object_id"),
        "object_ids": context.get("object_ids") or (),
        "source": source,
        "campaign_id": context.get("campaign_id") or act.get("campaign_id"),
    }
    decision = evaluate_kill_switches(
        ks_ctx,
        store=context.get("kill_switch_store"),
        environ=environ,
    )
    if not decision.blocked:
        return _check(1, "KILL_SWITCH", "PASS", "Không có kill switch K0–K5 nào đang chặn.")
    if (
        stage == "create"
        and source == "human"
        and decision.reason_code == E_KILL_SWITCH
        and decision.level in {"K0", "K1", "K2", "K3", "K4"}
    ):
        return _check(
            1,
            "KILL_SWITCH",
            "WARN",
            f"Kill switch {decision.level} đang bật ({decision.reason_code}); CR của người được tạo nhưng chuyển sang ON_HOLD, chưa thực thi.",
            level=decision.level,
            reason_code=decision.reason_code,
            on_hold=True,
        )
    label = decision.level or "UNKNOWN"
    return _check(
        1,
        "KILL_SWITCH",
        "FAIL",
        f"Kill switch {label} đang bật ({decision.reason_code}). Không thực thi ghi Meta.",
        level=decision.level,
        reason_code=decision.reason_code,
    )


def _step_breaker(
    action: dict[str, Any] | None = None,
    ctx: dict[str, Any] | None = None,
    *,
    stage: str = "simulate",
) -> dict[str, Any]:
    from ptt_meta.circuit_breakers import E_BREAKER_OPEN, breakers_enabled, evaluate_breakers

    act = action or {}
    context = ctx or {}
    environ = context.get("environ")
    if not breakers_enabled(environ):
        return _check(2, "WRITE_BREAKER", "WARN", "Circuit breaker ghi chưa triển khai (GĐ3).")

    source = str(context.get("source") or "agent")
    decision = evaluate_breakers(
        {
            "tenant_id": context.get("tenant_id"),
            "ad_account_id": context.get("ad_account_id"),
            "object_id": context.get("object_id") or act.get("object_id"),
            "object_ids": context.get("object_ids") or (),
            "campaign_id": context.get("campaign_id") or act.get("campaign_id"),
            "action": act.get("code"),
            "source": source,
            "is_protective": bool(context.get("is_protective") or act.get("is_protective")),
        },
        store=context.get("breaker_store"),
        environ=environ,
    )
    codes = list(decision.breaker_codes)
    if decision.blocked:
        if stage == "create" and source == "human" and decision.reason_code == E_BREAKER_OPEN:
            return _check(
                2,
                "WRITE_BREAKER",
                "WARN",
                f"Circuit breaker {', '.join(codes)} đang mở ({decision.reason_code}); CR của người được tạo nhưng chuyển sang ON_HOLD, chưa thực thi.",
                breaker_codes=codes,
                reason_code=decision.reason_code,
                effect=decision.effect,
                on_hold=True,
            )
        label = ", ".join(codes) or "UNKNOWN"
        extra: dict[str, Any] = {"breaker_codes": codes, "reason_code": decision.reason_code, "effect": decision.effect}
        if decision.reason_code == E_BREAKER_OPEN:
            extra["on_hold"] = True
        return _check(
            2,
            "WRITE_BREAKER",
            "FAIL",
            f"Circuit breaker {label} đang chặn ghi ({decision.reason_code}). CR chuyển ON_HOLD, không thực thi ghi Meta.",
            **extra,
        )
    if decision.require_approval:
        approval = list(decision.approval_codes)
        return _check(
            2,
            "WRITE_BREAKER",
            "WARN",
            f"Circuit breaker {', '.join(approval)} đang mở: thay đổi này cần người duyệt kèm lý do, không tự áp dụng.",
            breaker_codes=approval,
            reason_code=decision.reason_code,
            effect=decision.effect,
            require_approval=True,
        )
    return _check(2, "WRITE_BREAKER", "PASS", "Không có circuit breaker nào đang chặn ghi.")


def _step_permission(ctx: dict[str, Any]) -> dict[str, Any]:
    caps = ctx.get("caps") or []
    if "meta_agent_rec:decide" not in caps:
        return _check(3, "CAP", "FAIL", "Thiếu quyền meta_agent_rec:decide.")
    if not ctx.get("in_client_scope"):
        return _check(3, "CLIENT_SCOPE", "FAIL", "Khách không nằm trong phạm vi được giao.")
    return _check(3, "CAP", "PASS", "Đủ quyền và đúng phạm vi khách.")


def _step_freshness(ctx: dict[str, Any]) -> dict[str, Any]:
    limit = _freshness_limit(ctx)
    if limit is None:
        return _check(4, "E_STALE_DATA", "WARN", "Ngưỡng độ tươi chưa cấu hình.")
    if "data_age_minutes" not in ctx or ctx.get("data_age_minutes") is None:
        return _check(4, "E_STALE_DATA", "FAIL", "Không có tuổi dữ liệu nên không chứng minh được dữ liệu còn tươi. E_STALE_DATA.")
    age = int(ctx["data_age_minutes"])
    if age > int(limit):
        return _check(4, "E_STALE_DATA", "FAIL", f"Dữ liệu cũ hơn {limit} phút. E_STALE_DATA.")
    return _check(4, "E_STALE_DATA", "PASS", "Dữ liệu còn trong hạn độ tươi.")


def _freshness_limit(ctx: dict[str, Any]) -> Any:
    if "freshness_limit" in ctx:
        return ctx["freshness_limit"]
    limits = policy_param("data_freshness.max_age_minutes_by_action").value
    if not isinstance(limits, dict):
        return None
    kind = _FRESHNESS.get(str(ctx.get("freshness_kind") or "budget"), "budget")
    return limits.get(kind)


def _step_matrix(action: dict[str, Any]) -> dict[str, Any]:
    code = str(action.get("code") or "")
    if code not in _RISK and code not in {"budget_increase", "budget_decrease", "budget_reallocate"}:
        return _check(5, "MATRIX", "FAIL", "Hành động không có trong ma trận nên bị từ chối.")
    if code == "create_draft" and str(action.get("status") or "PAUSED") != "PAUSED":
        return _check(5, "CREATE_PAUSED", "FAIL", "Đối tượng mới tạo phải ở trạng thái PAUSED.")
    if code == "create_draft" and action.get("draft") is not None:
        from ptt_meta.draft_gateway import find_non_paused

        if find_non_paused(action["draft"]):
            return _check(5, "CREATE_PAUSED", "FAIL", "Đối tượng mới tạo phải ở trạng thái PAUSED (cả trạng thái lồng trong campaign/ad set/ad).")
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
    parts = _cap_parts(action, ctx)
    if not caps:
        return _check(6, "HARD_CAP", "WARN", "Chưa kiểm trần, thiếu cấu hình.", evidence=parts)
    currency = str(action.get("currency") or "")
    for name, raw in caps.items():
        if not isinstance(raw, dict) or raw.get("value") is None:
            continue
        if raw.get("currency") != currency:
            return _check(6, "CURRENCY", "FAIL", "Trần khai báo khác tiền tệ ad account. Không quy đổi.", evidence=parts)
        if _cap_part_missing(name, parts):
            return _check(6, "HARD_CAP", "FAIL", f"Thiếu thành phần để kiểm trần {name}.", evidence=parts)
        compared = parts["month_spend"] if name.startswith("monthly") else parts["configured_sum"]
        if int(raw["value"]) < int(compared):
            if action.get("raises_cap") or code == "raise_cap":
                return _check(
                    6,
                    "HARD_CAP",
                    "WARN",
                    f"Vượt trần {name} nhưng CR đồng thời nâng trần, mức R4.",
                    evidence=parts,
                )
            return _check(
                6,
                "HARD_CAP",
                "FAIL",
                f"Vi phạm trần cứng {name}. Không chuyển thành chờ duyệt.",
                evidence=parts,
            )
    return _check(6, "HARD_CAP", "PASS", "Đã kiểm trần cứng, không vượt.", evidence=parts)


def _cap_parts(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    running = ctx.get("running_budget")
    pending = ctx.get("pending_budget")
    delta = action.get("budget_delta")
    month_spend = ctx.get("month_spend")
    complete = None if running is None or pending is None or delta is None else int(running) + int(pending) + int(delta)
    return {
        "running_budget": running,
        "pending_budget": pending,
        "action_delta": delta,
        "configured_sum": complete,
        "month_spend": month_spend,
    }


def _cap_part_missing(name: str, parts: dict[str, Any]) -> bool:
    if name.startswith("monthly"):
        return parts["month_spend"] is None
    return parts["configured_sum"] is None


def _step_velocity(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    playbook = str(action.get("playbook_code") or "")
    rollback = bool(action.get("rollback"))
    notes: list[str] = []
    if not rollback and playbook not in _PROTECTIVE:
        hours_rule = policy_param("velocity.min_hours_between_edits").value
        kind = _EDIT_KIND.get(str(action.get("code") or ""), "budget")
        minimum = int(hours_rule[kind]) if isinstance(hours_rule, dict) and hours_rule.get(kind) is not None else 0
        elapsed = 0 if ctx.get("hours_since_edit") is None else int(ctx["hours_since_edit"])
        if elapsed < minimum:
            return _check(7, "MIN_HOURS", "FAIL", f"Chưa đủ {minimum} giờ kể từ lần sửa {kind} trước.")
    gap = policy_param("velocity.meta_min_seconds_between_edits").value
    seconds = ctx.get("seconds_since_edit")
    if seconds is None:
        notes.append("Chưa có mốc lần sửa, chưa kiểm khoảng 30 giây.")
    elif int(seconds) < int(gap):
        return _check(7, "EDIT_GAP_30S", "FAIL", f"Chưa đủ {gap} giây kể từ lần sửa cùng đối tượng. Rollback không được miễn.")
    limit = int(policy_param("velocity.max_agent_crs_per_day_per_ad_account").value or 0)
    count = 0 if ctx.get("cr_count_today") is None else int(ctx["cr_count_today"])
    if count >= limit:
        return _check(7, "CR_PER_DAY", "FAIL", f"Đã đủ {limit} đề xuất trong ngày cho ad account này.")
    shift_cap = basis_points(policy_param("velocity.max_budget_shift_pct_per_day").value)
    already = basis_points(0 if ctx.get("shift_pct_today") is None else ctx["shift_pct_today"])
    projected = already + _action_shift_bp(action)
    if projected > shift_cap:
        return _check(7, "SHIFT_PCT", "FAIL", "Tổng ngân sách dịch chuyển trong ngày, gồm hành động này, vượt 30%.")
    if policy_param("risk.budget.max_abs_change_per_day").value is None:
        notes.append("Chưa kiểm số tiền tuyệt đối trong ngày vì tham số đang null.")
    if notes:
        return _check(7, "VELOCITY", "WARN", " ".join(notes))
    return _check(7, "VELOCITY", "PASS", "Tốc độ thay đổi nằm trong giới hạn.")


def _action_shift_bp(action: dict[str, Any]) -> int:
    """Share of the group budget this action moves. An object's own percent is separate."""
    if action.get("shift_pct") is None:
        return 0
    return basis_points(action["shift_pct"])


def _step_blackout(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    playbook = str(action.get("playbook_code") or "")
    if action.get("rollback"):
        return _check(8, "BLACKOUT", "PASS", "Rollback được miễn giờ cấm.", on_hold=False)
    if playbook in _PROTECTIVE:
        return _check(8, "BLACKOUT", "PASS", "Hành động bảo vệ được phép trong giờ cấm.", on_hold=False)
    window = str(policy_param("blackout.windows_ad_account_tz").value or "")
    if _inside_window(str(ctx.get("local_time") or ""), window):
        return _check(
            8,
            "BLACKOUT",
            "WARN",
            f"Đang trong giờ cấm {window} theo múi giờ ad account.",
            on_hold=True,
        )
    return _check(8, "BLACKOUT", "PASS", "Ngoài giờ cấm.", on_hold=False)


def _step_conflict(ctx: dict[str, Any]) -> dict[str, Any]:
    if ctx.get("pinned"):
        return _check(9, "PIN", "FAIL", "Đối tượng đang được ghim, không đề xuất.")
    yield_hours = int(policy_param("velocity.manual_edit_yield_hours").value or 0)
    manual = ctx.get("hours_since_manual_edit")
    elapsed = yield_hours if manual is None else int(manual)
    if elapsed < yield_hours:
        return _check(9, "MANUAL_EDIT", "FAIL", "Vừa có chỉnh tay, đang trong thời gian nhường.")
    if ctx.get("open_cr"):
        return _check(9, "OPEN_CR", "FAIL", "Đang có đề xuất khác mở trên đối tượng này.")
    return _check(9, "CONFLICT", "PASS", "Không ghim, không đụng chỉnh tay, không có đề xuất khác.")


def _step_quota(
    action: dict[str, Any] | None = None,
    ctx: dict[str, Any] | None = None,
    *,
    stage: str = "simulate",
) -> dict[str, Any]:
    from ptt_meta.write_gateway import write_gateway_enabled

    del stage
    act = action or {}
    context = ctx or {}
    environ = context.get("environ")
    if not write_gateway_enabled(environ):
        return _check(10, "WRITE_QUOTA", "WARN", "Quota ghi Meta chưa triển khai (GĐ3).")

    gate = context.get("write_gate")
    tenant_id = context.get("tenant_id")
    ad_account_id = context.get("ad_account_id")
    if gate is None or not tenant_id or not ad_account_id:
        return _check(
            10,
            "WRITE_QUOTA",
            "WARN",
            "Không đọc được bộ đếm quota ghi; CR chờ xếp hàng, chưa gửi.",
            on_hold=True,
        )
    error, retry_at, used, limit = gate.precheck_slot(
        str(tenant_id),
        str(ad_account_id),
        context.get("object_id") or act.get("object_id"),
        access_tier=context.get("access_tier"),
    )
    if error is not None:
        return _check(
            10,
            "WRITE_QUOTA",
            "WARN",
            f"Chưa gửi được lệnh ghi ({error}); CR xếp hàng theo ưu tiên và thử lại sau.",
            reason_code=error,
            retry_at=retry_at.isoformat() if retry_at else None,
            quota_used=used,
            quota_limit=limit,
            on_hold=True,
        )
    return _check(
        10,
        "WRITE_QUOTA",
        "PASS",
        f"Còn đủ điểm quota ghi ({used}/{limit} trong cửa sổ 300 giây).",
        quota_used=used,
        quota_limit=limit,
    )


def _step_learning(action: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    code = str(action.get("code") or "")
    playbook = str(action.get("playbook_code") or "")
    if code not in {"budget_increase", "budget_decrease", "budget_reallocate", "ad_copy_apply", "targeting_change"}:
        return _check(11, "LEARNING", "PASS", "Hành động này không bị chặn bởi giai đoạn học.")
    if action.get("hard_cap_breach") or playbook in _LEARNING_EXCEPTIONS:
        return _check(11, "LEARNING", "PASS", "Ngoại lệ bảo vệ hoặc vượt trần cứng vẫn được xét khi đang học.")
    learning = ctx.get("learning_status", ctx.get("learning"))
    if learning is None or learning is True or learning == "UNKNOWN" or learning == "LEARNING":
        return _check(11, "LEARNING", "FAIL", "Đối tượng đang học hoặc chưa rõ giai đoạn. Không đề xuất tối ưu.")
    cooldown = policy_param("learning.cooldown_days_after_significant_edit").value
    days = ctx.get("days_since_significant_edit")
    if days is not None and cooldown is not None and int(days) < int(cooldown):
        return _check(11, "LEARNING", "FAIL", f"Còn cooldown {cooldown} ngày sau thay đổi lớn.")
    return _check(11, "LEARNING", "PASS", "Đối tượng không trong giai đoạn học và đã hết cooldown.")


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
    if code in PAUSE_CODES:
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
    if action.get("raises_cap") or code == "raise_cap":
        return "R4", False
    if code in {"budget_increase", "budget_decrease", "budget_reallocate"}:
        return _budget_score(action, ctx)
    if code not in _RISK:
        return None, False
    risk = _RISK[code]
    auto = code in AUTO_AT_L2 and risk in {"R1", "R2"} and code not in NEVER_AUTO and code not in PAUSE_CODES
    return risk, auto


def _budget_score(action: dict[str, Any], ctx: dict[str, Any]) -> tuple[str, bool]:
    code = str(action.get("code") or "")
    prior = ctx.get("prior_pct_24h")
    if code == "budget_reallocate":
        history = prior if isinstance(prior, dict) else {}
        children = list(action.get("changes") or [])
    else:
        object_id = str(action.get("object_id") or "")
        history = {object_id: 0 if prior is None or isinstance(prior, dict) else prior}
        if isinstance(prior, dict):
            history = prior
        children = [{"id": object_id, "pct": action.get("pct"), "direction": "decrease" if code == "budget_decrease" else "increase"}]
    risk, auto = score_budget_changes(
        children,
        prior_by_id=history,
        tenant_auto_increase_pct=ctx.get("tenant_auto_increase_pct", PLATFORM_AUTO_CAP_PCT),
        tenant_auto_decrease_pct=ctx.get("tenant_auto_decrease_pct", PLATFORM_AUTO_CAP_PCT),
    )
    if code == "budget_increase" and _increase_needs_person(action, ctx):
        auto = False
    return risk, auto


def _increase_needs_person(action: dict[str, Any], ctx: dict[str, Any]) -> bool:
    guard = assess_spend_increase(
        proposed_pct=action.get("pct"),
        increases=list(ctx.get("increase_history") or []),
        now=ctx.get("now"),
        object_id=str(action.get("object_id") or ""),
        meta_suggested_pct=action.get("meta_suggested_pct"),
    )
    return bool(guard["needs_approval"])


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
