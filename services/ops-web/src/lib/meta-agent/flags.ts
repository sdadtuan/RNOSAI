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

function on(value: string | undefined): boolean {
  return TRUTHY.includes((value ?? '0').trim().toLowerCase());
}

/* GĐ2 C21: mỗi trang và thẻ có cờ riêng, mặc định tắt. Tên route là đề xuất (Q-N10). */
export const metaAgentTrustEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED);
export const metaAgentShadowEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED);
export const metaAgentBacktestEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED);
export const metaAgentHealthEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED);
export const metaAgentChatEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED);
export const metaAgentMemoryEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED);
export const metaAgentClientReportEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED);
export const metaAgentGd2DashboardEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED);

/* GĐ3: cờ trang, mặc định tắt. D13: tab CR trong Hàng duyệt, trang Policy & tự chủ và An toàn GĐ3. */
export const metaAgentGd3Enabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED);

/* Content Agent (E0): cờ trang, mặc định tắt. Chưa có trang hay route nào đọc. */
export const metaAgentContentEnabled = () => on(process.env.NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED);
