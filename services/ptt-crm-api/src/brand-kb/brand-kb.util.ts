import { runtimeFlagOn } from '../feature-flags/feature-flag-overlay';
/** Approval rule for a knowledge-base source. The flag stays off until configured. */

export function brandKbEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.PTT_META_AGENT_BRAND_KB_ENABLED ?? '0').trim().toLowerCase();
  return runtimeFlagOn('PTT_META_AGENT_BRAND_KB_ENABLED', env, ['1', 'true', 'yes', 'on'].includes(raw));
}

export function decideKbApproval(input: {
  creatorId: string;
  approverId: string;
  caps: readonly string[];
  sessionTenant: string;
  resourceTenant: string;
}): { allowed: boolean; error: string | null } {
  if (input.sessionTenant !== input.resourceTenant) {
    return { allowed: false, error: 'tenant_scope_denied' };
  }
  if (!input.caps.includes('kb_source:approve')) {
    return { allowed: false, error: 'role_denied' };
  }
  if (input.approverId === input.creatorId) {
    return { allowed: false, error: 'creator_cannot_approve' };
  }
  return { allowed: true, error: null };
}
