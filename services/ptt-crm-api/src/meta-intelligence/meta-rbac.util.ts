import type { StaffSectionCap } from '../staff-auth/staff-auth.types';

export const MEDIA_BUYER_CAPS: StaffSectionCap[] = [
  { section: 'crm_facebook_ads', action: 'view' },
  { section: 'crm_facebook_ads', action: 'edit' },
  { section: 'meta_campaign_write', action: 'view' },
  { section: 'crm_board', action: 'edit' },
];

export const TRACKING_CAPS: StaffSectionCap[] = [
  { section: 'crm_facebook_ads', action: 'view' },
  { section: 'crm_agency', action: 'configure' },
];

export const META_ADMIN_CAPS: StaffSectionCap[] = [
  ...MEDIA_BUYER_CAPS,
  { section: 'meta_campaign_write', action: 'approve' },
  { section: 'crm_agency', action: 'configure' },
];

export function hasMetaCap(caps: StaffSectionCap[], section: string, action: string): boolean {
  return caps.some((c) => c.section === section && c.action === action);
}

export function canApproveCampaignWrite(caps: StaffSectionCap[]): boolean {
  return hasMetaCap(caps, 'meta_campaign_write', 'approve');
}

export function canConfigureTrackingRules(caps: StaffSectionCap[]): boolean {
  return hasMetaCap(caps, 'crm_agency', 'configure');
}

export function canSubmitCampaignWrite(caps: StaffSectionCap[]): boolean {
  return hasMetaCap(caps, 'meta_campaign_write', 'view') || hasMetaCap(caps, 'crm_board', 'edit');
}

/**
 * Role templates from spec v2.6 section 1.4. Tenants assign people; nobody is seeded.
 * The `*:view` and `meta_agent_audit:export` names for the C20 pages and `meta_agent_chat:read` for the C21
 * chat page are PROPOSED names (Q-N10, owner decides). This constant is the one place that says who may open which page.
 */
export const TENANT_ROLE_TEMPLATES: Record<string, readonly string[]> = {
  admin_tenant: [
    'meta_agent:configure',
    'meta_policy:edit',
    'meta_killswitch:tenant',
    'tenant_users:manage',
    'meta_agent_rec:view',
    'meta_agent_rec:decide',
    'meta_agent_autonomy:manage',
    'meta_agent_pin:write',
    'meta_agent_memory:read',
    'meta_agent_memory:write',
    'meta_agent_memory:forget',
    'meta_agent_settings:view',
    'meta_agent_preflight:view',
    'meta_agent_audit:view',
    'meta_agent_audit:export',
    'meta_agent_chat:read',
    'content_calendar_hours:manage',
    'content_delegation:manage',
    'content:expedite_ca3',
    'content:crisis_mode',
    'content_channel:view',
    'content_channel:manage',
    'content_publish:view',
    'content_publish:manage',
    'content_kill:view',
    'content_kill:activate',
    'content_kill:deactivate',
    'content_breaker:reset',
    'content_post:request',
    'content_post:execute',
    'content_insights:view',
    'content_boost:propose',
    'content_ca1_auto:view',
    'content_ca1_auto:manage',
    'content_ca1_auto:quick_takedown',
  ],
  approver: [
    'meta_campaign_write:approve_high',
    'content:approve_ca3',
    'content:takedown',
    'content_kill:view',
    'content_kill:activate',
    'content_kill:deactivate',
    'content_post:execute',
    'content_insights:view',
    'content_ca1_auto:view',
    'content_ca1_auto:quick_takedown',
    'kb_source:approve',
    'meta_agent_rec:view',
    'meta_agent_rec:decide',
    'meta_agent_autonomy:manage',
    'meta_agent_pin:write',
    'meta_agent_memory:read',
    'meta_agent_memory:forget',
    'meta_agent_settings:view',
    'meta_agent_preflight:view',
    'meta_agent_chat:read',
  ],
  media_buyer: [
    'meta_campaign_write:approve',
    'meta_object:pin',
    'meta_agent_autonomy:lower',
    'meta_agent_pin:write',
    'meta_agent_memory:read',
    'meta_agent_settings:view',
    'meta_agent_chat:read',
  ],
  account_manager: [
    'meta_intelligence:view',
    'meta_report:send',
    'content:approve_ca2_am',
    'content_kill:view',
    'content_kill:activate',
    'content_post:request',
    'content_insights:view',
    'content_boost:propose',
    'content_ca1_auto:view',
    'content_ca1_auto:quick_takedown',
    'meta_agent_preflight:declare',
    'meta_agent_preflight:view',
    'meta_agent_memory:read',
    'meta_agent_memory:write',
    'meta_agent_chat:read',
  ],
  client_viewer: ['client_portal:read'],
  client_approver: ['client_budget:approve', 'content:approve_ca3', 'kb_source:approve'],
  // Content Agent E2: same caps as the editor row of tenant_role_templates after the E2 migration.
  editor: [
    'content:approve_ca1',
    'content:approve_ca2_editor',
    'content_calendar:manage',
    'content_kill:view',
    'content_kill:activate',
    'content_post:request',
    'content_insights:view',
    'content_boost:propose',
    'content_ca1_auto:view',
    'content_ca1_auto:manage',
    'content_ca1_auto:quick_takedown',
  ],
};

export function decideTenantRole(input: {
  enabled: boolean;
  sessionTenant: string | null;
  resourceTenant: string;
  caps: readonly string[];
  cap: string;
}): { allowed: boolean; error: string | null } {
  if (!input.enabled) return { allowed: true, error: null };
  if (!input.sessionTenant || input.sessionTenant !== input.resourceTenant) {
    return { allowed: false, error: 'tenant_scope_denied' };
  }
  if (!input.caps.includes(input.cap)) {
    return { allowed: false, error: 'role_denied' };
  }
  return { allowed: true, error: null };
}
