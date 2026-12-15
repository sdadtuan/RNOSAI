import { hasCap, type StoredStaffUser } from '@/lib/auth';
import { metaAgentEnabled } from './flags';

export function canViewMetaAgent(user: StoredStaffUser | null): boolean {
  if (!user || !metaAgentEnabled()) return false;
  return hasCap(user, 'crm_facebook_ads', 'view');
}

export function canApproveMetaAgent(user: StoredStaffUser | null): boolean {
  return hasCap(user, 'meta_agent', 'approve');
}
