"""GĐ3 D4: Circuit breakers CB-01..CB-11 behind PTT_META_AGENT_BREAKERS_ENABLED (default OFF).

Spec v2.6 section 4.9.7 (breaker table), 4.9.3 step 2, FR-9.6..9.10, FR-7.36, Appendix A
`circuit_breaker`, Appendix D E_BREAKER_OPEN; GĐ3 plan D4.

Design invariants:
- Flag OFF: evaluate_breakers never touches the store and returns blocked=False; every mutating
  helper raises BreakerDisabled.
- Flag ON and the breaker state cannot be read: fail closed for writes with the proposal reason
  code E_BREAKER_STATE_UNKNOWN.
- Rows live in meta_circuit_breakers under strict tenant RLS (set_config('app.tenant_id', ..., true)),
  never BYPASSRLS. The table has no closed_at/half_open_at/counter columns, so those live in `meta`
  (proposal). CB-02 is kept per tenant: a platform-wide CB-02 would need a cross-tenant read path
  such as a SECURITY DEFINER function, which needs a migration and is an open question.
- Signals are passed in by the caller. Collecting them from Executor/verify belongs to D7/D8; there
  is no background timer here.
- Thresholds come from policy_params where the key exists (spend_increase_guard.*, write_lock.*);
  the rest is copied verbatim from Appendix A into DEFAULT_PARAMS. A threshold that is null or not
  given by the spec never opens a breaker on its own.
- Zero Meta writes, zero network calls, zero LLM paths (AC-29).
"""
from __future__ import annotations

import copy
import json
import os
import re
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from typing import Any, Callable, Iterable, Mapping, Protocol, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.change_requests import FLAG as CR_CORE_FLAG, ChangeRequestRepository
from ptt_meta.kill_switches import (
    CR_ACTION_TO_POLICY_CODE,
    HOLDABLE_STATES,
    CandidateCR,
    hold_candidate_cr,
    parent_campaign_of,
)
from ptt_meta.policy_params import policy_param
from ptt_meta.workflow_port import Clock, as_utc, tenant_transaction, utc_now

FLAG = "PTT_META_AGENT_BREAKERS_ENABLED"

E_BREAKER_OPEN = "E_BREAKER_OPEN"
# Proposal: fail-closed reason code when breaker state cannot be read while the flag is ON.
E_BREAKER_STATE_UNKNOWN = "E_BREAKER_STATE_UNKNOWN"

STATE_CLOSED = "closed"
STATE_OPEN = "open"
STATE_HALF_OPEN = "half_open"
STATES = (STATE_CLOSED, STATE_OPEN, STATE_HALF_OPEN)

# Proposal: the spec does not name scope values.
SCOPE_TENANT = "tenant"
SCOPE_AD_ACCOUNT = "ad_account"
SCOPE_OBJECT = "object"

EFFECT_BLOCK_ALL_WRITES = "block_all_writes"
EFFECT_BLOCK_AD_CONTENT = "block_ad_content"
EFFECT_BLOCK_OPTIMIZATION = "block_optimization"
EFFECT_BLOCK_SPEND_INCREASE = "block_spend_increase"
EFFECT_DOWNGRADE_L0 = "downgrade_l0"
EFFECT_DOWNGRADE_L1 = "downgrade_l1"
EFFECT_LLM_OFF = "llm_off"
EFFECT_ORDER = (
    EFFECT_BLOCK_ALL_WRITES,
    EFFECT_BLOCK_AD_CONTENT,
    EFFECT_BLOCK_OPTIMIZATION,
    EFFECT_BLOCK_SPEND_INCREASE,
    EFFECT_DOWNGRADE_L0,
    EFFECT_DOWNGRADE_L1,
    EFFECT_LLM_OFF,
)

CLOSE_HALF_OPEN = "half_open"
CLOSE_ADMIN_OR_HALF_OPEN = "admin_or_half_open"
CLOSE_SIGNAL_OR_HUMAN = "signal_or_human"
CLOSE_SIGNAL = "signal"
CLOSE_ADMIN = "admin"
CLOSE_PERIOD_OR_ADMIN = "period_or_admin"
CLOSE_HUMAN = "human"
CLOSE_ACTIVE_AND_HUMAN = "active_and_human"
CLOSE_RECOVER_DAYS = "recover_days"

AGENT_SOURCES = frozenset({"agent", "playbook"})
HUMAN_ROLES = frozenset({"admin", "approver", "owner", "operator"})

# Proposal: matrix codes (meta_policy.py) per effect group; CR action names go through
# CR_ACTION_TO_POLICY_CODE first.
SPEND_INCREASE_CODES = frozenset({"budget_increase", "budget_reallocate", "raise_cap"})
OPTIMIZATION_CODES = SPEND_INCREASE_CODES
PROTECTIVE_CODES = frozenset({"pause_ad", "pause_adset", "pause_campaign_protective", "budget_decrease"})
AD_CONTENT_CODES = frozenset(
    {
        "ad_copy_apply",
        "content_publish_unreviewed",
        "activate",
        "ad_resubmit",
        "create_ad",
        "creative_change",
        "sac_targeting_or_creative_change",
    }
)

HISTORY_LIMIT = 20


@dataclass(frozen=True)
class BreakerSpec:
    code: str
    name: str
    scopes: tuple[str, ...]
    effect: str
    close_mode: str
    open_condition: str
    impact: str
    close_rule: str
    admin_only: bool = False


BREAKER_CATALOG: Mapping[str, BreakerSpec] = {
    spec.code: spec
    for spec in (
        BreakerSpec(
            "CB-01", "Lỗi Meta theo ad account", (SCOPE_AD_ACCOUNT,), EFFECT_BLOCK_ALL_WRITES, CLOSE_HALF_OPEN,
            "≥ 5 lỗi ghi liên tiếp hoặc tỷ lệ lỗi ghi > 20% trong 15 phút; hoặc bất kỳ E_AUTH",
            "Dừng mọi CR ghi của ad account (→ ON_HOLD), giảm đọc về đường nóng tối thiểu",
            "Half-open sau 15 phút: thử 1 lệnh đọc + 1 lệnh ghi nhỏ an toàn; ổn thì đóng",
        ),
        BreakerSpec(
            "CB-02", "Lỗi Meta toàn cục", (SCOPE_TENANT,), EFFECT_BLOCK_ALL_WRITES, CLOSE_ADMIN_OR_HALF_OPEN,
            "≥ 3 ad account mở breaker trong 15 phút, hoặc lỗi 5xx/timeout tăng vọt",
            "Dừng ghi toàn hệ thống, báo Admin",
            "Admin đóng tay hoặc half-open tự động",
            admin_only=True,
        ),
        BreakerSpec(
            "CB-03", "Chỉ số bất thường", (SCOPE_AD_ACCOUNT,), EFFECT_BLOCK_OPTIMIZATION, CLOSE_SIGNAL_OR_HUMAN,
            "Chi tiêu tăng vượt mức cực đoan (ví dụ z > 4) mà không rõ nguyên nhân; dữ liệu mâu thuẫn "
            "(lead nền tảng > 0 nhưng CRM = 0 kéo dài, hoặc ngược lại)",
            "Dừng tự động hoá tối ưu (tăng chi, phân bổ), vẫn cho hành động bảo vệ",
            "Khi chỉ số về bình thường N vòng hoặc người xác nhận",
        ),
        BreakerSpec(
            "CB-04", "Dữ liệu cũ", (SCOPE_AD_ACCOUNT,), EFFECT_DOWNGRADE_L0, CLOSE_SIGNAL,
            "Không sync nóng thành công quá ngưỡng",
            "Agent về L0 cho ad account, tạo handoff (FR-7.32)",
            "Khi sync lại bình thường",
        ),
        BreakerSpec(
            "CB-05", "Hành vi agent", (SCOPE_TENANT, SCOPE_AD_ACCOUNT), EFFECT_DOWNGRADE_L1, CLOSE_ADMIN,
            "Tỷ lệ bị hoàn tác/rollback cao (FR-7.3), hoặc số CR agent/giờ vượt ngưỡng",
            "Hạ về L1, báo Admin",
            "Admin xem và nâng lại",
            admin_only=True,
        ),
        BreakerSpec(
            "CB-06", "Chi phí LLM", (SCOPE_TENANT,), EFFECT_LLM_OFF, CLOSE_PERIOD_OR_ADMIN,
            "Chạm trần ngày/tháng",
            "Tắt LLM, dùng mẫu câu",
            "Sang kỳ mới hoặc Admin nâng trần",
            admin_only=True,
        ),
        BreakerSpec(
            "CB-07", "Ad bị từ chối tăng vọt", (SCOPE_AD_ACCOUNT,), EFFECT_BLOCK_AD_CONTENT, CLOSE_HUMAN,
            "≥ ad_rejection.spike_count_24h ad bị từ chối trong 24 giờ hoặc tỷ lệ ad bị từ chối > "
            "ad_rejection.spike_rate_pct ở một ad account",
            "Dừng mọi CR tạo/sửa nội dung ad, bật ad mới, gửi lại ad bị từ chối của ad account; "
            "cảnh báo Critical; chuyển người rà soát",
            "Người phụ trách đóng sau khi rà soát",
        ),
        BreakerSpec(
            "CB-08", "Sức khoẻ tài khoản", (SCOPE_AD_ACCOUNT,), EFFECT_BLOCK_ALL_WRITES, CLOSE_ACTIVE_AND_HUMAN,
            "account_status khác ACTIVE (DISABLED, UNSETTLED, PENDING_RISK_REVIEW, IN_GRACE_PERIOD...), "
            "disable_reason khác NONE, hoặc lỗi thanh toán (M15)",
            "Dừng mọi CR ghi của ad account (trừ đọc), cảnh báo Critical, hướng dẫn xử lý; PB-08",
            "Tự đóng khi trạng thái về ACTIVE và người xác nhận",
        ),
        BreakerSpec(
            "CB-09", "Tăng chi liên tiếp", (SCOPE_OBJECT, SCOPE_AD_ACCOUNT), EFFECT_BLOCK_SPEND_INCREASE, CLOSE_HUMAN,
            "Số lần tăng ngân sách liên tiếp trên cùng đối tượng > spend_increase_guard.max_consecutive_increases "
            "trong spend_increase_guard.window_days, hoặc tổng mức tăng trong cửa sổ > "
            "spend_increase_guard.max_cumulative_increase_pct, hoặc mô hình độc lập không xác nhận (FR-6.12)",
            "Chặn tăng chi tự động trên đối tượng/ad account; mọi tăng chi tiếp theo cần người duyệt kèm lý do",
            "Người duyệt đặt lại bộ đếm",
        ),
        BreakerSpec(
            "CB-10", "Tín hiệu kém", (SCOPE_AD_ACCOUNT,), EFFECT_BLOCK_SPEND_INCREASE, CLOSE_RECOVER_DAYS,
            "Web: EMQ (composite_score) của sự kiện tối ưu < signal_quality.emq_min_for_scale hoặc độ phủ CAPI "
            "(event_coverage) < signal_quality.coverage_min_for_scale_pct; lead từ CRM: chỉ số phủ khoá khớp "
            "nội bộ (FR-16.5) < signal_quality.internal_match_key_min_pct",
            "Chặn mọi CR tăng chi (tăng ngân sách, scale, mở rộng) của ad account; hành động bảo vệ vẫn chạy; "
            "tạo AUD-30/31",
            "Chỉ số trở lại trên ngưỡng trong signal_quality.recover_days ngày liên tiếp",
        ),
        BreakerSpec(
            "CB-11", "Xấu đi liên tiếp", (SCOPE_AD_ACCOUNT,), EFFECT_DOWNGRADE_L1, CLOSE_ADMIN,
            "Hai thay đổi liên tiếp của agent trên cùng ad account bị đánh giá \"làm xấu đi\" sau 72 giờ "
            "(FR-7.36, FR-7.37)",
            "Khoá ghi của agent cho ad account (về L1), báo in-app + Zalo",
            "Admin mở lại tay sau khi xem",
            admin_only=True,
        ),
    )
}

HALF_OPEN_CODES = frozenset(
    code for code, spec in BREAKER_CATALOG.items() if spec.close_mode in (CLOSE_HALF_OPEN, CLOSE_ADMIN_OR_HALF_OPEN)
)
MANUAL_RESET_CODES = frozenset(
    code
    for code, spec in BREAKER_CATALOG.items()
    if spec.close_mode
    in (CLOSE_ADMIN_OR_HALF_OPEN, CLOSE_SIGNAL_OR_HUMAN, CLOSE_ADMIN, CLOSE_PERIOD_OR_ADMIN, CLOSE_HUMAN, CLOSE_ACTIVE_AND_HUMAN)
)
SIGNAL_CLOSE_CODES = frozenset(
    code
    for code, spec in BREAKER_CATALOG.items()
    if spec.close_mode in (CLOSE_SIGNAL_OR_HUMAN, CLOSE_SIGNAL, CLOSE_PERIOD_OR_ADMIN, CLOSE_RECOVER_DAYS)
)

# Proposal: Appendix A `circuit_breaker` plus `ad_rejection` and `signal_quality` copied verbatim
# because policy_params.py does not carry them yet. None = not set by the spec; such a condition
# never opens a breaker on its own.
DEFAULT_PARAMS: Mapping[str, Any] = {
    "circuit_breaker.meta_errors_ad_account.consecutive_write_errors": 5,
    "circuit_breaker.meta_errors_ad_account.error_rate_pct_15m": 20,
    "circuit_breaker.meta_errors_ad_account.open_on_auth_error": True,
    "circuit_breaker.meta_errors_ad_account.half_open_after_minutes": 15,
    "circuit_breaker.meta_errors_global.ad_accounts_open_15m": 3,
    "circuit_breaker.metric_extreme.spend_zscore": 4,
    "circuit_breaker.quota_warn_pct": 70,
    "ad_rejection.spike_count_24h": 3,
    "ad_rejection.spike_rate_pct": 20,
    "signal_quality.emq_min_for_scale": None,
    "signal_quality.coverage_min_for_scale_pct": None,
    "signal_quality.internal_match_key_min_pct": None,
    "signal_quality.recover_days": 3,
    # Spec gives no number for these (CB-01 minimum sample for the 20% rate, CB-02 "tăng vọt",
    # CB-03 "kéo dài"/"N vòng", CB-04, CB-05).
    "circuit_breaker.meta_errors_ad_account.error_rate_min_writes": None,
    "circuit_breaker.meta_errors_global.server_errors_15m": None,
    "circuit_breaker.metric_extreme.data_conflict_rounds": None,
    "circuit_breaker.metric_extreme.normal_rounds_to_close": None,
    "circuit_breaker.stale_data.hot_sync_max_minutes": None,
    "circuit_breaker.agent_behaviour.rollback_rate_pct": None,
    "circuit_breaker.agent_behaviour.agent_crs_per_hour": None,
}

_POLICY_PARAM_KEYS = (
    "spend_increase_guard.max_consecutive_increases",
    "spend_increase_guard.window_days",
    "spend_increase_guard.max_cumulative_increase_pct",
    "spend_increase_guard.require_independent_model_confirmation",
    "write_lock.consecutive_worsening_changes",
    "write_lock.evaluation_hours",
)

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def breaker_params(overrides: Mapping[str, Any] | None = None) -> dict[str, Any]:
    params = dict(DEFAULT_PARAMS)
    for key in _POLICY_PARAM_KEYS:
        params[key] = policy_param(key).value
    if overrides:
        params.update(overrides)
    return params


class BreakerError(Exception):
    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(message or code)
        self.code = code


class BreakerDisabled(BreakerError):
    def __init__(self) -> None:
        super().__init__("breakers_disabled", f"{FLAG} is OFF")


def breakers_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


@dataclass(frozen=True)
class BreakerRow:
    id: str
    tenant_id: str
    scope: str
    scope_id: str | None
    breaker_code: str
    state: str = STATE_CLOSED
    opened_at: datetime | None = None
    reason: str | None = None
    meta: Mapping[str, Any] = field(default_factory=dict)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass(frozen=True)
class BreakerVerdict:
    code: str
    open: bool
    reasons: tuple[str, ...] = ()
    unevaluated: tuple[str, ...] = ()


@dataclass(frozen=True)
class BreakerContext:
    tenant_id: str | None = None
    ad_account_id: str | None = None
    object_id: str | None = None
    object_ids: tuple[str, ...] = ()
    campaign_id: str | None = None
    action: str | None = None
    source: str = "agent"
    is_protective: bool = False
    half_open_trial: bool = False


@dataclass(frozen=True)
class BreakerDecision:
    blocked: bool
    breaker_codes: tuple[str, ...] = ()
    effect: str | None = None
    reason_code: str | None = None
    require_approval: bool = False
    approval_codes: tuple[str, ...] = ()
    downgrade: str | None = None
    llm_off: bool = False
    detail: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class OutcomeResult:
    recorded: bool
    opened: tuple[str, ...] = ()
    row: BreakerRow | None = None


class CircuitBreakerStore(Protocol):
    def now(self) -> datetime: ...
    def list_breakers(self, tenant_id: str, *, include_closed: bool = False) -> list[BreakerRow]: ...
    def get_breaker(
        self, tenant_id: str, *, scope: str, scope_id: str | None, breaker_code: str
    ) -> BreakerRow | None: ...
    def upsert_breaker(self, row: BreakerRow) -> BreakerRow: ...


class CandidateLister(Protocol):
    def list_crs_in_states(
        self, cr_repo: ChangeRequestRepository, tenant_id: str, states: Sequence[str]
    ) -> list[CandidateCR]: ...


# ---------------------------------------------------------------------------
# Opening conditions
# ---------------------------------------------------------------------------


def _num(signals: Mapping[str, Any], key: str) -> float | None:
    value = signals.get(key)
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def evaluate_breaker(
    code: str,
    signals: Mapping[str, Any],
    *,
    params: Mapping[str, Any] | None = None,
    now: datetime | None = None,
) -> BreakerVerdict:
    """Decide whether `code` should open from caller-supplied signals. Conditions whose threshold is
    null (or whose signal is missing) are listed in `unevaluated` and never open the breaker."""
    del now
    if code not in BREAKER_CATALOG:
        raise BreakerError("unknown_breaker", f"unknown breaker {code!r}")
    p = breaker_params(params)
    reasons: list[str] = []
    skipped: list[str] = []

    def at_least(signal: str, key: str, label: str, *, strict: bool = False) -> None:
        threshold = p.get(key)
        value = _num(signals, signal)
        if threshold is None or value is None:
            skipped.append(label)
            return
        if (value > threshold) if strict else (value >= threshold):
            reasons.append(label)

    def below(signal: str, key: str, label: str) -> None:
        threshold = p.get(key)
        value = _num(signals, signal)
        if threshold is None or value is None:
            skipped.append(label)
            return
        if value < threshold:
            reasons.append(label)

    if code == "CB-01":
        if signals.get("auth_error") and p["circuit_breaker.meta_errors_ad_account.open_on_auth_error"]:
            reasons.append("auth_error")
        at_least("consecutive_write_errors", "circuit_breaker.meta_errors_ad_account.consecutive_write_errors",
                 "consecutive_write_errors")
        writes = _num(signals, "writes_15m")
        errors = _num(signals, "write_errors_15m")
        rate_cap = p["circuit_breaker.meta_errors_ad_account.error_rate_pct_15m"]
        min_writes = p["circuit_breaker.meta_errors_ad_account.error_rate_min_writes"]
        if writes and errors is not None and rate_cap is not None and min_writes is not None and writes >= min_writes:
            if errors * 100.0 / writes > rate_cap:
                reasons.append("error_rate_15m")
        else:
            skipped.append("error_rate_15m")
    elif code == "CB-02":
        at_least("ad_accounts_open_15m", "circuit_breaker.meta_errors_global.ad_accounts_open_15m",
                 "ad_accounts_open_15m")
        at_least("server_errors_15m", "circuit_breaker.meta_errors_global.server_errors_15m", "server_errors_15m")
    elif code == "CB-03":
        if not signals.get("spend_explained"):
            at_least("spend_zscore", "circuit_breaker.metric_extreme.spend_zscore", "spend_zscore", strict=True)
        at_least("data_conflict_rounds", "circuit_breaker.metric_extreme.data_conflict_rounds", "data_conflict")
    elif code == "CB-04":
        at_least("minutes_since_hot_sync", "circuit_breaker.stale_data.hot_sync_max_minutes", "stale_hot_sync",
                 strict=True)
    elif code == "CB-05":
        at_least("rollback_rate_pct", "circuit_breaker.agent_behaviour.rollback_rate_pct", "rollback_rate",
                 strict=True)
        at_least("agent_crs_per_hour", "circuit_breaker.agent_behaviour.agent_crs_per_hour", "agent_crs_per_hour",
                 strict=True)
    elif code == "CB-06":
        if signals.get("llm_cap_reached"):
            reasons.append("llm_cap_reached")
    elif code == "CB-07":
        at_least("rejected_ads_24h", "ad_rejection.spike_count_24h", "rejected_ads_24h")
        at_least("rejection_rate_pct", "ad_rejection.spike_rate_pct", "rejection_rate", strict=True)
    elif code == "CB-08":
        status = signals.get("account_status")
        if status is not None and str(status).upper() != "ACTIVE":
            reasons.append("account_status")
        disable_reason = signals.get("disable_reason")
        if disable_reason not in (None, "", 0, "0", "NONE", "none"):
            reasons.append("disable_reason")
        if signals.get("payment_error"):
            reasons.append("payment_error")
    elif code == "CB-09":
        at_least("consecutive_increases", "spend_increase_guard.max_consecutive_increases", "consecutive_increases",
                 strict=True)
        at_least("cumulative_increase_pct", "spend_increase_guard.max_cumulative_increase_pct",
                 "cumulative_increase", strict=True)
        if p.get("spend_increase_guard.require_independent_model_confirmation") and (
            signals.get("independent_model_confirmed") is False
        ):
            reasons.append("independent_model_unconfirmed")
    elif code == "CB-10":
        kind = signals.get("event_kind", "web")
        if kind == "crm_lead":
            below("internal_match_key_pct", "signal_quality.internal_match_key_min_pct", "internal_match_key")
        else:
            below("emq", "signal_quality.emq_min_for_scale", "emq")
            below("event_coverage_pct", "signal_quality.coverage_min_for_scale_pct", "event_coverage")
    elif code == "CB-11":
        at_least("consecutive_worsening", "write_lock.consecutive_worsening_changes", "consecutive_worsening")
    return BreakerVerdict(code, bool(reasons), tuple(reasons), tuple(skipped))


# ---------------------------------------------------------------------------
# Transitions
# ---------------------------------------------------------------------------


def _require_uuid(name: str, value: str | None) -> str:
    text = (value or "").strip().lower()
    if not _UUID.fullmatch(text):
        raise BreakerError(f"{name}_invalid", f"{name} must be a UUID")
    return text


def _spec(code: str) -> BreakerSpec:
    spec = BREAKER_CATALOG.get(code)
    if spec is None:
        raise BreakerError("unknown_breaker", f"unknown breaker {code!r}")
    return spec


def _resolve_scope(spec: BreakerSpec, scope: str | None, scope_id: str | None) -> tuple[str, str | None]:
    chosen = scope or spec.scopes[0]
    if chosen not in spec.scopes:
        raise BreakerError("scope_invalid", f"{spec.code} does not accept scope {chosen!r}")
    sid = (scope_id or "").strip() or None
    if chosen == SCOPE_TENANT:
        return chosen, None
    if not sid:
        raise BreakerError("scope_id_required", f"{spec.code} scope {chosen} needs scope_id")
    return chosen, sid


def _load_or_new(store: CircuitBreakerStore, tenant: str, spec: BreakerSpec, scope: str, sid: str | None) -> BreakerRow:
    existing = store.get_breaker(tenant, scope=scope, scope_id=sid, breaker_code=spec.code)
    if existing is not None:
        return existing
    return BreakerRow(id=str(uuid.uuid4()), tenant_id=tenant, scope=scope, scope_id=sid, breaker_code=spec.code)


def _with_history(meta: Mapping[str, Any], entry: Mapping[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(dict(meta))
    history = list(out.get("history") or [])
    history.append(dict(entry))
    out["history"] = history[-HISTORY_LIMIT:]
    return out


def _audit(
    action: str, actor: str, before: BreakerRow | None, after: BreakerRow, audit_sink: AuditSink | None, **extra: Any
) -> None:
    record_audit(
        AuditEvent(
            action=action,
            actor=actor,
            object_ref=after.id,
            tenant_id=after.tenant_id,
            before=None if before is None else {"state": before.state, "breaker_code": before.breaker_code},
            after={
                "breaker_code": after.breaker_code,
                "scope": after.scope,
                "scope_id": after.scope_id,
                "state": after.state,
                "reason": after.reason,
                **extra,
            },
        ),
        audit_sink,
    )


def open_breaker(
    store: CircuitBreakerStore,
    *,
    tenant_id: str,
    code: str,
    reason: str,
    actor: str = "system",
    scope: str | None = None,
    scope_id: str | None = None,
    signals: Mapping[str, Any] | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> tuple[BreakerRow, bool]:
    """Open (or re-open from half_open). Returns (row, changed); an already open breaker is left as is."""
    if not breakers_enabled(environ):
        raise BreakerDisabled()
    spec = _spec(code)
    tenant = _require_uuid("tenant_id", tenant_id)
    reason_clean = (reason or "").strip()
    if not reason_clean:
        raise BreakerError("reason_required", "reason is required to open a breaker")
    scope_name, sid = _resolve_scope(spec, scope, scope_id)
    moment = as_utc("now", now) if now is not None else as_utc("clock", store.now())
    current = _load_or_new(store, tenant, spec, scope_name, sid)
    if current.state == STATE_OPEN:
        return current, False
    meta = _with_history(
        current.meta,
        {"to": STATE_OPEN, "from": current.state, "at": moment.isoformat(), "actor": actor, "reason": reason_clean},
    )
    meta["opened_by"] = actor
    if signals:
        meta["signals"] = json.loads(json.dumps(dict(signals), default=str))
    meta.pop("half_open_at", None)
    updated = store.upsert_breaker(
        replace(current, state=STATE_OPEN, opened_at=moment, reason=reason_clean, meta=meta, updated_at=moment)
    )
    _audit("circuit_breaker.opened", actor, current if current.created_at else None, updated, audit_sink,
           reopened_from_half_open=current.state == STATE_HALF_OPEN)
    return updated, True


def try_half_open(
    store: CircuitBreakerStore,
    *,
    tenant_id: str,
    code: str,
    actor: str = "system",
    scope: str | None = None,
    scope_id: str | None = None,
    params: Mapping[str, Any] | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> BreakerRow:
    """open -> half_open for CB-01 (after half_open_after_minutes) and CB-02 (proposal: same wait)."""
    if not breakers_enabled(environ):
        raise BreakerDisabled()
    spec = _spec(code)
    if code not in HALF_OPEN_CODES:
        raise BreakerError("half_open_not_allowed", f"{code} has no half-open rule")
    tenant = _require_uuid("tenant_id", tenant_id)
    scope_name, sid = _resolve_scope(spec, scope, scope_id)
    moment = as_utc("now", now) if now is not None else as_utc("clock", store.now())
    current = store.get_breaker(tenant, scope=scope_name, scope_id=sid, breaker_code=code)
    if current is None or current.state != STATE_OPEN:
        raise BreakerError("not_open", f"{code} is not open")
    wait = breaker_params(params)["circuit_breaker.meta_errors_ad_account.half_open_after_minutes"]
    if current.opened_at is not None and moment < as_utc("opened_at", current.opened_at) + timedelta(minutes=wait):
        raise BreakerError("half_open_too_early", f"{code} may half-open {wait} minutes after opening")
    meta = _with_history(current.meta, {"to": STATE_HALF_OPEN, "from": STATE_OPEN, "at": moment.isoformat(), "actor": actor})
    meta["half_open_at"] = moment.isoformat()
    updated = store.upsert_breaker(replace(current, state=STATE_HALF_OPEN, meta=meta, updated_at=moment))
    _audit("circuit_breaker.half_open", actor, current, updated, audit_sink)
    return updated


def finish_half_open(
    store: CircuitBreakerStore,
    *,
    tenant_id: str,
    code: str,
    read_ok: bool,
    write_ok: bool,
    actor: str = "system",
    scope: str | None = None,
    scope_id: str | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> BreakerRow:
    """Resolve the half-open trial (1 read + 1 small safe write): both fine -> closed, else open again."""
    if not breakers_enabled(environ):
        raise BreakerDisabled()
    spec = _spec(code)
    tenant = _require_uuid("tenant_id", tenant_id)
    scope_name, sid = _resolve_scope(spec, scope, scope_id)
    current = store.get_breaker(tenant, scope=scope_name, scope_id=sid, breaker_code=code)
    if current is None or current.state != STATE_HALF_OPEN:
        raise BreakerError("not_half_open", f"{code} is not half-open")
    if read_ok and write_ok:
        return _close(store, current, actor=actor, reason="half_open_trial_ok", now=now, audit_sink=audit_sink)
    row, _ = open_breaker(
        store,
        tenant_id=tenant,
        code=code,
        reason="half_open_trial_failed",
        actor=actor,
        scope=scope_name,
        scope_id=sid,
        signals={"read_ok": read_ok, "write_ok": write_ok},
        now=now,
        environ=environ,
        audit_sink=audit_sink,
    )
    return row


def _close(
    store: CircuitBreakerStore,
    current: BreakerRow,
    *,
    actor: str,
    reason: str,
    now: datetime | None,
    audit_sink: AuditSink | None,
    actor_role: str | None = None,
) -> BreakerRow:
    moment = as_utc("now", now) if now is not None else as_utc("clock", store.now())
    meta = _with_history(
        current.meta,
        {"to": STATE_CLOSED, "from": current.state, "at": moment.isoformat(), "actor": actor, "reason": reason},
    )
    meta.update({"closed_at": moment.isoformat(), "closed_by": actor, "close_reason": reason})
    if actor_role:
        meta["closed_by_role"] = actor_role
    for key in ("half_open_at", "consecutive_errors", "outcomes"):
        meta.pop(key, None)
    updated = store.upsert_breaker(replace(current, state=STATE_CLOSED, meta=meta, updated_at=moment))
    _audit("circuit_breaker.closed", actor, current, updated, audit_sink, close_reason=reason)
    return updated


def close_breaker(
    store: CircuitBreakerStore,
    *,
    tenant_id: str,
    code: str,
    signals: Mapping[str, Any],
    actor: str = "system",
    scope: str | None = None,
    scope_id: str | None = None,
    params: Mapping[str, Any] | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> BreakerRow:
    """Close on evidence for breakers whose spec closing rule is signal based: CB-03 (N normal rounds),
    CB-04 (hot sync back), CB-06 (new period), CB-10 (recover_days consecutive days above threshold).
    Breakers that need a person go through manual_reset."""
    if not breakers_enabled(environ):
        raise BreakerDisabled()
    spec = _spec(code)
    if code not in SIGNAL_CLOSE_CODES:
        raise BreakerError("close_requires_human", f"{code} closes via {spec.close_mode}")
    tenant = _require_uuid("tenant_id", tenant_id)
    scope_name, sid = _resolve_scope(spec, scope, scope_id)
    current = store.get_breaker(tenant, scope=scope_name, scope_id=sid, breaker_code=code)
    if current is None or current.state == STATE_CLOSED:
        raise BreakerError("not_open", f"{code} is not open")
    p = breaker_params(params)
    if code == "CB-03":
        needed = p["circuit_breaker.metric_extreme.normal_rounds_to_close"]
        if needed is None:
            raise BreakerError("threshold_unset", "CB-03 N rounds is not set; a person must confirm")
        ok = (_num(signals, "normal_rounds") or 0) >= needed
    elif code == "CB-04":
        ok = bool(signals.get("hot_sync_ok"))
    elif code == "CB-06":
        ok = bool(signals.get("new_period"))
    else:
        ok = (_num(signals, "days_above_threshold") or 0) >= p["signal_quality.recover_days"]
    if not ok:
        raise BreakerError("close_condition_not_met", f"{code} closing condition not met")
    return _close(store, current, actor=actor, reason="signal_recovered", now=now, audit_sink=audit_sink)


def manual_reset(
    store: CircuitBreakerStore,
    *,
    tenant_id: str,
    code: str,
    actor: str,
    reason: str,
    actor_role: str,
    scope: str | None = None,
    scope_id: str | None = None,
    signals: Mapping[str, Any] | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> BreakerRow:
    """Close by a person. actor and reason are mandatory. Admin-only breakers (CB-02, CB-05, CB-06,
    CB-11) need actor_role='admin'; CB-08 also needs account_status ACTIVE in `signals`.
    CB-01, CB-04 and CB-10 have no manual close in the spec. RBAC enforcement proper is D6/D13."""
    if not breakers_enabled(environ):
        raise BreakerDisabled()
    spec = _spec(code)
    actor_clean = (actor or "").strip()
    if not actor_clean:
        raise BreakerError("actor_required", "actor is required")
    reason_clean = (reason or "").strip()
    if not reason_clean:
        raise BreakerError("reason_required", "reason is required")
    role = (actor_role or "").strip().lower()
    if role not in HUMAN_ROLES:
        raise BreakerError("human_required", "manual reset needs a human role")
    if code not in MANUAL_RESET_CODES:
        raise BreakerError("manual_reset_not_allowed", f"{code} closes via {spec.close_mode}")
    if spec.admin_only and role != "admin":
        raise BreakerError("admin_required", f"{code} can only be reset by an Admin")
    if code == "CB-08":
        status = str((signals or {}).get("account_status") or "").upper()
        if status != "ACTIVE":
            raise BreakerError("account_not_active", "CB-08 closes only when account_status is ACTIVE")
    tenant = _require_uuid("tenant_id", tenant_id)
    scope_name, sid = _resolve_scope(spec, scope, scope_id)
    current = store.get_breaker(tenant, scope=scope_name, scope_id=sid, breaker_code=code)
    if current is None or current.state == STATE_CLOSED:
        raise BreakerError("not_open", f"{code} is not open")
    return _close(store, current, actor=actor_clean, reason=reason_clean, now=now, audit_sink=audit_sink,
                  actor_role=role)


def record_write_outcome(
    store: CircuitBreakerStore,
    *,
    tenant_id: str,
    ad_account_id: str,
    ok: bool,
    error_code: str | None = None,
    server_error: bool = False,
    now: datetime | None = None,
    params: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
    audit_sink: AuditSink | None = None,
) -> OutcomeResult:
    """Feed one Meta write result into CB-01 (per ad account) and CB-02 (per tenant, see module note).
    Keeps a 15-minute outcome window and the consecutive error count in the CB-01 row meta (proposal).
    Read-modify-write: callers must serialise per ad account (the D7 executor does)."""
    if not breakers_enabled(environ):
        return OutcomeResult(recorded=False)
    tenant = _require_uuid("tenant_id", tenant_id)
    account = (ad_account_id or "").strip()
    if not account:
        raise BreakerError("ad_account_id_required", "ad_account_id is required")
    p = breaker_params(params)
    moment = as_utc("now", now) if now is not None else as_utc("clock", store.now())
    window_start = moment - timedelta(minutes=15)
    spec01 = BREAKER_CATALOG["CB-01"]
    row = _load_or_new(store, tenant, spec01, SCOPE_AD_ACCOUNT, account)
    meta = copy.deepcopy(dict(row.meta))
    outcomes = [
        o for o in (meta.get("outcomes") or []) if datetime.fromisoformat(str(o[0])) >= window_start
    ]
    outcomes.append([moment.isoformat(), bool(ok), error_code])
    meta["outcomes"] = outcomes
    meta["consecutive_errors"] = 0 if ok else int(meta.get("consecutive_errors") or 0) + 1
    row = store.upsert_breaker(replace(row, meta=meta, updated_at=moment))

    opened: list[str] = []
    if row.state == STATE_CLOSED:
        verdict = evaluate_breaker(
            "CB-01",
            {
                "auth_error": error_code == "E_AUTH",
                "consecutive_write_errors": meta["consecutive_errors"],
                "writes_15m": len(outcomes),
                "write_errors_15m": sum(1 for o in outcomes if not o[1]),
            },
            params=p,
        )
        if verdict.open:
            row, changed = open_breaker(
                store,
                tenant_id=tenant,
                code="CB-01",
                reason=",".join(verdict.reasons),
                scope_id=account,
                signals={"reasons": list(verdict.reasons), "error_code": error_code},
                now=moment,
                environ=environ,
                audit_sink=audit_sink,
            )
            if changed:
                opened.append("CB-01")

    spec02 = BREAKER_CATALOG["CB-02"]
    global_row = store.get_breaker(tenant, scope=SCOPE_TENANT, scope_id=None, breaker_code="CB-02")
    server_errors = 0
    if server_error or global_row is not None:
        g = global_row or _load_or_new(store, tenant, spec02, SCOPE_TENANT, None)
        gmeta = copy.deepcopy(dict(g.meta))
        stamps = [s for s in (gmeta.get("server_errors") or []) if datetime.fromisoformat(str(s)) >= window_start]
        if server_error:
            stamps.append(moment.isoformat())
            gmeta["server_errors"] = stamps
            global_row = store.upsert_breaker(replace(g, meta=gmeta, updated_at=moment))
        server_errors = len(stamps)
    if global_row is None or global_row.state == STATE_CLOSED:
        open_accounts = sum(
            1
            for r in store.list_breakers(tenant)
            if r.breaker_code == "CB-01"
            and r.state in (STATE_OPEN, STATE_HALF_OPEN)
            and r.opened_at is not None
            and as_utc("opened_at", r.opened_at) >= window_start
        )
        verdict02 = evaluate_breaker(
            "CB-02", {"ad_accounts_open_15m": open_accounts, "server_errors_15m": server_errors}, params=p
        )
        if verdict02.open:
            _, changed = open_breaker(
                store,
                tenant_id=tenant,
                code="CB-02",
                reason=",".join(verdict02.reasons),
                signals={"ad_accounts_open_15m": open_accounts, "server_errors_15m": server_errors},
                now=moment,
                environ=environ,
                audit_sink=audit_sink,
            )
            if changed:
                opened.append("CB-02")
    return OutcomeResult(recorded=True, opened=tuple(opened), row=row)


# ---------------------------------------------------------------------------
# Evaluation for writes
# ---------------------------------------------------------------------------


def _coerce_context(ctx: BreakerContext | Mapping[str, Any]) -> BreakerContext:
    if isinstance(ctx, BreakerContext):
        return ctx

    def text(key: str) -> str | None:
        value = ctx.get(key)
        return str(value).strip() if value not in (None, "") else None

    raw_ids = ctx.get("object_ids") or ()
    ids = tuple(str(x).strip() for x in raw_ids if str(x).strip()) if isinstance(raw_ids, (list, tuple, set, frozenset)) else ()
    return BreakerContext(
        tenant_id=text("tenant_id"),
        ad_account_id=text("ad_account_id"),
        object_id=text("object_id"),
        object_ids=ids,
        campaign_id=text("campaign_id"),
        action=text("action") or text("change_type") or text("code"),
        source=text("source") or "agent",
        is_protective=bool(ctx.get("is_protective")),
        half_open_trial=bool(ctx.get("half_open_trial")),
    )


def policy_code(action: str | None) -> str:
    raw = (action or "").strip()
    return CR_ACTION_TO_POLICY_CODE.get(raw, raw)


def _row_matches(row: BreakerRow, ctx: BreakerContext) -> bool:
    if row.scope == SCOPE_TENANT:
        return True
    if row.scope == SCOPE_AD_ACCOUNT:
        return bool(row.scope_id) and row.scope_id == ctx.ad_account_id
    if row.scope == SCOPE_OBJECT:
        objs = {o for o in (ctx.object_id, ctx.campaign_id, *ctx.object_ids) if o}
        return bool(row.scope_id) and row.scope_id in objs
    return False


def _row_impact(spec: BreakerSpec, row: BreakerRow, ctx: BreakerContext) -> str | None:
    """'block' | 'approve' | 'signal' | None for one active breaker row against one write."""
    code = policy_code(ctx.action)
    protective = ctx.is_protective or code in PROTECTIVE_CODES
    effect = spec.effect
    if effect == EFFECT_BLOCK_ALL_WRITES:
        if row.state == STATE_HALF_OPEN and ctx.half_open_trial and spec.code in HALF_OPEN_CODES:
            return None
        return "block"
    if effect in (EFFECT_BLOCK_OPTIMIZATION, EFFECT_BLOCK_SPEND_INCREASE):
        watched = OPTIMIZATION_CODES if effect == EFFECT_BLOCK_OPTIMIZATION else SPEND_INCREASE_CODES
        if protective or code not in watched:
            return None
        if spec.code == "CB-09" and ctx.source not in AGENT_SOURCES:
            return "approve"
        return "block"
    if effect == EFFECT_BLOCK_AD_CONTENT:
        return "block" if code in AD_CONTENT_CODES else None
    if effect == EFFECT_DOWNGRADE_L0:
        return "block" if ctx.source in AGENT_SOURCES else None
    if effect == EFFECT_DOWNGRADE_L1:
        return "approve" if ctx.source in AGENT_SOURCES else None
    if effect == EFFECT_LLM_OFF:
        return "signal"
    return None


def _strongest(effects: Iterable[str]) -> str | None:
    found = set(effects)
    for effect in EFFECT_ORDER:
        if effect in found:
            return effect
    return None


def evaluate_breakers(
    ctx: BreakerContext | Mapping[str, Any],
    *,
    store: CircuitBreakerStore | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
) -> BreakerDecision:
    """Which open/half-open breakers stop this write. Flag OFF: blocked=False without reading `store`."""
    del now
    if not breakers_enabled(environ):
        return BreakerDecision(blocked=False, detail={"enabled": False})
    parsed = _coerce_context(ctx)
    if store is None:
        return BreakerDecision(blocked=True, reason_code=E_BREAKER_STATE_UNKNOWN, detail={"error": "missing_store"})
    if not parsed.tenant_id or not _UUID.fullmatch(parsed.tenant_id):
        return BreakerDecision(blocked=True, reason_code=E_BREAKER_STATE_UNKNOWN, detail={"error": "tenant_id_required"})
    try:
        rows = store.list_breakers(parsed.tenant_id.lower())
    except Exception as exc:
        return BreakerDecision(blocked=True, reason_code=E_BREAKER_STATE_UNKNOWN, detail={"error": type(exc).__name__})

    blocking: list[tuple[str, str]] = []
    approving: list[tuple[str, str]] = []
    llm_off = False
    downgrade: str | None = None
    for row in rows:
        if row.state not in (STATE_OPEN, STATE_HALF_OPEN) or not _row_matches(row, parsed):
            continue
        spec = BREAKER_CATALOG.get(row.breaker_code)
        if spec is None:
            continue
        if spec.effect == EFFECT_DOWNGRADE_L0:
            downgrade = "L0"
        elif spec.effect == EFFECT_DOWNGRADE_L1 and downgrade is None:
            downgrade = "L1"
        impact = _row_impact(spec, row, parsed)
        if impact == "block":
            blocking.append((row.breaker_code, spec.effect))
        elif impact == "approve":
            approving.append((row.breaker_code, spec.effect))
        elif impact == "signal":
            llm_off = True

    if blocking:
        codes = tuple(sorted({c for c, _ in blocking}))
        return BreakerDecision(
            blocked=True,
            breaker_codes=codes,
            effect=_strongest(e for _, e in blocking),
            reason_code=E_BREAKER_OPEN,
            require_approval=bool(approving),
            approval_codes=tuple(sorted({c for c, _ in approving})),
            downgrade=downgrade,
            llm_off=llm_off,
        )
    return BreakerDecision(
        blocked=False,
        breaker_codes=(),
        effect=_strongest(e for _, e in approving),
        reason_code=E_BREAKER_OPEN if approving else None,
        require_approval=bool(approving),
        approval_codes=tuple(sorted({c for c, _ in approving})),
        downgrade=downgrade,
        llm_off=llm_off,
    )


def _context_for_cr(cr: CandidateCR) -> BreakerContext:
    return BreakerContext(
        tenant_id=cr.tenant_id,
        ad_account_id=cr.ad_account_id,
        object_id=cr.external_object_id,
        object_ids=cr.object_ids,
        campaign_id=parent_campaign_of(cr),
        action=(cr.diff.get("code") if isinstance(cr.diff, Mapping) and cr.diff.get("code") else cr.action),
        source=cr.source or "agent",
    )


def hold_crs_for_breaker(
    cr_lister: CandidateLister,
    cr_repo: ChangeRequestRepository,
    *,
    row: BreakerRow,
    actor: str = "system",
    environ: Mapping[str, str] | None = None,
) -> tuple[str, ...]:
    """Move APPROVED/SCHEDULED/QUEUED CRs that the open breaker blocks to ON_HOLD with reason
    'breaker:<code>' (APPROVED goes through SCHEDULED, as in D3). Only runs when called explicitly."""
    if not breakers_enabled(environ):
        raise BreakerDisabled()
    if row.state not in (STATE_OPEN, STATE_HALF_OPEN):
        raise BreakerError("not_open", f"{row.breaker_code} is not open")
    spec = _spec(row.breaker_code)
    cr_env = {**(os.environ if environ is None else environ), CR_CORE_FLAG: "1"}
    token = int(as_utc("opened_at", row.opened_at).timestamp()) if row.opened_at else 0
    held: list[str] = []
    for cr in cr_lister.list_crs_in_states(cr_repo, row.tenant_id, HOLDABLE_STATES):
        ctx = _context_for_cr(cr)
        if not _row_matches(row, ctx) or _row_impact(spec, row, ctx) != "block":
            continue
        if hold_candidate_cr(
            cr_repo,
            cr=cr,
            key_prefix=f"cb:{row.id}:{token}",
            reason=f"breaker:{row.breaker_code}",
            actor=actor,
            cr_environ=cr_env,
        ):
            held.append(cr.id)
    return tuple(held)


# ---------------------------------------------------------------------------
# Stores
# ---------------------------------------------------------------------------


@dataclass
class InMemoryCircuitBreakerStore:
    rows: dict[tuple[str, str, str, str], BreakerRow] = field(default_factory=dict)
    clock: Clock = utc_now

    def now(self) -> datetime:
        return as_utc("clock", self.clock())

    def list_breakers(self, tenant_id: str, *, include_closed: bool = False) -> list[BreakerRow]:
        t = tenant_id.lower()
        return [
            r
            for key, r in sorted(self.rows.items())
            if key[0] == t and (include_closed or r.state != STATE_CLOSED)
        ]

    def get_breaker(
        self, tenant_id: str, *, scope: str, scope_id: str | None, breaker_code: str
    ) -> BreakerRow | None:
        return self.rows.get((tenant_id.lower(), scope, scope_id or "", breaker_code))

    def upsert_breaker(self, row: BreakerRow) -> BreakerRow:
        if row.breaker_code not in BREAKER_CATALOG or row.state not in STATES:
            raise BreakerError("check_violation", "breaker_code/state rejected")
        key = (row.tenant_id.lower(), row.scope, row.scope_id or "", row.breaker_code)
        moment = self.now()
        existing = self.rows.get(key)
        stored = replace(
            row,
            id=existing.id if existing else row.id,
            meta=copy.deepcopy(dict(row.meta)),
            created_at=existing.created_at if existing else moment,
            updated_at=row.updated_at or moment,
        )
        self.rows[key] = stored
        return stored


BREAKER_COLUMNS = (
    "id::text, tenant_id::text, scope, scope_id, breaker_code, state, opened_at, reason, meta, created_at, updated_at"
)

LIST_BREAKERS_SQL = f"""
SELECT {BREAKER_COLUMNS}
FROM meta_circuit_breakers
WHERE tenant_id = %(tenant_id)s AND (%(include_closed)s OR state <> 'closed')
ORDER BY breaker_code, scope, COALESCE(scope_id, '')
"""

GET_BREAKER_SQL = f"""
SELECT {BREAKER_COLUMNS}
FROM meta_circuit_breakers
WHERE tenant_id = %(tenant_id)s AND scope = %(scope)s
  AND COALESCE(scope_id, '') = COALESCE(%(scope_id)s, '') AND breaker_code = %(breaker_code)s
"""

UPSERT_BREAKER_SQL = f"""
INSERT INTO meta_circuit_breakers (id, tenant_id, scope, scope_id, breaker_code, state, opened_at, reason, meta,
                                   created_at, updated_at)
VALUES (%(id)s, %(tenant_id)s, %(scope)s, %(scope_id)s, %(breaker_code)s, %(state)s, %(opened_at)s, %(reason)s,
        %(meta)s::jsonb, %(now)s, %(updated_at)s)
ON CONFLICT (tenant_id, scope, COALESCE(scope_id, ''), breaker_code) DO UPDATE
SET state = EXCLUDED.state,
    opened_at = EXCLUDED.opened_at,
    reason = EXCLUDED.reason,
    meta = EXCLUDED.meta,
    updated_at = EXCLUDED.updated_at
WHERE meta_circuit_breakers.tenant_id = EXCLUDED.tenant_id
RETURNING {BREAKER_COLUMNS}
"""


def _row_from_tuple(r: Sequence[Any]) -> BreakerRow:
    meta = r[8]
    if isinstance(meta, str):
        meta = json.loads(meta)
    return BreakerRow(
        id=str(r[0]),
        tenant_id=str(r[1]),
        scope=str(r[2]),
        scope_id=r[3],
        breaker_code=str(r[4]),
        state=str(r[5]),
        opened_at=r[6],
        reason=r[7],
        meta=dict(meta or {}),
        created_at=r[9],
        updated_at=r[10],
    )


class PostgresCircuitBreakerStore:
    """meta_circuit_breakers under strict tenant RLS; every statement also filters tenant_id.
    `connect` is the application role (NOSUPERUSER, NOBYPASSRLS)."""

    def __init__(self, connect: Callable[[], Any], *, clock: Clock = utc_now) -> None:
        self._connect = connect
        self._clock = clock

    def now(self) -> datetime:
        return as_utc("clock", self._clock())

    def list_breakers(self, tenant_id: str, *, include_closed: bool = False) -> list[BreakerRow]:
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(LIST_BREAKERS_SQL, {"tenant_id": tenant_id, "include_closed": include_closed})
            return [_row_from_tuple(r) for r in cur.fetchall()]

    def get_breaker(
        self, tenant_id: str, *, scope: str, scope_id: str | None, breaker_code: str
    ) -> BreakerRow | None:
        with tenant_transaction(self._connect, tenant_id) as cur:
            cur.execute(
                GET_BREAKER_SQL,
                {"tenant_id": tenant_id, "scope": scope, "scope_id": scope_id, "breaker_code": breaker_code},
            )
            row = cur.fetchone()
        return _row_from_tuple(row) if row else None

    def upsert_breaker(self, row: BreakerRow) -> BreakerRow:
        moment = self.now()
        params = {
            "id": row.id,
            "tenant_id": row.tenant_id,
            "scope": row.scope,
            "scope_id": row.scope_id,
            "breaker_code": row.breaker_code,
            "state": row.state,
            "opened_at": row.opened_at,
            "reason": row.reason,
            "meta": json.dumps(dict(row.meta), sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str),
            "now": moment,
            "updated_at": row.updated_at or moment,
        }
        with tenant_transaction(self._connect, row.tenant_id) as cur:
            cur.execute(UPSERT_BREAKER_SQL, params)
            return _row_from_tuple(cur.fetchone())
