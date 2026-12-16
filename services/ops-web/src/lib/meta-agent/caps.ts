import { hasCap, type StoredStaffUser } from '@/lib/auth';
import { metaAgentEnabled } from './flags';

export function canViewMetaAgent(user: StoredStaffUser | null): boolean {
  if (!user || !metaAgentEnabled()) return false;
  return hasCap(user, 'crm_facebook_ads', 'view');
}

export function canApproveMetaAgent(user: StoredStaffUser | null): boolean {
  return hasCap(user, 'meta_agent', 'approve');
}

/**
 * Lối vào các trang đề xuất: chỉ cần được xem nhóm Meta Ads Agent. Quyền `meta_agent_rec:view` và
 * `meta_agent_rec:decide`, tenant và khách được phân công do máy chủ quyết định từ phiên đăng nhập
 * (Q-N10: tên cap làm theo đề xuất, sửa sau). Trình duyệt không gửi quyền nào lên API.
 */
export function canOpenRecommendationPages(user: StoredStaffUser | null): boolean {
  return canViewMetaAgent(user);
}
