import { uiFlagEnabled } from '@/lib/feature-flags/runtime';

const TRUTHY = ['1', 'true', 'yes', 'on'];

function on(value: string | undefined): boolean {
  return TRUTHY.includes((value ?? '0').trim().toLowerCase());
}

function pageFlag(raw: string | undefined, serverName: string): boolean {
  return uiFlagEnabled(raw, serverName, on(raw));
}

/** Cờ nhóm Meta Ads Agent. Mặc định tắt. NEXT_PUBLIC khóa tắt thì ẩn; nếu chưa đặt thì lấy runtime API. */
export function metaAgentEnabled(): boolean {
  return pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_ENABLED, 'PTT_META_AGENT_GATEWAY_ENABLED');
}

/** Trang Đề xuất & hành động (GĐ2 C19). Mặc định tắt. */
export function metaAgentRecommendationsEnabled(): boolean {
  return pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED, 'PTT_META_AGENT_RECOMMENDATIONS_ENABLED');
}

/** Trang Hàng duyệt (GĐ2 C19). Mặc định tắt. */
export function metaAgentApprovalsEnabled(): boolean {
  return pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED, 'PTT_META_AGENT_RECOMMENDATIONS_ENABLED');
}

/** Trang Cài đặt agent (GĐ2 C20). Mặc định tắt. */
export function metaAgentSettingsEnabled(): boolean {
  return pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED, 'PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED');
}

/** Trang Pre-flight (GĐ2 C20). Mặc định tắt. */
export function metaAgentPreflightEnabled(): boolean {
  return pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED, 'PTT_META_AGENT_PREFLIGHT_ENABLED');
}

/** Khối "Luật AUD đầy đủ" trên trang Audit (GĐ2 C20). Mặc định tắt; trang Audit GĐ1 không đổi. */
export function metaAgentAuditFullEnabled(): boolean {
  return pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED, 'PTT_META_AGENT_AUDIT_FULL_ENABLED');
}

/* GĐ2 C21: mỗi trang và thẻ có cờ riêng, mặc định tắt. */
export const metaAgentTrustEnabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED, 'PTT_META_AGENT_TRUST_UI_ENABLED');
export const metaAgentShadowEnabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED, 'PTT_META_AGENT_SHADOW_UI_ENABLED');
export const metaAgentBacktestEnabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED, 'PTT_META_AGENT_BACKTEST_UI_ENABLED');
export const metaAgentHealthEnabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED, 'PTT_META_AGENT_HEALTH_UI_ENABLED');
export const metaAgentChatEnabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED, 'PTT_META_AGENT_CHAT_UI_ENABLED');
export const metaAgentMemoryEnabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED, 'PTT_META_AGENT_MEMORY_UI_ENABLED');
export const metaAgentClientReportEnabled = () =>
  pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED, 'PTT_META_AGENT_CLIENT_REPORT_UI_ENABLED');
export const metaAgentGd2DashboardEnabled = () =>
  pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED, 'PTT_META_AGENT_GD2_DASHBOARD_ENABLED');

/* GĐ3: cờ trang, mặc định tắt. */
export const metaAgentGd3Enabled = () => pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED, 'PTT_META_AGENT_CR_CORE_ENABLED');

/* Content Agent (E0): cờ trang. NEXT_PUBLIC khóa tắt thì ẩn; nếu chưa đặt thì theo cờ planning runtime. */
export const metaAgentContentEnabled = () =>
  pageFlag(process.env.NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED');
