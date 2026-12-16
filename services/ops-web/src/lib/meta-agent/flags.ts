const TRUTHY = ['1', 'true', 'yes', 'on'];

/** Cờ nhóm Meta Ads Agent. Mặc định tắt. */
export function metaAgentEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_ENABLED ?? '0').trim().toLowerCase());
}

/** Trang Đề xuất & hành động (GĐ2 C19). Mặc định tắt. */
export function metaAgentRecommendationsEnabled(): boolean {
  return TRUTHY.includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED ?? '0').trim().toLowerCase(),
  );
}

/** Trang Hàng duyệt (GĐ2 C19). Mặc định tắt. */
export function metaAgentApprovalsEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED ?? '0').trim().toLowerCase());
}

/** Trang Cài đặt agent (GĐ2 C20): mức tự chủ, playbook, ghim, tham số, vai trò, LLM. Mặc định tắt. */
export function metaAgentSettingsEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED ?? '0').trim().toLowerCase());
}

/** Trang Pre-flight (GĐ2 C20). Mặc định tắt. */
export function metaAgentPreflightEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED ?? '0').trim().toLowerCase());
}

/** Khối "Luật AUD đầy đủ" trên trang Audit (GĐ2 C20). Mặc định tắt; trang Audit GĐ1 không đổi. */
export function metaAgentAuditFullEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED ?? '0').trim().toLowerCase());
}
