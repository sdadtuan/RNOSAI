import { hasCap, type StoredStaffUser } from '@/lib/auth';
import { metaAgentEnabled } from './flags';

export function canViewMetaAgent(user: StoredStaffUser | null): boolean {
  if (!user || !metaAgentEnabled()) return false;
  return hasCap(user, 'crm_facebook_ads', 'view');
}

export function canApproveMetaAgent(user: StoredStaffUser | null): boolean {
  return hasCap(user, 'meta_agent', 'approve');
}

/** Cùng tên cap với API (`meta_agent_rec:view`). Q-N10: tên cap mới, làm theo đề xuất, sửa sau. */
export function canViewRecommendations(user: StoredStaffUser | null): boolean {
  return canViewMetaAgent(user) && hasCap(user, 'meta_agent_rec', 'view');
}

export function canDecideRecommendations(user: StoredStaffUser | null): boolean {
  return canViewRecommendations(user) && hasCap(user, 'meta_agent_rec', 'decide');
}

/** Giá trị gửi API trong header x-staff-caps. Chỉ liệt kê cap người dùng thật sự có. */
export function recommendationCapsHeader(user: StoredStaffUser | null): string {
  const caps: string[] = [];
  if (canViewRecommendations(user)) caps.push('meta_agent_rec:view');
  if (canDecideRecommendations(user)) caps.push('meta_agent_rec:decide');
  return caps.join(',');
}
