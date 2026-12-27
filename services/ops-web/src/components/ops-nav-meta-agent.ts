import type { StoredStaffUser } from '@/lib/auth';
import { canOpenRecommendationPages, canViewMetaAgent } from '@/lib/meta-agent/caps';
import {
  metaAgentApprovalsEnabled,
  metaAgentBacktestEnabled,
  metaAgentChatEnabled,
  metaAgentClientReportEnabled,
  metaAgentContentEnabled,
  metaAgentGd2DashboardEnabled,
  metaAgentGd3Enabled,
  metaAgentHealthEnabled,
  metaAgentMemoryEnabled,
  metaAgentPreflightEnabled,
  metaAgentRecommendationsEnabled,
  metaAgentSettingsEnabled,
  metaAgentShadowEnabled,
  metaAgentTrustEnabled,
} from '@/lib/meta-agent/flags';
import type { NavChild, NavParent } from './ops-nav-tree.types';

function child(id: string, label: string, href: string): NavChild {
  return { id, label, href, icon: 'dot' };
}

/** Nhóm sidebar "Meta Ads Agent", chỉ hiện khi cờ và quyền xem đều có. */
export function buildMetaAgentNav(user: StoredStaffUser | null): NavParent | null {
  if (!canViewMetaAgent(user)) return null;
  // GĐ2 C19: mỗi trang có cờ riêng và cần quyền xem đề xuất. Cờ tắt thì mục menu ẩn.
  const gd2: NavChild[] = [];
  if (metaAgentRecommendationsEnabled() && canOpenRecommendationPages(user)) {
    gd2.push(child('maa-rec', 'Đề xuất & hành động', '/meta/agent/recommendations'));
  }
  if (metaAgentApprovalsEnabled() && canOpenRecommendationPages(user)) {
    gd2.push(child('maa-approvals', 'Hàng duyệt', '/meta/agent/approvals'));
  }
  // GĐ2 C20: cài đặt và pre-flight. Quyền chi tiết do máy chủ quyết định; thiếu quyền thì trang báo rõ.
  if (metaAgentSettingsEnabled() && canOpenRecommendationPages(user)) {
    gd2.push(child('maa-settings', 'Cài đặt agent', '/meta/agent/settings'));
  }
  if (metaAgentPreflightEnabled() && canOpenRecommendationPages(user)) {
    gd2.push(child('maa-preflight', 'Pre-flight', '/meta/agent/preflight'));
  }
  // GĐ2 C21: route đề xuất (Q-N10), mỗi trang một cờ. Quyền chi tiết do máy chủ quyết định.
  const c21: Array<[boolean, string, string, string]> = [
    [metaAgentGd2DashboardEnabled(), 'maa-gd2-dashboard', 'Dashboard agent', '/meta/agent/dashboard'],
    [metaAgentTrustEnabled(), 'maa-trust', 'Trust Score', '/meta/agent/trust'],
    [metaAgentShadowEnabled(), 'maa-shadow', 'Shadow', '/meta/agent/shadow'],
    [metaAgentBacktestEnabled(), 'maa-backtest', 'Backtest', '/meta/agent/backtest'],
    [metaAgentHealthEnabled(), 'maa-agent-health', 'Sức khoẻ agent', '/meta/agent/agent-health'],
    [metaAgentChatEnabled(), 'maa-chat', 'Chat với agent', '/meta/agent/chat'],
    [metaAgentMemoryEnabled(), 'maa-memory', 'Bộ nhớ khách', '/meta/agent/memory'],
    [metaAgentClientReportEnabled(), 'maa-client-report', 'Báo cáo khách', '/meta/agent/reports/client'],
  ];
  for (const [enabled, id, label, href] of c21) {
    if (enabled && canOpenRecommendationPages(user)) gd2.push(child(id, label, href));
  }
  // GĐ3 D13: hai trang sau cờ trang GĐ3. Vai trò chi tiết do máy chủ kiểm (tenant_role_assignments).
  if (metaAgentGd3Enabled() && canOpenRecommendationPages(user)) {
    gd2.push(child('maa-gd3-autonomy', 'Policy & tự chủ', '/meta/agent/autonomy'));
    gd2.push(child('maa-gd3-safety', 'An toàn GĐ3', '/meta/agent/safety'));
  }
  // Content Agent E2: hai trang sau cờ trang Content. Quyền chi tiết do máy chủ kiểm (content_calendar:manage).
  if (metaAgentContentEnabled()) {
    gd2.push(child('maa-content-pillars', 'Content pillar', '/meta/agent/content-pillars'));
    gd2.push(child('maa-content-calendar', 'Lịch nội dung', '/meta/agent/content-calendar'));
    gd2.push(child('maa-content-generation', 'Sinh nội dung', '/meta/agent/content-generation'));
    gd2.push(child('maa-content-approvals', 'Duyệt nội dung', '/meta/agent/content-approvals'));
    gd2.push(child('maa-content-channels', 'Kết nối kênh', '/meta/agent/content-channels'));
    gd2.push(child('maa-content-publish', 'Lịch đăng', '/meta/agent/content-publish'));
    gd2.push(child('maa-content-insights', 'Hiệu quả content', '/meta/agent/content-insights'));
    gd2.push(child('maa-content-ca1-auto', 'Tự duyệt CA1', '/meta/agent/content-ca1-auto'));
  }
  return {
    kind: 'parent',
    id: 'meta-agent',
    label: 'Meta Ads Agent',
    icon: 'agent',
    children: [
      child('maa-hub', 'Trung tâm agent', '/meta/agent'),
      ...gd2,
      child('maa-kpi', 'Mục tiêu KPI', '/meta/agent/kpi'),
      child('maa-notify', 'Thông báo Zalo', '/meta/agent/notifications'),
      child('maa-digest', 'Báo cáo', '/meta/agent/digest'),
      child('maa-audit', 'Audit', '/meta/agent/audit'),
      child('maa-health', 'Sức khoẻ tài khoản', '/meta/agent/health'),
      child('maa-season', 'Mùa vụ', '/meta/agent/seasonality'),
      child('maa-signal', 'Chất lượng tín hiệu', '/meta/agent/signal'),
      child('maa-baseline', 'Độ đầy đủ', '/meta/agent/baseline'),
      child('maa-brand', 'Brand Kit', '/meta/agent/brand'),
      child('maa-sac', 'Quyết định SAC', '/meta/agent/sac'),
    ],
  };
}
