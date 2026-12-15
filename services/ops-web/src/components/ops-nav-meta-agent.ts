import type { StoredStaffUser } from '@/lib/auth';
import { canViewMetaAgent } from '@/lib/meta-agent/caps';
import type { NavChild, NavParent } from './ops-nav-tree.types';

function child(id: string, label: string, href: string): NavChild {
  return { id, label, href, icon: 'dot' };
}

/** Nhóm sidebar "Meta Ads Agent", chỉ hiện khi cờ và quyền xem đều có. */
export function buildMetaAgentNav(user: StoredStaffUser | null): NavParent | null {
  if (!canViewMetaAgent(user)) return null;
  return {
    kind: 'parent',
    id: 'meta-agent',
    label: 'Meta Ads Agent',
    icon: 'agent',
    children: [
      child('maa-hub', 'Trung tâm agent', '/meta/agent'),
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
