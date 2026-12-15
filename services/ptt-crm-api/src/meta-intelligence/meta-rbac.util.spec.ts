import {
  canApproveCampaignWrite,
  canConfigureTrackingRules,
  canSubmitCampaignWrite,
  decideTenantRole,
  MEDIA_BUYER_CAPS,
  META_ADMIN_CAPS,
  TENANT_ROLE_TEMPLATES,
  TRACKING_CAPS,
} from './meta-rbac.util';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';

describe('meta-rbac.util', () => {
  it('buyer cannot approve campaign write', () => {
    expect(canApproveCampaignWrite(MEDIA_BUYER_CAPS)).toBe(false);
    expect(canSubmitCampaignWrite(MEDIA_BUYER_CAPS)).toBe(true);
  });

  it('tracking can configure rules but not approve writes', () => {
    expect(canConfigureTrackingRules(TRACKING_CAPS)).toBe(true);
    expect(canApproveCampaignWrite(TRACKING_CAPS)).toBe(false);
  });

  it('admin meta caps include approve + configure', () => {
    expect(canApproveCampaignWrite(META_ADMIN_CAPS)).toBe(true);
    expect(canConfigureTrackingRules(META_ADMIN_CAPS)).toBe(true);
  });

  it('flag off does not deny a role', () => {
    expect(
      decideTenantRole({
        enabled: false,
        sessionTenant: TENANT_A,
        resourceTenant: TENANT_B,
        caps: [],
        cap: 'meta_campaign_write:approve_high',
      }).allowed,
    ).toBe(true);
  });

  it('media buyer cannot approve high, and tenant A cannot act for tenant B', () => {
    const buyer = decideTenantRole({
      enabled: true,
      sessionTenant: TENANT_A,
      resourceTenant: TENANT_A,
      caps: TENANT_ROLE_TEMPLATES.media_buyer,
      cap: 'meta_campaign_write:approve_high',
    });
    expect(buyer).toEqual({ allowed: false, error: 'role_denied' });

    const cross = decideTenantRole({
      enabled: true,
      sessionTenant: TENANT_A,
      resourceTenant: TENANT_B,
      caps: TENANT_ROLE_TEMPLATES.admin_tenant,
      cap: 'tenant_users:manage',
    });
    expect(cross).toEqual({ allowed: false, error: 'tenant_scope_denied' });

    const admin = decideTenantRole({
      enabled: true,
      sessionTenant: TENANT_A,
      resourceTenant: TENANT_A,
      caps: TENANT_ROLE_TEMPLATES.admin_tenant,
      cap: 'tenant_users:manage',
    });
    expect(admin.allowed).toBe(true);
  });
});
