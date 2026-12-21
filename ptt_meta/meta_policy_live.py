"""GĐ3 D5: live Policy Engine behind PTT_META_AGENT_POLICY_LIVE_ENABLED (default OFF).

Entry point is meta_policy.evaluate_policy. With the flag off it returns simulate_policy unchanged; this
module only runs with the flag on. The 13 steps of spec 4.9.3 keep their order and rule ids. Steps whose
GĐ2 behaviour is already the spec (kill switch, breaker, permission, matrix, conflict, quota) are reused
as they are; the others have a live variant here so simulate_policy and its snapshot never change.

Parameters come from resolve_policy_params (platform -> tenant -> client -> account -> playbook). Numbers
are compared as Decimal / basis points. Nothing here writes to Meta, calls a model or opens a network
connection. The only write is record_live_evaluation (meta_policy_evaluations), and only with the flag on.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, Mapping, Sequence

from ptt_meta import meta_policy as mp
from ptt_meta.agent_flags import flag_enabled
from ptt_meta.autonomy_grant import GRANT_CTX_KEY, granted_level
from ptt_meta.autonomy_grant import lower as lower_level
from ptt_meta.policy_params import (
    STRICT_LEGACY_RLS_SQL,
    ParamSource,
    ResolvedPolicy,
    basis_points,
    default_resolved_policy,
    policy_live_enabled,
    resolve_policy_params,
)
from ptt_meta.preflight import preflight_gate

# While the D10 flag is off the effective level stays L1, whatever a policy row says; with it on, a level above L1
# also needs the server grant of autonomy_promotion (gate passed, two people).
L2_FLAG = "PTT_META_AGENT_L2_AUTO_ENABLED"
RECORD_STAGES = frozenset({"create", "approve", "pre_execute"})
AUTOMATED_SOURCES = frozenset({"agent", "playbook"})
BUDGET_CODES = frozenset({"budget_increase", "budget_decrease", "budget_reallocate"})
# FR-7.26: optimisation CRs the agent may not create while an object is learning.
OPTIMIZATION_CODES = BUDGET_CODES | {"ad_copy_apply", "targeting_change"}
# Phụ lục A values that are not keys of the parameter catalogue yet.
LEARNING_NO_TOUCH_STATUSES = frozenset({"LEARNING"})
LEARNING_EXCEPTIONS = frozenset({"PB-01", "PB-07", "AUD-27"})
BLACKOUT_ALLOW_PROTECTIVE = frozenset({"PB-01", "PB-07"})
# Proposal: actions that carry new or edited ad content and must pass pre-flight (FR-10, AC-19).
PREFLIGHT_CODES = frozenset({"ad_copy_apply", "content_publish_unreviewed", "sac_targeting_or_creative_change", "activate",
                             "create_draft"})
# Spec 4.9.5 / 4.8.4: these stop a write without rejecting the CR once it is past creation.
HOLD_RULES_APPROVE = frozenset({"KILL_SWITCH", "WRITE_BREAKER", "WRITE_QUOTA", "BLACKOUT"})
HOLD_RULES_PRE_EXECUTE = HOLD_RULES_APPROVE | {"EDIT_GAP_30S"}
# Proposal (FR-8.3): R2 media buyer; R3 media buyer + Approver; R4 Approver + Admin, two different people.
APPROVALS_BY_RISK = {"R0": 0, "R1": 1, "R2": 1, "R3": 2, "R4": 2}
_RISK_RANK = {"R0": 0, "R1": 1, "R2": 2, "R3": 3, "R4": 4}
_LEVEL_RANK = {"L0": 0, "L1": 1, "L2": 2, "L3": 3}
_FRESHNESS_KIND = {
    "protect": "protect",
    "budget": "budget",
    "structure": "structure_creative",
    "creative": "structure_creative",
    "structure_creative": "structure_creative",
}

# Parameter keys the live pipeline reads; their sources go into the evaluation for audit.
LIVE_PARAM_KEYS = (
    "autonomy.max_level",
    "risk.budget.auto_max_increase_pct",
    "risk.budget.auto_max_decrease_pct",
    "risk.budget.r2_max_increase_pct",
    "risk.budget.r2_max_decrease_pct",
    "risk.budget.max_abs_change_per_day",
    "risk.max_objects_per_request",
    "velocity.min_hours_between_edits",
    "velocity.meta_min_seconds_between_edits",
    "velocity.max_agent_crs_per_day_per_ad_account",
    "velocity.max_budget_shift_pct_per_day",
    "blackout.windows_ad_account_tz",
    "data_freshness.max_age_minutes_by_action",
    "learning.budget_change_significant_pct",
    "learning.cooldown_days_after_significant_edit",
    "change_batching.max_batches_per_week",
    "change_batching.window_days",
    "scaling.max_step_pct",
    "scaling.min_days_between_steps",
    "ad_rejection.max_resubmits_per_ad",
    "ad_rejection.min_hours_between_resubmits",
    "new_campaign.daily_budget_r4_threshold",
    "warmup.account_age_days",
    "warmup.daily_cap_schedule",
    "warmup.increase_requires_approval",
)


def _check(step: int, rule_id: str, result: str, explanation: str, **extra: Any) -> dict[str, Any]:
    row = {"step": step, "rule_id": rule_id, "result": result, "explanation": explanation}
    row.update(extra)
    return row


def _dec(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() else None


def _text(value: Decimal) -> str:
    return format(value.normalize(), "f")


def _combine(step: int, ok_rule: str, ok_text: str, subs: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Fold sub-checks into one step result: first FAIL wins, else WARN (approval / hold / note), else PASS."""
    summary = [{"rule_id": s["rule_id"], "result": s["result"]} for s in subs]
    for sub in subs:
        if sub["result"] == "FAIL":
            row = dict(sub)
            if len(subs) > 1:
                row["sub_checks"] = summary
            return row
    warns = [s for s in subs if s["result"] == "WARN"]
    if not warns:
        return _check(step, ok_rule, "PASS", ok_text)
    row = _check(
        step,
        warns[0]["rule_id"] if len(warns) == 1 else ok_rule,
        "WARN",
        " ".join(s["explanation"] for s in warns),
    )
    for sub in warns:
        for key, value in sub.items():
            if key not in {"step", "rule_id", "result", "explanation"} and key not in row:
                row[key] = value
    if any(s.get("require_approval") for s in warns):
        row["require_approval"] = True
    if any(s.get("on_hold") for s in warns):
        row["on_hold"] = True
    codes = [s["reason_code"] for s in warns if s.get("reason_code")]
    if codes:
        row["reason_code"] = codes[0]
        row["reason_codes"] = list(dict.fromkeys(codes))
    if len(subs) > 1:
        row["sub_checks"] = summary
    return row


def _as_resolved(params: Any, ctx: Mapping[str, Any], action: Mapping[str, Any], environ: Mapping[str, str] | None) -> ResolvedPolicy:
    if isinstance(params, ResolvedPolicy):
        return params
    if isinstance(params, Mapping):
        base = default_resolved_policy()
        values = dict(base.values)
        sources = dict(base.sources)
        for key, value in params.items():
            values[str(key)] = value
            sources[str(key)] = ParamSource("context")
        return ResolvedPolicy(values=values, sources=sources)
    store = ctx.get("policy_store")
    tenant = ctx.get("tenant_id")
    if store is None or not tenant:
        return default_resolved_policy()
    return resolve_policy_params(
        tenant_id=str(tenant),
        client_id=ctx.get("client_id"),
        ad_account_id=ctx.get("ad_account_id"),
        playbook_code=ctx.get("playbook_code") or action.get("playbook_code"),
        store=store,
        environ=environ,
    )


def _hold_instead(check: dict[str, Any], stage: str) -> dict[str, Any]:
    rules = HOLD_RULES_PRE_EXECUTE if stage == "pre_execute" else HOLD_RULES_APPROVE if stage == "approve" else frozenset()
    if check["result"] != "FAIL" or check["rule_id"] not in rules:
        return check
    row = dict(check)
    row["result"] = "WARN"
    row["on_hold"] = True
    row["converted_from"] = "FAIL"
    row["explanation"] = f"{check['explanation']} Ở bước {stage}: CR chuyển ON_HOLD thay vì bị từ chối."
    return row


# --- step 4: freshness (FR-9.28, AC-22) -------------------------------------------------------------


def _freshness_kind(action: Mapping[str, Any], ctx: Mapping[str, Any], protective: bool) -> str:
    given = ctx.get("freshness_kind")
    if given:
        return _FRESHNESS_KIND.get(str(given), "budget")
    code = str(action.get("code") or "")
    if protective or code in mp.PAUSE_CODES:
        return "protect"
    if code in BUDGET_CODES:
        return "budget"
    return "structure_creative"


def _live_freshness(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool,
                    protective: bool) -> dict[str, Any]:
    kind = _freshness_kind(action, ctx, protective)
    if not automated:
        return _check(4, "E_STALE_DATA", "PASS",
                      "FR-9.28 chỉ áp cho CR của agent/playbook; CR này không bị chặn theo độ tươi (đề xuất).",
                      freshness_kind=kind, applies=False)
    limits = p.get("data_freshness.max_age_minutes_by_action")
    limit = _dec(limits.get(kind)) if isinstance(limits, Mapping) else None
    if limit is None:
        return _check(4, "E_STALE_DATA", "FAIL",
                      f"Ngưỡng độ tươi cho loại {kind} đang null hoặc không đọc được; không bỏ qua kiểm. E_STALE_DATA (đề xuất).",
                      reason_code="E_STALE_DATA", freshness_kind=kind, param_missing="data_freshness.max_age_minutes_by_action")
    age = _dec(ctx.get("data_age_minutes"))
    if age is None:
        return _check(4, "E_STALE_DATA", "FAIL",
                      "Không có tuổi dữ liệu nên không chứng minh được dữ liệu còn tươi. E_STALE_DATA.",
                      reason_code="E_STALE_DATA", freshness_kind=kind, limit_minutes=_text(limit), handoff_suggested=True)
    if age > limit:
        return _check(4, "E_STALE_DATA", "FAIL",
                      f"Dữ liệu cũ {_text(age)} phút, quá ngưỡng {_text(limit)} phút cho loại {kind}. E_STALE_DATA: chỉ cảnh báo, không tạo CR.",
                      reason_code="E_STALE_DATA", freshness_kind=kind, limit_minutes=_text(limit),
                      age_minutes=_text(age), handoff_suggested=bool(ctx.get("data_error")))
    return _check(4, "E_STALE_DATA", "PASS", f"Dữ liệu còn trong hạn {_text(limit)} phút ({kind}).",
                  freshness_kind=kind, limit_minutes=_text(limit), age_minutes=_text(age))


# --- step 7: velocity (4.9.5, FR-7.17) --------------------------------------------------------------


def _live_velocity(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool,
                   rollback: bool, protective: bool) -> dict[str, Any]:
    code = str(action.get("code") or "")
    subs: list[dict[str, Any]] = []
    if not rollback and not protective:
        rule = p.get("velocity.min_hours_between_edits")
        kind = mp._EDIT_KIND.get(code, "budget")
        minimum = _dec(rule.get(kind)) if isinstance(rule, Mapping) else None
        hours = _dec(ctx.get("hours_since_edit"))
        if minimum is None:
            subs.append(_check(7, "MIN_HOURS", "WARN", f"Chưa có số giờ tối thiểu cho loại sửa {kind}; chưa kiểm."))
        elif minimum > 0 and hours is None and not ctx.get("never_edited"):
            if automated:
                subs.append(_check(7, "MIN_HOURS", "WARN",
                                   "Chưa có mốc lần sửa trước nên không chứng minh được đã đủ giờ; không tự áp dụng (đề xuất).",
                                   require_approval=True))
            else:
                subs.append(_check(7, "MIN_HOURS", "WARN", "Chưa có mốc lần sửa trước; chưa kiểm số giờ tối thiểu."))
        elif hours is not None and hours < minimum:
            return _check(7, "MIN_HOURS", "FAIL",
                          f"Mới {_text(hours)} giờ kể từ lần sửa {kind} trước, cần ít nhất {_text(minimum)} giờ.",
                          reason_code="MIN_HOURS")
    gap = _dec(p.get("velocity.meta_min_seconds_between_edits"))
    seconds = _dec(ctx.get("seconds_since_edit"))
    if gap is None:
        subs.append(_check(7, "EDIT_GAP_30S", "WARN", "Khoảng giây tối thiểu giữa hai lần sửa đang null; chưa kiểm."))
    elif seconds is None:
        subs.append(_check(7, "EDIT_GAP_30S", "WARN", "Chưa có mốc lần sửa, chưa kiểm khoảng 30 giây (gateway ghi vẫn kiểm)."))
    elif seconds < gap:
        return _check(7, "EDIT_GAP_30S", "FAIL",
                      f"Chưa đủ {_text(gap)} giây kể từ lần sửa cùng đối tượng. Rollback không được miễn.",
                      reason_code="EDIT_GAP_30S")
    if automated and not rollback:
        limit = _dec(p.get("velocity.max_agent_crs_per_day_per_ad_account"))
        count = _dec(ctx.get("cr_count_today"))
        if limit is None:
            subs.append(_check(7, "CR_PER_DAY", "WARN", "Giới hạn CR/ngày đang null; chưa kiểm."))
        elif count is None:
            subs.append(_check(7, "CR_PER_DAY", "WARN",
                               "Chưa đếm được CR tự động hôm nay của ad account; không tự áp dụng (đề xuất).",
                               require_approval=True))
        elif count >= limit:
            return _check(7, "CR_PER_DAY", "FAIL",
                          f"Đã đủ {_text(limit)} CR tự động trong ngày cho ad account này.", reason_code="CR_PER_DAY")
    shift_bp = mp._action_shift_bp(dict(action))
    if shift_bp > 0 and not rollback:
        cap = _dec(p.get("velocity.max_budget_shift_pct_per_day"))
        already = _dec(ctx.get("shift_pct_today"))
        if cap is None:
            subs.append(_check(7, "SHIFT_PCT", "WARN", "Trần dịch chuyển ngân sách/ngày đang null; chưa kiểm."))
        elif already is None and automated:
            subs.append(_check(7, "SHIFT_PCT", "WARN",
                               "Chưa có tổng % dịch chuyển hôm nay; không tự áp dụng (đề xuất).", require_approval=True))
        elif basis_points(already or 0) + shift_bp > basis_points(cap):
            return _check(7, "SHIFT_PCT", "FAIL",
                          f"Tổng ngân sách dịch chuyển trong ngày, gồm hành động này, vượt {_text(cap)}%.",
                          reason_code="SHIFT_PCT")
    if p.get("risk.budget.max_abs_change_per_day") is None:
        subs.append(_check(7, "VELOCITY", "WARN", "Chưa kiểm số tiền tuyệt đối trong ngày vì tham số đang null."))
    return _combine(7, "VELOCITY", "Tốc độ thay đổi nằm trong giới hạn.", subs)


# --- step 8: blackout in the ad account timezone (4.9.5) --------------------------------------------


def _as_datetime(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    return None


def account_local_time(ctx: Mapping[str, Any], now: Any = None) -> tuple[str | None, str | None]:
    """HH:MM in the ad account timezone: context local_time, else now (UTC) + account_timezone (IANA)."""
    local = ctx.get("local_time")
    if isinstance(local, str) and ":" in local:
        return local.strip(), None
    moment = _as_datetime(now if now is not None else ctx.get("now"))
    tz_name = ctx.get("account_timezone")
    if moment is None or not tz_name:
        return None, None
    try:
        from zoneinfo import ZoneInfo

        zone = ZoneInfo(str(tz_name))
    except Exception:  # unknown or malformed IANA name: treated as missing
        return None, None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)  # proposal: a naive now is UTC
    return moment.astimezone(zone).strftime("%H:%M"), str(tz_name)


def _windows(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, (list, tuple)):
        return [str(w) for w in value if isinstance(w, str) and w.strip()]
    return []


def _live_blackout(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool,
                   rollback: bool, protective: bool, now: Any) -> dict[str, Any]:
    if rollback:
        return _check(8, "BLACKOUT", "PASS", "Rollback được miễn giờ cấm (blackout.allow_rollback).", on_hold=False)
    if protective:
        return _check(8, "BLACKOUT", "PASS", "Hành động bảo vệ PB-01/PB-07 được phép trong giờ cấm.", on_hold=False)
    windows = _windows(p.get("blackout.windows_ad_account_tz"))
    if not windows:
        return _check(8, "BLACKOUT", "WARN", "Giờ cấm đang null; chưa kiểm.", on_hold=False)
    local, tz_name = account_local_time(ctx, now)
    if local is None:
        if automated:
            return _check(8, "BLACKOUT", "WARN",
                          "Chưa xác định được giờ theo múi giờ ad account; không coi là ngoài giờ cấm, CR ON_HOLD (đề xuất).",
                          on_hold=True, reason_code="E_BLACKOUT_TIME_UNKNOWN")
        return _check(8, "BLACKOUT", "WARN", "Chưa kiểm giờ cấm vì thiếu giờ ad account.", on_hold=False)
    for window in windows:
        if mp._inside_window(local, window):
            return _check(8, "BLACKOUT", "WARN",
                          f"Đang {local} trong giờ cấm {window} theo múi giờ ad account; CR ON_HOLD tới hết giờ cấm.",
                          on_hold=True, reason_code="E_BLACKOUT", local_time=local, account_timezone=tz_name,
                          hold_until_local=window.split("-", 1)[1].strip())
    return _check(8, "BLACKOUT", "PASS", f"{local} ngoài giờ cấm.", on_hold=False, local_time=local,
                  account_timezone=tz_name)


# --- step 11: learning, cooldown, weekly batches, scale steps (FR-7.26..7.28) -------------------------


def _learning_status(ctx: Mapping[str, Any]) -> str:
    raw = ctx.get("learning_status", ctx.get("learning"))
    if raw is True:
        return "LEARNING"
    if raw is False:
        return "SUCCESS"
    if raw is None:
        return "UNKNOWN"
    return str(raw).strip().upper() or "UNKNOWN"


def _live_learning(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool,
                   rollback: bool, protective: bool, playbook: str) -> dict[str, Any]:
    code = str(action.get("code") or "")
    if code not in OPTIMIZATION_CODES:
        return _check(11, "LEARNING", "PASS", "Hành động này không bị chặn bởi giai đoạn học.")
    if rollback:
        return _check(11, "LEARNING", "PASS", "Rollback không bị chặn bởi giai đoạn học (đề xuất).")
    trigger = str(ctx.get("trigger_code") or "")
    if action.get("hard_cap_breach") or playbook in LEARNING_EXCEPTIONS or trigger in LEARNING_EXCEPTIONS:
        return _check(11, "LEARNING", "PASS", "Ngoại lệ PB-01/PB-07/AUD-27 hoặc vượt trần cứng vẫn được xét khi đang học.")
    status = _learning_status(ctx)
    learning = status in LEARNING_NO_TOUCH_STATUSES or status == "UNKNOWN"
    if not automated:
        if learning:
            return _check(11, "LEARNING", "WARN",
                          f"Đối tượng {status}: FR-7.26 chỉ chặn agent; CR của người vẫn được tạo, gắn nhãn 'sẽ làm học lại' (đề xuất).")
        return _check(11, "LEARNING", "PASS", "Đối tượng không trong giai đoạn học.")
    if learning:
        return _check(11, "LEARNING", "FAIL",
                      f"Đối tượng {status} (unknown_status_policy = treat_as_learning). Agent không tạo CR tối ưu.",
                      reason_code="E_LEARNING")
    subs: list[dict[str, Any]] = []
    cooldown = _dec(p.get("learning.cooldown_days_after_significant_edit"))
    days = _dec(ctx.get("days_since_significant_edit"))
    if cooldown is None:
        subs.append(_check(11, "LEARNING_COOLDOWN", "WARN", "Cooldown sau thay đổi lớn đang null; chưa kiểm."))
    elif days is None and not ctx.get("no_significant_edit"):
        subs.append(_check(11, "LEARNING_COOLDOWN", "WARN",
                           "Chưa có mốc thay đổi lớn gần nhất; không tự áp dụng (đề xuất).", require_approval=True))
    elif days is not None and days < cooldown:
        return _check(11, "LEARNING_COOLDOWN", "FAIL",
                      f"Mới {_text(days)} ngày sau thay đổi lớn, còn cooldown {_text(cooldown)} ngày.",
                      reason_code="E_LEARNING_COOLDOWN")
    significant = _dec(p.get("learning.budget_change_significant_pct"))
    pct = _dec(action.get("pct"))
    if code in BUDGET_CODES and significant is not None and pct is not None and basis_points(pct) >= basis_points(significant):
        subs.append(_check(11, "LEARNING_SIGNIFICANT", "WARN",
                           f"Thay đổi {_text(pct)}% là thay đổi lớn (≥ {_text(significant)}%, đề xuất ≥), mở cooldown và có thể làm học lại."))
    urgent = protective or bool(ctx.get("urgent"))
    if not urgent:
        limit = _dec(p.get("change_batching.max_batches_per_week"))
        used = _dec(ctx.get("batches_this_week"))
        in_open_batch = bool(ctx.get("batch_open") or ctx.get("batch_id"))
        if limit is None:
            subs.append(_check(11, "CHANGE_BATCH", "WARN", "Số đợt thay đổi/tuần đang null; chưa kiểm."))
        elif used is None and not in_open_batch:
            subs.append(_check(11, "CHANGE_BATCH", "WARN",
                               "Chưa có số đợt thay đổi tuần này; không tự áp dụng (đề xuất).", require_approval=True))
        elif used is not None and used >= limit and not in_open_batch:
            subs.append(_check(11, "CHANGE_BATCH", "WARN",
                               f"Ad account đã dùng {_text(used)}/{_text(limit)} đợt trong cửa sổ; thay đổi không khẩn không tự áp dụng, xếp đợt sau hoặc chờ duyệt (đề xuất).",
                               require_approval=True, defer_to_next_batch=True, reason_code="E_BATCH_FULL"))
    if code == "budget_increase":
        step = _dec(p.get("scaling.max_step_pct"))
        if step is not None and pct is not None and basis_points(pct) > basis_points(step):
            subs.append(_check(11, "SCALE_STEP", "WARN",
                               f"Bậc scale {_text(pct)}% vượt {_text(step)}%; cần người duyệt.", require_approval=True))
        min_days = _dec(p.get("scaling.min_days_between_steps"))
        since = _dec(ctx.get("days_since_last_scale_step"))
        if min_days is None:
            subs.append(_check(11, "SCALE_STEP_GAP", "WARN", "Số ngày tối thiểu giữa hai bậc scale đang null; chưa kiểm."))
        elif since is None and not ctx.get("first_scale_step"):
            subs.append(_check(11, "SCALE_STEP_GAP", "WARN",
                               "Chưa có mốc bậc scale trước; không tự áp dụng (đề xuất).", require_approval=True))
        elif since is not None and since < min_days:
            subs.append(_check(11, "SCALE_STEP_GAP", "WARN",
                               f"Bậc scale trước mới cách {_text(since)} ngày (< {_text(min_days)}); không tự áp dụng, hoãn hoặc chờ duyệt (đề xuất).",
                               require_approval=True))
        if ctx.get("crm_conflict"):
            return _check(11, "SCALE_CRM_CONFLICT", "FAIL", "Dữ liệu CRM đang mâu thuẫn; không scale.",
                          reason_code="E_CRM_CONFLICT")
    return _combine(11, "LEARNING", "Đối tượng không trong giai đoạn học, hết cooldown, đúng đợt và bậc scale.", subs)


# --- step 12: pre-flight, PB-05, warm-up, new campaign ------------------------------------------------


def _schedule_cap(schedule: Any, age_days: Decimal | None) -> tuple[Decimal | None, str | None]:
    """Proposal: a list of {"until_day", "value", "currency"} (first row with age <= until_day), or one
    {"value", "currency"} object. Any other shape is not read."""
    if isinstance(schedule, Mapping):
        return _dec(schedule.get("value")), schedule.get("currency")
    if isinstance(schedule, (list, tuple)) and age_days is not None:
        for row in schedule:
            if not isinstance(row, Mapping):
                continue
            until = _dec(row.get("until_day"))
            if until is not None and age_days <= until:
                return _dec(row.get("value")), row.get("currency")
    return None, None


def _warmup(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy) -> list[dict[str, Any]]:
    if str(action.get("code") or "") != "budget_increase":
        return []
    age_param = _dec(p.get("warmup.account_age_days"))
    age = _dec(ctx.get("account_age_days"))
    in_warmup: bool | None = None
    if age_param is not None and age is not None:
        in_warmup = age < age_param
    if ctx.get("has_spend_history") is False:
        in_warmup = True
    if in_warmup is None:
        return [_check(12, "WARMUP", "WARN", "Chưa kiểm warm-up: thiếu warmup.account_age_days hoặc thông tin lịch sử chi.")]
    if not in_warmup:
        return [_check(12, "WARMUP", "PASS", "Ad account đã qua warm-up.")]
    out: list[dict[str, Any]] = []
    if p.get("warmup.increase_requires_approval") is not False:
        out.append(_check(12, "WARMUP", "WARN", "Ad account đang warm-up: mọi tăng ngân sách cần người duyệt.",
                          require_approval=True))
    schedule = p.get("warmup.daily_cap_schedule")
    if schedule is None:
        out.append(_check(12, "WARMUP_CAP", "WARN", "Chưa kiểm trần warm-up vì warmup.daily_cap_schedule đang null."))
        return out
    cap, cap_currency = _schedule_cap(schedule, age)
    planned = _dec(ctx.get("planned_daily_spend"))
    if cap is None or planned is None:
        out.append(_check(12, "WARMUP_CAP", "WARN", "Chưa kiểm trần warm-up: thiếu trần theo lịch hoặc chi tiêu dự kiến."))
    elif cap_currency and action.get("currency") and cap_currency != action.get("currency"):
        out.append(_check(12, "WARMUP_CAP", "WARN", "Trần warm-up khác tiền tệ ad account, không quy đổi; cần người duyệt (đề xuất).",
                          require_approval=True))
    elif planned > cap:
        out.append(_check(12, "WARMUP_CAP", "FAIL", f"Chi tiêu dự kiến vượt trần warm-up {_text(cap)} của ngày này (đề xuất: từ chối).",
                          reason_code="E_WARMUP_CAP"))
    return out


def _resubmit(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool) -> list[dict[str, Any]]:
    if not (action.get("resubmit") or ctx.get("is_resubmit")):
        return []
    if not automated:
        return [_check(12, "PB05_RESUBMIT", "WARN", "Gửi lại/kháng nghị do người làm; giới hạn PB-05 áp cho agent.")]
    limit = _dec(p.get("ad_rejection.max_resubmits_per_ad"))
    count = _dec(ctx.get("resubmit_count"))
    if limit is None:
        return [_check(12, "PB05_RESUBMIT", "WARN", "Giới hạn số lần gửi lại đang null; cần người duyệt.", require_approval=True)]
    if count is None:
        return [_check(12, "PB05_RESUBMIT", "FAIL", "Thiếu số lần đã gửi lại nên không chứng minh được còn trong giới hạn. E_RESUBMIT_LIMIT (đề xuất).",
                       reason_code="E_RESUBMIT_LIMIT", handoff_suggested=True)]
    if count >= limit:
        return [_check(12, "PB05_RESUBMIT", "FAIL",
                       f"Ad đã gửi lại {_text(count)}/{_text(limit)} lần; khoá ad với agent, chuyển người. E_RESUBMIT_LIMIT (đề xuất).",
                       reason_code="E_RESUBMIT_LIMIT", lock_ad_for_agent=True, handoff_suggested=True)]
    min_hours = _dec(p.get("ad_rejection.min_hours_between_resubmits"))
    hours = _dec(ctx.get("hours_since_last_resubmit"))
    if min_hours is not None and hours is None and count > 0:
        return [_check(12, "PB05_RESUBMIT", "WARN", "Chưa có mốc lần gửi lại trước; không tự gửi lại (đề xuất).",
                       require_approval=True)]
    if min_hours is not None and hours is not None and hours < min_hours:
        return [_check(12, "PB05_RESUBMIT", "WARN",
                       f"Lần gửi lại trước mới cách {_text(hours)} giờ (< {_text(min_hours)}); không tự gửi lại, chờ duyệt hoặc hoãn (đề xuất).",
                       require_approval=True)]
    return [_check(12, "PB05_RESUBMIT", "PASS", f"Gửi lại lần {_text(count + 1)}, trong giới hạn {_text(limit)}.")]


def _new_campaign(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy) -> list[dict[str, Any]]:
    if str(action.get("code") or "") != "activate":
        return []
    raw = p.get("new_campaign.daily_budget_r4_threshold")
    value = raw.get("value") if isinstance(raw, Mapping) else raw
    threshold = _dec(value)
    if threshold is None:
        return [_check(12, "NEW_CAMPAIGN_R4", "WARN",
                       "Ngưỡng campaign mới chưa đặt (new_campaign.daily_budget_r4_threshold null); giữ R3, không tự đặt số.",
                       param_missing="new_campaign.daily_budget_r4_threshold")]
    currency = raw.get("currency") if isinstance(raw, Mapping) else None
    account_currency = action.get("currency")
    if not currency or not account_currency or currency != account_currency:
        return [_check(12, "NEW_CAMPAIGN_R4", "WARN",
                       "Ngưỡng campaign mới thiếu hoặc khác tiền tệ ad account; không quy đổi, nâng R4 cho an toàn (đề xuất).",
                       escalate_risk="R4", require_approval=True)]
    daily = _dec(action.get("daily_budget"))
    if daily is None:
        return [_check(12, "NEW_CAMPAIGN_R4", "WARN", "Thiếu ngân sách ngày dự kiến của campaign mới; nâng R4 cho an toàn (đề xuất).",
                       escalate_risk="R4", require_approval=True)]
    today = _dec(ctx.get("new_campaign_budget_today"))
    if daily > threshold:
        return [_check(12, "NEW_CAMPAIGN_R4", "WARN", f"Ngân sách ngày dự kiến vượt ngưỡng {_text(threshold)} {currency}; nâng R4.",
                       escalate_risk="R4", require_approval=True)]
    if today is not None and today + daily > threshold:
        return [_check(12, "NEW_CAMPAIGN_R4", "WARN",
                       f"Tổng ngân sách campaign mới trong ngày vượt ngưỡng {_text(threshold)} {currency}; nâng R4.",
                       escalate_risk="R4", require_approval=True)]
    return [_check(12, "NEW_CAMPAIGN_R4", "PASS", f"Ngân sách campaign mới không vượt ngưỡng {_text(threshold)} {currency}; giữ R3.")]


def _live_guards(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool,
                 environ: Mapping[str, str] | None) -> dict[str, Any]:
    from ptt_meta.circuit_breakers import breakers_enabled

    code = str(action.get("code") or "")
    resubmit = bool(action.get("resubmit") or ctx.get("is_resubmit"))
    subs: list[dict[str, Any]] = []
    needs_preflight = code in PREFLIGHT_CODES or resubmit
    if needs_preflight or ctx.get("preflight") is not None:
        subs.append(preflight_gate(ctx.get("preflight"), required=needs_preflight))
    subs.extend(_resubmit(action, ctx, p, automated=automated))
    subs.extend(_warmup(action, ctx, p))
    subs.extend(_new_campaign(action, ctx, p))
    from ptt_meta.experiments import policy_checks as experiment_checks

    subs.extend(experiment_checks(action, ctx, environ, _check))
    if breakers_enabled(environ):
        subs.append(_check(12, "ACCOUNT_HEALTH", "PASS", "Sức khoẻ tài khoản theo CB-08/CB-09 đã xét ở bước 2."))
    else:
        subs.append(_check(12, "ACCOUNT_HEALTH", "WARN", "Sức khoẻ tài khoản chưa kiểm (cờ breaker tắt)."))
    if code == "budget_increase" and p.get("independent_model.method") is None:
        subs.append(_check(12, "GUARD", "WARN", "Mô hình độc lập chưa cấu hình."))
    if ctx.get("confidence", "thấp") == "thấp" or p.get("confidence.sample_thresholds") is None:
        subs.append(_check(12, "GUARD", "WARN", "Ngưỡng cỡ mẫu đang null nên độ tin cậy thấp."))
    return _combine(12, "GUARD", "Pre-flight, gửi lại, warm-up và campaign mới đều đạt.", subs)


# --- step 13: risk, 24h cumulation (4.9.2) ------------------------------------------------------------


def _bp_or(value: Any, fallback: int) -> int:
    number = _dec(value)
    return fallback if number is None else basis_points(number)


def _sum_abs_bp(values: Any) -> int | None:
    if not isinstance(values, (list, tuple)):
        number = _dec(values)
        return None if number is None else abs(basis_points(number))
    total = 0
    for item in values:
        number = _dec(item.get("pct") if isinstance(item, Mapping) else item)
        if number is None:
            return None
        total += abs(basis_points(number))
    return total


def _prior_map(action: Mapping[str, Any], ctx: Mapping[str, Any]) -> dict[str, int] | None:
    """24h history per object in basis points. None when the history is missing or unreadable."""
    history = ctx.get("budget_changes_24h")
    if history is None:
        return None
    code = str(action.get("code") or "")
    if code == "budget_reallocate":
        if not isinstance(history, Mapping):
            return None
        out: dict[str, int] = {}
        for change in action.get("changes") or []:
            key = str(change.get("id") or "")
            bp = _sum_abs_bp(history.get(key, []))
            if bp is None:
                return None
            out[key] = bp
        return out
    bp = _sum_abs_bp(history)
    return None if bp is None else {str(action.get("object_id") or ""): bp}


def _live_budget_score(action: Mapping[str, Any], p: ResolvedPolicy, prior: Mapping[str, int]) -> tuple[str, bool, int]:
    code = str(action.get("code") or "")
    if code == "budget_reallocate":
        changes = list(action.get("changes") or [])
    else:
        changes = [{"id": str(action.get("object_id") or ""), "pct": action.get("pct"),
                    "direction": "decrease" if code == "budget_decrease" else "increase"}]
    max_objects = _dec(p.get("risk.max_objects_per_request"))
    if max_objects is not None and len(changes) > max_objects:
        return "R4", False, 0
    # A null R2 bound makes every change R3 and a null auto cap means no auto-apply (proposal, fail-safe).
    r2_up = _bp_or(p.get("risk.budget.r2_max_increase_pct"), 0)
    r2_down = _bp_or(p.get("risk.budget.r2_max_decrease_pct"), 0)
    platform = basis_points(mp.PLATFORM_AUTO_CAP_PCT)
    cap_up = min(platform, _bp_or(p.get("risk.budget.auto_max_increase_pct"), 0))
    cap_down = min(platform, _bp_or(p.get("risk.budget.auto_max_decrease_pct"), 0))
    risk, auto, worst = "R2", True, 0
    for item in changes:
        direction = str(item.get("direction") or ("decrease" if code == "budget_decrease" else "increase"))
        pct = abs(basis_points(0 if item.get("pct") is None else item["pct"]))
        cumulative = pct + int(prior.get(str(item.get("id") or ""), 0))
        worst = max(worst, cumulative)
        if (direction == "increase" and pct > r2_up) or (direction == "decrease" and pct > r2_down):
            risk = "R3"
        cap = cap_up if direction == "increase" else cap_down
        if pct > cap or cumulative > cap:
            auto = False
    if risk != "R2":
        auto = False
    return risk, auto, worst


def _live_risk(action: Mapping[str, Any], ctx: Mapping[str, Any], p: ResolvedPolicy, *, automated: bool,
               escalate: str | None) -> dict[str, Any]:
    code = str(action.get("code") or "")
    extra: dict[str, Any] = {}
    notes: list[str] = []
    if action.get("raises_cap") or code == "raise_cap":
        risk, auto = "R4", False
    elif code in BUDGET_CODES:
        prior = _prior_map(action, ctx)
        if prior is None:
            risk, auto, worst = _live_budget_score(action, p, {})
            if automated:
                auto = False
                extra["require_approval"] = True
                notes.append("Thiếu lịch sử thay đổi 24 giờ nên không coi là 0 để tự áp dụng (đề xuất).")
        else:
            risk, auto, worst = _live_budget_score(action, p, prior)
            extra["cumulative_24h_pct"] = _text(Decimal(worst) / Decimal(100))
        if code == "budget_increase" and mp._increase_needs_person(dict(action), dict(ctx)):
            auto = False
    else:
        risk, auto = mp._score(dict(action), dict(ctx))
    if escalate and risk is not None and _RISK_RANK.get(escalate, 0) > _RISK_RANK.get(risk, 0):
        risk = escalate
        auto = False
        notes.append(f"Nâng lên {escalate} theo kiểm ở bước 12.")
    if code in mp.PAUSE_CODES:
        auto = False
        notes.append("Q-D5 (A): tạm dừng luôn cần người duyệt, kể cả ở L2.")
    elif code in mp.NEVER_AUTO:
        auto = False
        notes.append("Hành động nằm trong danh sách không bao giờ tự áp dụng.")
    elif auto:
        notes.append("Trong trần tự áp dụng 10% (tính cả cộng dồn 24 giờ).")
    else:
        notes.append("Vượt trần tự áp dụng hoặc thuộc mức phải có người duyệt.")
    return _check(13, "RISK", "PASS", " ".join(notes), risk_level=risk,
                  shadow_if_l2="ALLOW_AUTO" if auto else "REQUIRE_APPROVAL", **extra)


# --- pipeline -------------------------------------------------------------------------------------------


def _effective_level(p: ResolvedPolicy, ctx: Mapping[str, Any], environ: Mapping[str, str] | None,
                     action: Mapping[str, Any] | None = None) -> str:
    """min(policy autonomy.max_level, server grant from the D10 gate) with the L2 flag on; never above L1 without
    a grant, whatever the policy says. A caller's autonomy_level only lowers it."""
    configured = str(p.get("autonomy.max_level") or "L1")
    if configured not in _LEVEL_RANK:
        return "L1"
    if _LEVEL_RANK[configured] >= 2 and not flag_enabled(L2_FLAG, environ):
        configured = "L1"
    if flag_enabled(L2_FLAG, environ) and (_LEVEL_RANK[configured] >= 2 or GRANT_CTX_KEY in ctx):
        configured = lower_level(configured, granted_level(ctx, action or {}))
    requested = ctx.get("autonomy_level")
    if requested in _LEVEL_RANK and _LEVEL_RANK[str(requested)] < _LEVEL_RANK[configured]:
        return str(requested)
    return configured


def _cr_path(stage: str, decision: str, on_hold: bool) -> tuple[list[str], str | None]:
    if stage == "create":
        if decision == "DENY":
            return ["REJECTED_BY_POLICY"], "REJECTED_BY_POLICY"
        if decision == "REQUIRE_APPROVAL":
            return ["PENDING_APPROVAL"], "PENDING_APPROVAL"
        return (["SCHEDULED", "ON_HOLD"], "ON_HOLD") if on_hold else (["SCHEDULED"], "SCHEDULED")
    if stage == "approve":
        if decision == "DENY":
            return [], None
        return (["APPROVED", "SCHEDULED", "ON_HOLD"], "ON_HOLD") if on_hold else (["APPROVED", "SCHEDULED"], "SCHEDULED")
    if stage == "pre_execute":
        if decision == "DENY" or on_hold:
            return ["ON_HOLD"], "ON_HOLD"
        return ["EXECUTING"], "EXECUTING"
    return [], None


def evaluate_live(
    action: Mapping[str, Any],
    context: Mapping[str, Any] | None = None,
    *,
    stage: str = "create",
    params: Any = None,
    environ: Mapping[str, str] | None = None,
    now: Any = None,
) -> dict[str, Any]:
    """Live 13-step evaluation. Caller (meta_policy.evaluate_policy) has checked the D5 flag."""
    if stage not in mp.VALID_STAGES:
        raise ValueError("policy_stage_invalid")
    ctx: dict[str, Any] = dict(context or {})
    ctx["stage"] = stage
    if environ is not None:
        ctx["environ"] = environ
    env = ctx.get("environ")
    if now is not None:
        ctx["now"] = now
    p = _as_resolved(params, ctx, action, env)
    code = str(action.get("code") or "")
    source = str(ctx.get("source") or "agent")
    ctx["source"] = source
    playbook = str(action.get("playbook_code") or ctx.get("playbook_code") or "")
    rollback = bool(action.get("rollback")) or source == "rollback"
    protective = playbook in BLACKOUT_ALLOW_PROTECTIVE
    automated = source in AUTOMATED_SOURCES
    money_ctx = dict(ctx)
    for ctx_key, param_key in (("tenant_auto_increase_pct", "risk.budget.auto_max_increase_pct"),
                               ("tenant_auto_decrease_pct", "risk.budget.auto_max_decrease_pct")):
        if money_ctx.get(ctx_key) is None:
            money_ctx[ctx_key] = p.get(param_key) if p.get(param_key) is not None else 0

    guards = _live_guards(action, ctx, p, automated=automated, environ=env)
    escalate = "R4" if guards.get("escalate_risk") == "R4" else None
    checks = [
        mp._step_kill_switch(dict(action), ctx, stage=stage),
        mp._step_breaker(dict(action), ctx, stage=stage),
        mp._step_permission(ctx),
        _live_freshness(action, ctx, p, automated=automated, protective=protective),
        mp._step_matrix(dict(action)),
        mp._step_money(dict(action), money_ctx),
        _live_velocity(action, ctx, p, automated=automated, rollback=rollback, protective=protective),
        _live_blackout(action, ctx, p, automated=automated, rollback=rollback, protective=protective, now=ctx.get("now")),
        mp._step_conflict(ctx),
        mp._step_quota(dict(action), ctx, stage=stage),
        _live_learning(action, ctx, p, automated=automated, rollback=rollback, protective=protective, playbook=playbook),
        guards,
        _live_risk(action, money_ctx, p, automated=automated, escalate=escalate),
    ]
    checks = [_hold_instead(item, stage) for item in checks]
    failed = [item for item in checks if item["result"] == "FAIL"]
    on_hold = any(bool(item.get("on_hold")) for item in checks)
    needs_person = any(bool(item.get("require_approval")) for item in checks)
    risk_check = checks[-1]
    level = _effective_level(p, ctx, env, action)
    auto_eligible = not failed and not needs_person and risk_check["shadow_if_l2"] == "ALLOW_AUTO"
    if failed:
        decision, shadow, risk = "DENY", "DENY", risk_check["risk_level"]
        decision_code = f"DENY({failed[0]['rule_id']})"
        explanation = " ".join(item["explanation"] for item in failed)
    else:
        risk = risk_check["risk_level"] or "R2"
        shadow = "ALLOW_AUTO" if auto_eligible else "REQUIRE_APPROVAL"
        decision = "ALLOW_AUTO" if auto_eligible and _LEVEL_RANK.get(level, 1) >= 2 else "REQUIRE_APPROVAL"
        decision_code = "ALLOW_AUTO" if decision == "ALLOW_AUTO" else f"REQUIRE_APPROVAL({risk})"
        explanation = risk_check["explanation"]
        if level == "L1":
            explanation = f"Mức tự chủ hiệu lực là L1, không tự áp dụng. {explanation}"
    if on_hold:
        decision_code = f"{decision_code};ON_HOLD"
    path, next_state = _cr_path(stage, decision, on_hold)
    reason_codes: list[str] = []
    for item in checks:
        if item["result"] == "FAIL" or item.get("on_hold") or item.get("require_approval"):
            for code_value in item.get("reason_codes") or [item.get("reason_code") or item["rule_id"]]:
                if code_value and code_value not in reason_codes:
                    reason_codes.append(str(code_value))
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
        "applied_level": level,
        "action": code,
        "mode": "live",
        "source": source,
        "auto_eligible": auto_eligible,
        "next_cr_state": next_state,
        "cr_path": path,
        "approval_blocked": stage == "approve" and decision == "DENY",
        "reason_codes": reason_codes,
        "approval_count_required": APPROVALS_BY_RISK.get(str(risk), 2) if decision == "REQUIRE_APPROVAL" else 0,
        "handoff_suggested": any(bool(item.get("handoff_suggested")) for item in checks),
        "param_sources": p.sources_for(LIVE_PARAM_KEYS),
        "policy_version": p.policy_version,
        "cap_violations": [dict(v) for v in p.cap_violations],
    }


# --- meta_policy_evaluations ----------------------------------------------------------------------------

INSERT_EVALUATION_SQL = """
INSERT INTO meta_policy_evaluations (id, tenant_id, recommendation_id, cr_id, decision, risk_level, checks, explanation, stage)
VALUES (%(id)s, %(tenant_id)s, %(recommendation_id)s, %(cr_id)s, %(decision)s, %(risk_level)s, %(checks)s::jsonb,
        %(explanation)s, %(stage)s)
RETURNING id::text
"""


def evaluation_row(*, tenant_id: str, cr_id: str | None, recommendation_id: str | None,
                   result: Mapping[str, Any]) -> dict[str, Any]:
    """Row for meta_policy_evaluations. decision keeps decision_code (with ;ON_HOLD) (proposal); checks
    keeps the 13 step results plus one audit entry with the parameter sources."""
    stage = str(result.get("stage") or "")
    if stage not in RECORD_STAGES:
        raise ValueError("policy_stage_not_recorded")
    if result.get("mode") != "live":
        raise ValueError("policy_result_not_live")
    audit = {
        "step": 0,
        "rule_id": "POLICY_AUDIT",
        "result": "INFO",
        "decision": result.get("decision"),
        "decision_code": result.get("decision_code"),
        "source": result.get("source"),
        "applied_level": result.get("applied_level"),
        "auto_eligible": result.get("auto_eligible"),
        "next_cr_state": result.get("next_cr_state"),
        "reason_codes": list(result.get("reason_codes") or []),
        "approval_count_required": result.get("approval_count_required"),
        "policy_version": result.get("policy_version"),
        "param_sources": result.get("param_sources") or {},
        "cap_violations": list(result.get("cap_violations") or []),
    }
    checks = list(result.get("checks") or []) + [audit]
    risk = result.get("risk_level")
    return {
        "id": str(uuid.uuid4()),
        "tenant_id": tenant_id,
        "recommendation_id": recommendation_id,
        "cr_id": cr_id,
        "decision": str(result.get("decision_code") or result.get("decision")),
        "risk_level": risk if risk in _RISK_RANK else None,
        "checks": json.dumps(checks, ensure_ascii=False, sort_keys=True, default=str),
        "explanation": str(result.get("explanation") or ""),
        "stage": stage,
    }


def insert_evaluation_cur(cur: Any, row: Mapping[str, Any]) -> str:
    """Insert inside the caller's tenant transaction, with the strict legacy RLS settings (C4 policy)."""
    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": row["tenant_id"]})
    cur.execute(INSERT_EVALUATION_SQL, dict(row))
    return str(cur.fetchone()[0])


def record_live_evaluation(
    cur: Any,
    *,
    tenant_id: str,
    result: Mapping[str, Any],
    cr_id: str | None = None,
    recommendation_id: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> str | None:
    """Write one live evaluation (stage create/approve/pre_execute) and return its id. Flag off, a simulate
    stage or a non-live result: nothing is written and None is returned."""
    if not policy_live_enabled(environ):
        return None
    if result.get("mode") != "live" or result.get("stage") not in RECORD_STAGES:
        return None
    row = evaluation_row(tenant_id=tenant_id, cr_id=cr_id, recommendation_id=recommendation_id, result=result)
    return insert_evaluation_cur(cur, row)
