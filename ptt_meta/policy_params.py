"""Policy defaults for GĐ2, copied from the plan (spec Phụ lục A and cited FR).

Unset keys stay None. This module does not fill a number the spec left blank,
and it does not read the environment. "mặc định đề xuất, cần duyệt" means the
spec marked the value MĐ and an owner still has to approve it.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Callable, Iterable, Mapping, Protocol, Sequence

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


# GĐ3 D5 keys (Phụ lục A). Kept out of POLICY_DEFAULTS on purpose: load_policy_defaults() is exported
# to services/ptt-crm-api/src/meta-agent/policy-params.generated.json and shown by the GĐ2 settings
# page, so adding rows there would change GĐ2. policy_param() reads both tuples.
GD3_POLICY_DEFAULTS: tuple[PolicyParam, ...] = (
    _row("ad_rejection.max_resubmits_per_ad", 2, "Phụ lục A, PB-05", STATUS_MD),
    _row("ad_rejection.min_hours_between_resubmits", 24, "Phụ lục A, PB-05", STATUS_MD),
    # Spec shape is {"value": null, "currency": null}; null as a whole means "not set by the tenant".
    _row("new_campaign.daily_budget_r4_threshold", None, "Phụ lục A, FR-9.29", STATUS_UNSET),
    _row("warmup.account_age_days", None, "Phụ lục A, FR-15.7", STATUS_UNSET),
    _row("warmup.daily_cap_schedule", None, "Phụ lục A, FR-15.7", STATUS_UNSET),
    _row("warmup.increase_requires_approval", True, "Phụ lục A, FR-15.7", STATUS_MD),
    # GĐ3 D9 (review D8): Phụ lục A khối monitoring, read by cr_verify / cr_rollback. No blackout.allow_rollback:
    # meta_policy_live exempts a rollback from the blackout unconditionally and does not read it.
    _row(
        "monitoring.window_hours",
        {"budget_change": 24, "pause": 24, "creative_rotation": 72, "reallocation": 48},
        "Phụ lục A, FR-7.11",
        STATUS_MD,
    ),
    _row("monitoring.checkpoints_hours", (6, 24, 48, 72), "Phụ lục A, FR-7.11", STATUS_MD),
    _row(
        "monitoring.auto_rollback.budget_increase",
        {"metric": "cpa", "worse_than_baseline_pct": 25, "min_spend_multiple_of_target_cpa": 1},
        "Phụ lục A, FR-7.12",
        STATUS_MD,
    ),
    _row("monitoring.auto_rollback.budget_decrease", {"metric": "results_per_day", "drop_pct": 40},
         "Phụ lục A, FR-7.12", STATUS_MD),
    _row("monitoring.auto_rollback.pause_adset", {"metric": "campaign_results", "drop_pct": 30},
         "Phụ lục A, FR-7.12", STATUS_MD),
    _row(
        "monitoring.auto_rollback.creative_rotation",
        {"metric": "ctr", "worse_than_previous_pct": 20, "min_impressions": 5000},
        "Phụ lục A, FR-7.12",
        STATUS_MD,
    ),
    _row("monitoring.auto_rollback.reallocation", {"metric": "group_cpa", "worse_than_baseline_pct": 15},
         "Phụ lục A, FR-7.12", STATUS_MD),
    _row("monitoring.auto_rollback.max_auto_rollbacks_per_object_hours", 72, "Phụ lục A, FR-7.12", STATUS_MD),
    # GĐ3 D10: read by autonomy_promotion (delay / undo of an L2-L3 auto CR) and playbook_l3 (PB-01).
    _row("autonomy.pre_execute_delay_minutes", 15, "Phụ lục A, 4.7.6", STATUS_MD),
    _row("autonomy.undo_window_hours", 24, "Phụ lục A, 4.7.6", STATUS_MD),
    _row("caps.daily_spend_per_client", None, "Phụ lục A, PB-01", STATUS_UNSET),
    _row("caps.daily_spend_per_ad_account", None, "Phụ lục A, PB-01", STATUS_UNSET),
    # GĐ3 D12: read by experiments (FR-6.14, FR-6.15) and creative_bandit (FR-6.21, FR-6.23).
    _row("incrementality.min_test_days", 14, "FR-6.14", STATUS_MD),
    _row("incrementality.max_test_days", 28, "FR-6.14", STATUS_MD),
    _row("incrementality.alpha", None, "FR-6.15", STATUS_UNSET),
    _row("incrementality.power", None, "FR-6.15", STATUS_UNSET),
    _row("incrementality.mde_relative", None, "FR-6.15", STATUS_UNSET),
    _row("incrementality.holdout_share", None, "FR-6.15", STATUS_UNSET),
    _row("creative_bandit.algorithm", "thompson_sampling", "FR-6.21", STATUS_MD),
    # null: use PB-03.min_impressions (FR-6.23).
    _row("creative_bandit.min_impressions_per_arm", None, "FR-6.23", STATUS_MD),
    # Proposal: a creative whose posterior probability of being best is below this is proposed for pause; null: only
    # the PB-03 fatigue trigger proposes a pause.
    _row("creative_bandit.pause_below_prob_best", None, "FR-6.21 (đề xuất)", STATUS_UNSET),
)


# Content Agent E4. Kept out of POLICY_DEFAULTS and GD3_POLICY_DEFAULTS so the GĐ2 settings catalogue
# and the GĐ3 key-count stay unchanged. policy_param() reads this tuple too.
CONTENT_POLICY_DEFAULTS: tuple[PolicyParam, ...] = (
    _row("ai_disclosure.auto_flag", True, "Spec v2.6, FR-17.27", STATUS_DECIDED),
    _row("ai_disclosure.real_estate_ai_label_text", "ảnh minh họa", "Spec v2.6, FR-17.30", STATUS_DECIDED),
    _row("ai_disclosure.real_estate_ai_min_level", "CA2", "Spec v2.6, FR-17.30", STATUS_DECIDED),
    _row("ai_disclosure.account_label_warn_share", None, "Spec v2.6, FR-17.31", STATUS_UNSET),
    _row("ai_disclosure.real_estate_ai_label_position", "bottom_left", "QC-06", STATUS_DECIDED),
    _row("ai_disclosure.real_estate_ai_label_size", "readable", "QC-06", STATUS_DECIDED),
    # null: restricted industries are not configured, so content FR-10.11 is NEEDS_EDIT.
    # []: confirmed that no industry is restricted. A non-empty list raises approval to CA3.
    _row("content_compliance.restricted_industries", None, "FR-10.11", STATUS_UNSET),
    # Proposal for E5: original prompts expire after this many days. Hashes stay on provenance.
    _row("asset_generation.prompt_retention_days", 90, "FR-17.11 (đề xuất)", STATUS_MD),
    _row("asset_generation.routing", None, "FR-17.10", STATUS_UNSET),
    _row("asset_generation.cap_timezone", "Asia/Ho_Chi_Minh", "FR-17.15", STATUS_DECIDED),
    _row("asset_generation.max_upscale", "1", "FR-17.9", STATUS_DECIDED),
    _row("content_approval.ca3.internal_sla_business_hours", 4, "FR-17.49", STATUS_DECIDED),
    _row("content_approval.ca3.client_sla_business_hours", 24, "FR-17.49", STATUS_DECIDED),
    _row("content_approval.ca3.total_sla_business_hours", 48, "FR-17.49", STATUS_DECIDED),
    _row("content_approval.ca3.reminder_pcts", [50, 80], "FR-17.50", STATUS_DECIDED),
    _row("content_approval.backup_approver_ids", [], "FR-17.50", STATUS_DECIDED),
    _row("content_approval.min_lead_business_hours", 48, "FR-17.45", STATUS_DECIDED),
    _row("content_approval.min_lead_business_hours_delegated", 48, "FR-17.48", STATUS_DECIDED),
    _row("content_approval.approval_ttl_hours", None, "FR-17.34", STATUS_UNSET),
    _row("content_approval.sac_terms", None, "FR-17.44", STATUS_UNSET),
    _row("content_approval.ca1_auto_approve", False, "FR-17.37, Phụ lục A", STATUS_DECIDED),
    _row("content_approval.ca1_trust.min_shadow_posts", None, "FR-17.38, QC-16", STATUS_UNSET),
    _row("content_approval.ca1_trust.window_days", None, "FR-17.38, QC-16", STATUS_UNSET),
    _row("content_approval.ca1_trust.min_agreement_rate", None, "FR-17.38, QC-16", STATUS_UNSET),
    _row("content_approval.ca1_auto_max_reject_rate", None, "FR-17.38, QC-16", STATUS_UNSET),
    _row("content_approval.ca1_dedup.window_days", 14, "FR-17.39", STATUS_MD),
    _row("content_approval.ca1_dedup.method", "text_shingle_jaccard", "FR-17.39", STATUS_DECIDED),
    _row("content_approval.ca1_dedup.max_similarity", None, "FR-17.39", STATUS_UNSET),
    _row("content_approval.ca1_quick_takedown_roles", ["approver", "tenant_admin"], "FR-17.42, Phụ lục A", STATUS_MD),
    _row("ai_disclosure.require_verified_before_publish", True, "Spec v2.6, FR-17.28", STATUS_DECIDED),
    _row("ai_disclosure.fb_feed_method", "edit_after_create_then_verify_or_manual", "QC-10", STATUS_MD),
    _row("publishing.fb_mode", "meta_scheduled", "QC-09, FR-18.3", STATUS_MD),
    _row("publishing.fb_push_ahead_hours", 24, "QC-09, FR-18.3", STATUS_MD),
    _row("publishing.fb_meta_min_lead_minutes", 10, "FR-18.3", STATUS_DECIDED),
    _row("publishing.fb_meta_max_days", 30, "FR-18.3", STATUS_DECIDED),
    _row("publishing.fb_reels_max_days", 29, "FR-18.5", STATUS_DECIDED),
    _row("publishing.fb_reels_daily_limit", 30, "FR-18.5", STATUS_DECIDED),
    _row("publishing.ig_container_lead_minutes", 30, "FR-18.6", STATUS_MD),
    _row("publishing.ig_quota_source", "content_publishing_limit", "FR-18.7", STATUS_DECIDED),
    _row("publishing.ig_quota_reserve", None, "FR-18.7", STATUS_UNSET),
    _row("publishing.scheduler_tick_seconds", 30, "FR-18.9", STATUS_DECIDED),
    _row("publishing.max_late_minutes", None, "FR-18.10", STATUS_UNSET),
    # Proposed E8 worker knobs. Owner still has to approve them.
    _row("publishing.max_attempts", 5, "E8 đề xuất", STATUS_MD),
    _row("publishing.retry_backoff_seconds", 60, "E8 đề xuất", STATUS_MD),
    _row("publishing.lease_seconds", 300, "E8 đề xuất", STATUS_MD),
    _row("publishing.ig_status_poll_seconds", 60, "E8 đề xuất", STATUS_MD),
    _row("publishing.kill_sla_seconds", 60, "FR-18.13, Phụ lục A", STATUS_MD),
    _row("publishing.breaker_consecutive_failures", 3, "FR-18.16, Phụ lục A", STATUS_MD),
    # E10 proposals. Unset numbers stay null; ranking still displays, boost stays closed.
    _row("content.top_post_percentile", None, "FR-18.18, Phụ lục A", STATUS_UNSET),
    _row("content.insights_min_posts_for_ranking", None, "FR-18.18 (đề xuất)", STATUS_UNSET),
    _row("content.insights_lookback_days", 28, "FR-18.18 (đề xuất)", STATUS_MD),
    _row("content.insights_refresh_hours", 24, "FR-18.17 (đề xuất)", STATUS_MD),
    _row("content.boost_default_daily_budget", None, "QC-15", STATUS_UNSET),
    _row("content.boost_max_daily_budget", None, "FR-18.19 (đề xuất)", STATUS_UNSET),
    _row("content.boost_max_monthly_budget", None, "FR-18.19 (đề xuất)", STATUS_UNSET),
    _row("content.boost_proposal_ttl_hours", 72, "PB-15 (đề xuất)", STATUS_MD),
    _row("content.boost_budget_currency", None, "QC-15 (đề xuất)", STATUS_UNSET),
    _row("PB-15", {"enabled": False, "max_level": "L1", "top_post_percentile": None}, "Phụ lục A", STATUS_DECIDED),
)


def load_content_policy(cur: Any, tenant_id: str, client_id: str) -> dict[str, Any]:
    """Content keys only. Reads meta_policies for this tenant and client. Does not call resolve_policy_params."""
    values = {row.key: row.value for row in CONTENT_POLICY_DEFAULTS}
    cur.execute("SELECT to_regclass('public.meta_policies')")
    if cur.fetchone()[0] is None:
        return values
    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
    cur.execute(
        """
        SELECT scope, scope_id, version, document
        FROM meta_policies
        WHERE tenant_id = %s::uuid AND active = TRUE
          AND scope IN ('platform', 'tenant', 'client')
        ORDER BY version
        """,
        (tenant_id,),
    )
    chosen: dict[str, tuple[int, int, dict[str, Any]]] = {}
    rank = {"platform": 0, "tenant": 1, "client": 2}
    for scope, scope_id, version, document in cur.fetchall():
        sid = str(scope_id or "").strip().lower()
        if scope == "tenant" and sid not in ("", tenant_id.lower()):
            continue
        if scope == "client" and sid != client_id.lower():
            continue
        if isinstance(document, str):
            document = json.loads(document or "{}")
        current = chosen.get(scope)
        if current is None or int(version) >= current[0]:
            chosen[scope] = (int(version), rank[scope], document or {})
    for scope in ("platform", "tenant", "client"):
        packed = chosen.get(scope)
        if packed is None:
            continue
        for key, value in _content_policy_keys(packed[2]).items():
            values[key] = value
    return values


def _content_policy_keys(document: Mapping[str, Any]) -> dict[str, Any]:
    """Read content keys from a policy document. Ads flatten_policy_document stays unchanged."""
    known = {row.key for row in CONTENT_POLICY_DEFAULTS}
    found: dict[str, Any] = {}

    def walk(prefix: str, node: Any) -> None:
        if prefix in known:
            found[prefix] = node
            return
        if isinstance(node, Mapping):
            for key, value in node.items():
                name = str(key)
                if name.startswith("_"):
                    continue
                walk(f"{prefix}.{name}" if prefix else name, value)

    for key, value in (document or {}).items():
        name = str(key)
        if not name.startswith("_"):
            walk(name, value)
    return found


_CAP_KEYS = (
    "asset_generation.tenant_daily_cap_usd",
    "asset_generation.tenant_monthly_cap_usd",
    "asset_generation.cap_timezone",
)


def load_asset_caps(cur: Any, tenant_id: str) -> dict[str, Any]:
    """Daily and monthly image/video caps. Platform then tenant only. Client scope cannot raise them."""
    values = {key: policy_param(key).value for key in _CAP_KEYS}
    cur.execute("SELECT to_regclass('public.meta_policies')")
    if cur.fetchone()[0] is None:
        return values
    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
    cur.execute(
        """
        SELECT scope, scope_id, version, document
        FROM meta_policies
        WHERE tenant_id = %s::uuid AND active = TRUE
          AND scope IN ('platform', 'tenant')
        ORDER BY version
        """,
        (tenant_id,),
    )
    chosen: dict[str, tuple[int, dict[str, Any]]] = {}
    for scope, scope_id, version, document in cur.fetchall():
        sid = str(scope_id or "").strip().lower()
        if scope == "tenant" and sid not in ("", tenant_id.lower()):
            continue
        if isinstance(document, str):
            document = json.loads(document or "{}")
        current = chosen.get(scope)
        if current is None or int(version) >= current[0]:
            chosen[scope] = (int(version), document or {})
    for scope in ("platform", "tenant"):
        packed = chosen.get(scope)
        if packed is None:
            continue
        found = _keys_named(packed[1], set(_CAP_KEYS))
        values.update(found)
    return values


def _keys_named(document: Mapping[str, Any], known: set[str]) -> dict[str, Any]:
    found: dict[str, Any] = {}

    def walk(prefix: str, node: Any) -> None:
        if prefix in known:
            found[prefix] = node
            return
        if isinstance(node, Mapping):
            for key, value in node.items():
                name = str(key)
                if not name.startswith("_"):
                    walk(f"{prefix}.{name}" if prefix else name, value)

    for key, value in (document or {}).items():
        if not str(key).startswith("_"):
            walk(str(key), value)
    return found


def load_policy_defaults() -> tuple[PolicyParam, ...]:
    return POLICY_DEFAULTS


def load_all_policy_defaults() -> tuple[PolicyParam, ...]:
    return POLICY_DEFAULTS + GD3_POLICY_DEFAULTS


def policy_param(key: str) -> PolicyParam:
    for row in POLICY_DEFAULTS:
        if row.key == key:
            return row
    for row in GD3_POLICY_DEFAULTS:
        if row.key == key:
            return row
    for row in CONTENT_POLICY_DEFAULTS:
        if row.key == key:
            return row
    raise KeyError(key)


def exceeds_platform_auto_cap(requested_pct: float) -> bool:
    """True when a tenant asks to auto-apply more than the D2 ceiling."""
    return requested_pct > PLATFORM_AUTO_CAP_PCT


# ---------------------------------------------------------------------------
# GĐ3 D5: per-level resolution from meta_policies (platform -> tenant -> client -> account -> playbook)
# ---------------------------------------------------------------------------

POLICY_LIVE_FLAG = "PTT_META_AGENT_POLICY_LIVE_ENABLED"
SCOPE_ORDER = ("platform", "tenant", "client", "account", "playbook")
SOURCE_CODE_DEFAULT = "platform"
# FR-7.31 / D2: no level may raise these above PLATFORM_AUTO_CAP_PCT.
CAPPED_KEYS = (
    "risk.budget.auto_max_increase_pct",
    "risk.budget.auto_max_decrease_pct",
    "scaling.max_step_pct",
    "allocation.max_step_pct",
)
# Proposal: a document may list keys it deliberately sets back to null.
CLEAR_DIRECTIVE = "_clear"

_UUID_TEXT = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


@dataclass(frozen=True)
class PolicyDocument:
    id: str
    scope: str
    scope_id: str | None
    version: int
    document: Mapping[str, Any]
    active: bool = True
    created_at: Any = None


@dataclass(frozen=True)
class ParamSource:
    scope: str
    policy_id: str | None = None
    version: int | None = None

    def as_dict(self) -> dict[str, Any]:
        return {"scope": self.scope, "policy_id": self.policy_id, "version": self.version}


@dataclass(frozen=True)
class ResolvedPolicy:
    values: Mapping[str, Any]
    sources: Mapping[str, ParamSource]
    applied: tuple[ParamSource, ...] = ()
    cap_violations: tuple[dict[str, Any], ...] = ()
    ignored_keys: tuple[str, ...] = ()
    null_ignored: tuple[str, ...] = ()
    from_store: bool = False

    def get(self, key: str) -> Any:
        if key in self.values:
            return self.values[key]
        return policy_param(key).value

    def source(self, key: str) -> ParamSource:
        return self.sources.get(key, ParamSource(SOURCE_CODE_DEFAULT))

    @property
    def policy_version(self) -> int | None:
        """Version of the most specific applied policy row (proposal); None with code defaults only."""
        return self.applied[-1].version if self.applied else None

    def sources_for(self, keys: Iterable[str]) -> dict[str, dict[str, Any]]:
        return {key: self.source(key).as_dict() for key in keys}


class PolicyDocumentStore(Protocol):
    def list_active_policies(self, tenant_id: str) -> Sequence[PolicyDocument]: ...


def policy_live_enabled(environ: Mapping[str, str] | None = None) -> bool:
    from ptt_meta.agent_flags import flag_enabled

    return flag_enabled(POLICY_LIVE_FLAG, environ)


def default_resolved_policy() -> ResolvedPolicy:
    rows = load_all_policy_defaults()
    return ResolvedPolicy(
        values={row.key: row.value for row in rows},
        sources={row.key: ParamSource(SOURCE_CODE_DEFAULT) for row in rows},
    )


def _known_keys() -> frozenset[str]:
    return frozenset(row.key for row in load_all_policy_defaults())


def flatten_policy_document(document: Mapping[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Read both "a.b.c" keys and nested objects. A known key takes its value whole (a dict value such
    as velocity.min_hours_between_edits is not split further). Unknown keys are returned, not applied."""
    known = _known_keys()
    found: dict[str, Any] = {}
    unknown: list[str] = []

    def walk(prefix: str, node: Any) -> None:
        if prefix in known:
            found[prefix] = node
            return
        if isinstance(node, Mapping) and node:
            for k, v in node.items():
                name = str(k)
                if name.startswith("_"):
                    continue
                walk(f"{prefix}.{name}" if prefix else name, v)
            return
        if prefix:
            unknown.append(prefix)

    for key, value in (document or {}).items():
        name = str(key)
        if name.startswith("_"):
            continue
        walk(name, value)
    return found, sorted(set(unknown))


def _scope_matches(doc: PolicyDocument, *, tenant_id: str, client_id: str | None, ad_account_id: str | None,
                   playbook_code: str | None) -> bool:
    sid = (doc.scope_id or "").strip()
    if doc.scope == "platform":
        return True
    if doc.scope == "tenant":
        return sid in ("", tenant_id)
    if doc.scope == "client":
        return bool(client_id) and sid.lower() == str(client_id).lower()
    if doc.scope == "account":
        return bool(ad_account_id) and sid == str(ad_account_id)
    if doc.scope == "playbook":
        if not playbook_code:
            return False
        return sid == playbook_code or (bool(client_id) and sid.lower() == f"{client_id}:{playbook_code}".lower())
    return False


def _playbook_rank(doc: PolicyDocument) -> int:
    # Proposal: "<client_id>:<playbook_code>" overrides a bare "<playbook_code>" row.
    return 1 if doc.scope == "playbook" and ":" in (doc.scope_id or "") else 0


def _clamp_cap(key: str, value: Any, source: ParamSource) -> tuple[Any, dict[str, Any] | None]:
    if key not in CAPPED_KEYS or value is None:
        return value, None
    try:
        bp = basis_points(value)
    except (InvalidOperation, ValueError, TypeError):
        return None, {"key": key, "value": value, "reason": "not_a_number", **source.as_dict()}
    if bp > basis_points(PLATFORM_AUTO_CAP_PCT):
        return PLATFORM_AUTO_CAP_PCT, {"key": key, "value": value, "clamped_to": PLATFORM_AUTO_CAP_PCT,
                                       "reason": "above_platform_cap", **source.as_dict()}
    return value, None


def resolve_policy_params(
    *,
    tenant_id: str,
    client_id: str | None = None,
    ad_account_id: str | None = None,
    playbook_code: str | None = None,
    store: PolicyDocumentStore | None = None,
    documents: Sequence[PolicyDocument] | None = None,
    environ: Mapping[str, str] | None = None,
) -> ResolvedPolicy:
    """Merge active meta_policies rows over the code defaults, lowest level first.
    Flag OFF, no store and no documents: code defaults only, without reading anything.
    Per scope (and scope_id) only the highest active version counts (proposal). A null at a lower level
    keeps the upper value unless the document lists the key under "_clear" (proposal). Capped keys
    above 10% are clamped to 10 and reported (FR-7.31)."""
    base = default_resolved_policy()
    if not policy_live_enabled(environ):
        return base
    if documents is None:
        if store is None:
            return base
        tenant = str(tenant_id or "").strip().lower()
        if not _UUID_TEXT.fullmatch(tenant):
            raise ValueError("tenant_id_invalid")
        documents = list(store.list_active_policies(tenant))
    tenant = str(tenant_id or "").strip().lower()

    latest: dict[tuple[str, str], PolicyDocument] = {}
    for doc in documents:
        if not doc.active or doc.scope not in SCOPE_ORDER:
            continue
        if not _scope_matches(doc, tenant_id=tenant, client_id=client_id, ad_account_id=ad_account_id,
                              playbook_code=playbook_code):
            continue
        slot = (doc.scope, (doc.scope_id or "").lower())
        current = latest.get(slot)
        if current is None or (doc.version, str(doc.created_at or "")) > (current.version, str(current.created_at or "")):
            latest[slot] = doc
    ordered = sorted(latest.values(), key=lambda d: (SCOPE_ORDER.index(d.scope), _playbook_rank(d), d.version))

    values = dict(base.values)
    sources = dict(base.sources)
    applied: list[ParamSource] = []
    violations: list[dict[str, Any]] = []
    ignored: set[str] = set()
    nulls: set[str] = set()
    for doc in ordered:
        src = ParamSource(doc.scope, doc.id, doc.version)
        applied.append(src)
        found, unknown = flatten_policy_document(doc.document or {})
        ignored.update(unknown)
        clear = doc.document.get(CLEAR_DIRECTIVE) if isinstance(doc.document, Mapping) else None
        for key in clear if isinstance(clear, (list, tuple)) else ():
            if key in values:
                values[key] = None
                sources[key] = src
        for key, value in found.items():
            if value is None:
                nulls.add(key)
                continue
            value, violation = _clamp_cap(key, value, src)
            if violation is not None:
                violations.append(violation)
                if value is None:
                    continue
            values[key] = value
            sources[key] = src
    return ResolvedPolicy(
        values=values,
        sources=sources,
        applied=tuple(applied),
        cap_violations=tuple(violations),
        ignored_keys=tuple(sorted(ignored)),
        null_ignored=tuple(sorted(nulls)),
        from_store=True,
    )


class InMemoryPolicyDocumentStore:
    def __init__(self, rows: Iterable[tuple[str, PolicyDocument]] = ()) -> None:
        self.rows: list[tuple[str, PolicyDocument]] = list(rows)

    def add(self, tenant_id: str, doc: PolicyDocument) -> None:
        self.rows.append((tenant_id.lower(), doc))

    def list_active_policies(self, tenant_id: str) -> list[PolicyDocument]:
        tenant = tenant_id.lower()
        return [doc for t, doc in self.rows if t == tenant and doc.active]


# meta_policies uses the C4 policy that only isolates tenants when app.meta_tenant_rls = 'on'. Setting
# app.tenant_id alone does not isolate it, so every read/write of meta_policies / meta_policy_evaluations
# sets both (transaction-local) and also filters tenant_id in SQL (proposal; no migration).
STRICT_LEGACY_RLS_SQL = (
    "SELECT set_config('app.meta_tenant_rls', 'on', true), set_config('app.tenant_id', %(tenant_id)s, true)"
)
LIST_ACTIVE_POLICIES_SQL = """
SELECT id::text, scope, scope_id, version, document, active, created_at
FROM meta_policies
WHERE tenant_id = %(tenant_id)s AND active = TRUE
ORDER BY scope, scope_id, version
"""


def list_active_policies_cur(cur: Any, tenant_id: str) -> list[PolicyDocument]:
    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
    cur.execute(LIST_ACTIVE_POLICIES_SQL, {"tenant_id": tenant_id})
    out: list[PolicyDocument] = []
    for row in cur.fetchall():
        document = row[4]
        if isinstance(document, str):
            document = json.loads(document or "{}")
        out.append(PolicyDocument(id=row[0], scope=row[1], scope_id=row[2], version=int(row[3]),
                                  document=document or {}, active=bool(row[5]), created_at=row[6]))
    return out


class PostgresPolicyDocumentStore:
    def __init__(self, connect: Callable[[], Any]) -> None:
        self._connect = connect

    def list_active_policies(self, tenant_id: str) -> list[PolicyDocument]:
        from ptt_meta.workflow_port import tenant_transaction

        with tenant_transaction(self._connect, tenant_id) as cur:
            return list_active_policies_cur(cur, tenant_id)
