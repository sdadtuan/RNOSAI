"""Policy defaults for GĐ2, copied from the plan (spec Phụ lục A and cited FR).

Unset keys stay None. This module does not fill a number the spec left blank,
and it does not read the environment. "mặc định đề xuất, cần duyệt" means the
spec marked the value MĐ and an owner still has to approve it.
"""
from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

# D2. A tenant may set a lower cap. Nothing may raise this.
PLATFORM_AUTO_CAP_PCT = 10


def basis_points(value: Any) -> int:
    """Hundredths of a percent. 10.01% is 1001, so it does not collapse to 10."""
    return int((Decimal(str(value)) * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))

STATUS_MD = "mặc định đề xuất, cần duyệt"
STATUS_DECIDED = "đã chốt"
STATUS_UNSET = "null"
STATUS_THIRD_PARTY = "nguồn bên thứ ba"


@dataclass(frozen=True)
class PolicyParam:
    key: str
    value: Any
    source: str
    status: str


def _row(key: str, value: Any, source: str, status: str) -> PolicyParam:
    if status == STATUS_UNSET and value is not None:
        raise ValueError(f"{key} is unset in the spec and must stay null")
    return PolicyParam(key=key, value=value, source=source, status=status)


# Order follows docs/ke-hoach-meta-agent-gd2-v1.md mục 11.
POLICY_DEFAULTS: tuple[PolicyParam, ...] = (
    _row("autonomy.max_level", "L1", "Phụ lục A, 9.1", STATUS_DECIDED),
    _row("risk.budget.auto_max_increase_pct", 10, "4.9.2, Phụ lục A, D2", STATUS_DECIDED),
    _row("risk.budget.auto_max_decrease_pct", 10, "4.9.2, Phụ lục A, D2", STATUS_DECIDED),
    _row("risk.budget.r2_max_increase_pct", 20, "4.9.2, Phụ lục A", STATUS_MD),
    _row("risk.budget.r2_max_decrease_pct", 50, "4.9.2, Phụ lục A", STATUS_MD),
    _row("risk.budget.max_abs_change_per_day", None, "Phụ lục A", STATUS_UNSET),
    _row("risk.max_objects_per_request", 10, "Phụ lục A", STATUS_MD),
    _row("risk.approval_sla_hours", {"R2": 4, "R3": 24, "R4": 24}, "Phụ lục A", STATUS_MD),
    _row(
        "velocity.min_hours_between_edits",
        {"budget": 24, "status": 0, "targeting": 72},
        "Phụ lục A",
        STATUS_MD,
    ),
    _row("velocity.max_budget_shift_pct_per_day", 30, "Phụ lục A", STATUS_MD),
    _row("velocity.meta_min_seconds_between_edits", 30, "Phụ lục A, 4.9.5", STATUS_MD),
    _row("velocity.max_agent_crs_per_day_per_ad_account", 10, "Phụ lục A, 4.9.5", STATUS_MD),
    _row("velocity.manual_edit_yield_hours", 24, "Phụ lục A, FR-7.19", STATUS_MD),
    _row("velocity.human_undo_lock_days", 7, "Phụ lục A, FR-7.23", STATUS_MD),
    _row("blackout.windows_ad_account_tz", "00:00-06:00", "Phụ lục A", STATUS_MD),
    _row(
        "data_freshness.max_age_minutes_by_action",
        {"protect": 30, "budget": 30, "structure_creative": 1440},
        "FR-9.28",
        STATUS_MD,
    ),
    _row("recommendation.expires_hours", 24, "FR-6.9", STATUS_MD),
    _row("recommendation.min_data", None, "FR-6.4", STATUS_UNSET),
    _row("confidence.sample_thresholds", None, "FR-6.11", STATUS_UNSET),
    _row("causality.min_confidence_for_auto", "medium", "Phụ lục A", STATUS_MD),
    _row("PB-02.spend_multiple_of_target_cpl", 2, "Phụ lục A", STATUS_MD),
    _row("PB-02.min_hours_since_start", 24, "Phụ lục A", STATUS_MD),
    _row("PB-02.skip_last_active_adset", True, "4.6.4, Phụ lục A", STATUS_MD),
    _row("pause.cpl_multiple_m", None, "4.6.4", STATUS_UNSET),
    _row("PB-03.fatigue_score_threshold", 70, "Phụ lục A", STATUS_MD),
    _row("PB-03.frequency_7d", 3.0, "4.6.2, Phụ lục A", STATUS_MD),
    _row("PB-03.frequency_7d_warm", None, "4.6.2, Phụ lục A", STATUS_UNSET),
    _row("PB-03.ctr_drop_from_peak_pct", 25, "4.6.2", STATUS_THIRD_PARTY),
    _row("PB-03.recent_ctr_window_days", None, "4.6.2 không nêu số ngày cửa sổ CTR gần nhất", STATUS_UNSET),
    _row("PB-03.min_impressions", 5000, "Phụ lục A", STATUS_MD),
    _row("PB-03.weights", None, "4.6.2", STATUS_UNSET),
    _row("PB-04.min_results_per_adset", 5, "Phụ lục A", STATUS_MD),
    _row("PB-04.min_gap_pct", None, "4.6.3, PB-04 không nêu số cho chênh lệch hiệu quả đủ lớn", STATUS_UNSET),
    _row("PB-13.auto_pause", False, "Phụ lục A, FR-9.30", STATUS_MD),
    _row("PB-13.min_results", None, "PB-13 không nêu số kết quả tối thiểu mỗi lần kiểm", STATUS_UNSET),
    _row("PB-13.min_spend", None, "PB-13 không nêu số chi tiêu tối thiểu mỗi lần kiểm", STATUS_UNSET),
    _row("PB-14.enabled", False, "Phụ lục A", STATUS_MD),
    _row("PB-14.stable_criteria", None, "PB-14 không nêu tiêu chí đối tượng tốt ổn định", STATUS_UNSET),
    _row("allocation.max_step_pct", 10, "Phụ lục A, D2", STATUS_DECIDED),
    _row("allocation.pacing_alert_pct", None, "FR-6.28", STATUS_UNSET),
    _row("allocation.lift_max_age_days", None, "FR-6.27", STATUS_UNSET),
    _row("learning.budget_change_significant_pct", 20, "4.7.7", STATUS_THIRD_PARTY),
    _row("learning.cooldown_days_after_significant_edit", 7, "Phụ lục A", STATUS_MD),
    _row("learning.limited_alert_days", 7, "Phụ lục A", STATUS_MD),
    _row("learning.meta_exit_events_per_week_reference", 50, "4.7.7, Phụ lục E", STATUS_MD),
    _row("change_batching.max_batches_per_week", 2, "Phụ lục A", STATUS_MD),
    _row("change_batching.preferred_days", ("TUE", "FRI"), "Phụ lục A", STATUS_MD),
    _row("change_batching.window_days", 7, "Phụ lục A", STATUS_MD),
    _row("change_batching.max_creative_batches_per_window", 1, "FR-6.10", STATUS_MD),
    _row("change_batching.preferred_hour", None, "FR-7.27 không nêu giờ trong ngày", STATUS_UNSET),
    _row("creative_bandit.max_new_ads_per_batch", None, "FR-6.22", STATUS_UNSET),
    _row("creative_bandit.max_explore_share", None, "FR-6.22", STATUS_UNSET),
    _row("scaling.max_step_pct", 10, "Phụ lục A, D2", STATUS_DECIDED),
    _row("scaling.min_days_between_steps", 3, "Phụ lục A", STATUS_MD),
    _row("consecutive_breach.threshold_pct", 30, "Phụ lục A, PB-13", STATUS_MD),
    _row("consecutive_breach.checks", 2, "Phụ lục A, PB-13", STATUS_THIRD_PARTY),
    _row("structure.min_ads_per_adset", 3, "Phụ lục A", STATUS_MD),
    _row("structure.max_adsets_per_campaign_same_goal", None, "Phụ lục A", STATUS_UNSET),
    _row("structure.min_weekly_results_per_adset_target", 50, "Phụ lục A", STATUS_MD),
    _row("spend_increase_guard.max_consecutive_increases", 3, "Phụ lục A, CB-09", STATUS_MD),
    _row("spend_increase_guard.window_days", 14, "Phụ lục A, CB-09", STATUS_MD),
    _row("spend_increase_guard.max_cumulative_increase_pct", 30, "Phụ lục A, CB-09", STATUS_MD),
    _row("spend_increase_guard.require_independent_model_confirmation", True, "Phụ lục A, CB-09", STATUS_MD),
    _row("independent_model.method", None, "FR-6.12", STATUS_UNSET),
    _row("independent_model.divergence", None, "FR-6.12", STATUS_UNSET),
    _row("preflight.landing_timeout_seconds", 10, "Phụ lục A", STATUS_MD),
    _row("preflight.landing_keyword_match_min_pct", 30, "Phụ lục A", STATUS_MD),
    _row("preflight.new_rule_default_verdict", "WARN", "Phụ lục A", STATUS_MD),
    _row("preflight.banned_terms", None, "FR-10.10", STATUS_UNSET),
    _row("preflight.probe_max_age_minutes", None, "FR-10.13 không nêu tuổi tối đa của kết quả đo landing", STATUS_UNSET),
    _row("geo.allowed_locations", None, "FR-10.14", STATUS_UNSET),
    _row("audit.extra_thresholds", None, "4.5.2", STATUS_UNSET),
    _row("shadow.match_window_hours", 24, "Phụ lục A", STATUS_MD),
    _row("shadow.min_days", 14, "Phụ lục A", STATUS_MD),
    _row("shadow.min_agreement_rate", None, "Phụ lục A, 9.3", STATUS_UNSET),
    _row("agent_loop.max_minutes", 5, "FR-7.16, NFR-P.2", STATUS_MD),
    _row("trust_score.window_days", 28, "Phụ lục A", STATUS_MD),
    _row("trust_score.min_decisions", 30, "Phụ lục A", STATUS_MD),
    _row("trust_score.min_acceptance_rate", None, "FR-7.34", STATUS_UNSET),
    _row("trust_score.min_improvement_72h_rate", None, "FR-7.34", STATUS_UNSET),
    _row("trust_score.worsen_tolerance_pct", None, "FR-7.34", STATUS_UNSET),
    _row("write_lock.consecutive_worsening_changes", 2, "Phụ lục A, FR-7.36", STATUS_MD),
    _row("write_lock.evaluation_hours", 72, "Phụ lục A, FR-7.36", STATUS_MD),
    _row("write_lock.worsen_threshold_pct", None, "FR-7.37", STATUS_UNSET),
    _row("write_lock.min_results", None, "FR-7.37", STATUS_UNSET),
    _row("backtest.min_history_days", None, "FR-7.41", STATUS_UNSET),
    _row("backtest.min_agreement_rate", None, "FR-7.41", STATUS_UNSET),
    _row("backtest.max_false_positive_rate", None, "FR-7.42", STATUS_UNSET),
    _row("backtest.allow_cap_violations", 0, "Phụ lục A", STATUS_DECIDED),
    _row("backtest.step_minutes", None, "spec không nêu nhịp replay; null thì dùng bucket giờ của vòng agent", STATUS_UNSET),
    _row("backtest.max_steps", None, "spec không nêu trần số bước replay", STATUS_UNSET),
    _row("memory.retention_days", None, "Phụ lục A", STATUS_UNSET),
    _row("memory.learning_scope", "ranking_only", "Phụ lục A", STATUS_DECIDED),
    _row("memory.may_change_policy", False, "Phụ lục A", STATUS_DECIDED),
    _row("memory.cross_tenant_learning", False, "Phụ lục A", STATUS_DECIDED),
    _row("memory.rank_min_feedback", None, "FR-7.45 không nêu cỡ mẫu tối thiểu để xếp hạng", STATUS_UNSET),
    _row("memory.feedback_window_days", None, "FR-7.45 không nêu cửa sổ thời gian của phản hồi", STATUS_UNSET),
    _row(
        "agents.verifier_tolerance",
        {"count": 0, "money": 0, "rate": "display_rounding"},
        "FR-A.6",
        STATUS_MD,
    ),
    _row("agents.model_routing.provider", "anthropic", "owner 15/12/2026", STATUS_DECIDED),
    _row("agents.model_routing.fallback_provider", None, "owner 15/12/2026 chưa chọn", STATUS_UNSET),
    _row("agents.model_routing.light", "claude-haiku-5-5", "owner 15/12/2026", STATUS_DECIDED),
    _row("agents.model_routing.strong", "claude-sonnet-5-5", "owner 15/12/2026", STATUS_DECIDED),
    _row("agents.model_routing.strong_hard", "claude-opus-5-5", "owner 15/12/2026", STATUS_DECIDED),
    _row(
        "llm.strong_hard_risk_tiers",
        ("R3", "R4"),
        "MĐ đề xuất, chờ owner xác nhận",
        STATUS_MD,
    ),
    _row("llm.light_max_context_tokens", 100000, "owner 15/12/2026", STATUS_DECIDED),
    _row(
        "llm.prices",
        {
            "effective_on": "2026-12-15",
            "usd_per_million": {
                "claude-haiku-5-5": {
                    "break_tokens": 100000,
                    "input_le_break": "0.10",
                    "output_le_break": "0.50",
                    "input_gt_break": "0.50",
                    "output_gt_break": "2.50",
                    "cache_read": None,
                    "cache_write": None,
                },
                "claude-sonnet-5-5": {
                    "input": "2",
                    "output": "10",
                    "cache_read": "0.10",
                    "cache_write": None,
                },
                "claude-opus-5-5": {
                    "input": "4",
                    "output": "20",
                    "cache_read": None,
                    "cache_write": None,
                },
            },
        },
        "owner 15/12/2026",
        STATUS_DECIDED,
    ),
    _row("llm.daily_cap_usd", "50", "owner 15/12/2026", STATUS_DECIDED),
    _row("llm.monthly_cap_usd", "1000", "owner 15/12/2026", STATUS_DECIDED),
    _row("llm.tenant_daily_cap_usd", "3", "owner 15/12/2026", STATUS_DECIDED),
    _row("llm.tenant_monthly_cap_usd", "60", "owner 15/12/2026", STATUS_DECIDED),
    _row(
        "agents.role_monthly_cap_usd",
        {
            "admin_tenant": "15",
            "media_buyer": "25",
            "account_manager": "15",
            "approver": "5",
            "client_viewer": "5",
            "client_approver": "5",
        },
        "owner 15/12/2026; admin→admin_tenant, client→client_viewer và client_approver",
        STATUS_DECIDED,
    ),
    _row("llm.task_cap_usd", "0.50", "owner 15/12/2026", STATUS_DECIDED),
    _row("llm.cap_warn_ratio", "0.70", "owner 15/12/2026", STATUS_DECIDED),
    _row("llm.cap_light_only_ratio", "0.90", "owner 15/12/2026", STATUS_DECIDED),
    _row("llm.cap_stop_ratio", "1", "owner 15/12/2026", STATUS_DECIDED),
    _row(
        "llm.cap_timezone",
        "Asia/Ho_Chi_Minh",
        "MĐ đề xuất, chờ owner xác nhận",
        STATUS_MD,
    ),
    _row("llm.image_provider", None, "owner 15/12/2026 chưa chọn", STATUS_UNSET),
    _row("llm.video_provider", None, "owner 15/12/2026 chưa chọn", STATUS_UNSET),
    _row("asset_generation.tenant_daily_cap_usd", None, "FR-17.15", STATUS_UNSET),
    _row("asset_generation.tenant_monthly_cap_usd", None, "FR-17.15", STATUS_UNSET),
    _row("utm.content_holds", "ad_id", "FR-11.3", STATUS_DECIDED),
    _row("utm.term_holds", "adset_id", "FR-11.3", STATUS_DECIDED),
    _row("utm.click_param", None, "FR-11.3 không nêu tên tham số click", STATUS_UNSET),
    _row("utm.client_convention", None, "FR-11.3 chưa có chuẩn UTM riêng theo client", STATUS_UNSET),
    _row("project.source", None, "câu 43, FR-11.13", STATUS_UNSET),
    _row("project.spend_split", None, "câu 43, FR-11.14", STATUS_UNSET),
    _row("chat.retention_days", None, "FR-13.4 không nêu số ngày lưu hội thoại", STATUS_UNSET),
    _row("llm.pii_in_prompt", False, "Phụ lục A", STATUS_DECIDED),
    _row("llm.untrusted_input_tools", "read_only", "Phụ lục A", STATUS_DECIDED),
    _row("llm.fallback", "template", "Phụ lục A", STATUS_DECIDED),
    _row(
        "reporting.narrative_sections",
        ("what_changed", "why", "result", "next_step"),
        "Phụ lục A",
        STATUS_DECIDED,
    ),
    _row("quality.maturity_days", 7, "Phụ lục A", STATUS_MD),
)


def load_policy_defaults() -> tuple[PolicyParam, ...]:
    return POLICY_DEFAULTS


def policy_param(key: str) -> PolicyParam:
    for row in POLICY_DEFAULTS:
        if row.key == key:
            return row
    raise KeyError(key)


def exceeds_platform_auto_cap(requested_pct: float) -> bool:
    """True when a tenant asks to auto-apply more than the D2 ceiling."""
    return requested_pct > PLATFORM_AUTO_CAP_PCT
