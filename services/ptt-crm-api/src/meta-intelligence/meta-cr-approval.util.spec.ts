import {
  CR_APPROVAL_FLAG,
  CR_APPROVAL_ROLES_BY_RISK,
  crApprovalRisk,
  crFilledSteps,
  crRoleCanSign,
  crRoleForSigner,
  crWriteReadiness,
} from './meta-cr-approval.util';
import { TENANT_ROLE_TEMPLATES } from './meta-rbac.util';

describe('meta-cr-approval.util', () => {
  it('uses the D6 flag name', () => {
    expect(CR_APPROVAL_FLAG).toBe('PTT_META_AGENT_CR_APPROVAL_ENABLED');
  });

  it('matrix only names role templates that exist', () => {
    for (const steps of Object.values(CR_APPROVAL_ROLES_BY_RISK)) {
      for (const step of steps) for (const role of step) expect(TENANT_ROLE_TEMPLATES[role]).toBeDefined();
    }
  });

  it('admin_tenant holds no approve cap but signs the R4 admin step by role', () => {
    expect(TENANT_ROLE_TEMPLATES.admin_tenant.some((cap) => cap.startsWith('meta_campaign_write:approve'))).toBe(false);
    expect(crRoleForSigner('R4', ['admin_tenant'], [])).toBe('admin_tenant');
  });

  it('R2 needs one signer, media buyer first', () => {
    expect(crRoleForSigner('R2', ['approver', 'media_buyer'], [])).toBe('media_buyer');
    expect(crRoleForSigner('R2', ['account_manager'], [])).toBeNull();
    expect(crRoleForSigner('R2', ['media_buyer'], [['u1', 'media_buyer']])).toBeNull();
  });

  it('R3 needs a media buyer and an approver', () => {
    expect(crRoleForSigner('R3', ['approver'], [])).toBe('approver');
    expect(crRoleForSigner('R3', ['media_buyer'], [['u1', 'media_buyer']])).toBeNull();
    expect(crRoleForSigner('R3', ['approver'], [['u1', 'media_buyer']])).toBe('approver');
    expect(crFilledSteps('R3', [['u1', 'media_buyer'], ['u2', 'approver']])).toEqual(['u1', 'u2']);
  });

  it('R4 needs an approver and an admin tenant; media buyer cannot sign', () => {
    expect(crRoleCanSign('R4', ['media_buyer'])).toBe(false);
    expect(crRoleForSigner('R4', ['approver', 'admin_tenant'], [['u1', 'approver']])).toBe('admin_tenant');
    expect(crFilledSteps('R4', [['u1', 'media_buyer']])).toEqual([null, null]);
  });

  it('unknown risk is signed as R4 and the highest risk wins', () => {
    expect(crApprovalRisk(null, undefined)).toBe('R4');
    expect(crApprovalRisk('R2', 'R4')).toBe('R4');
    expect(crApprovalRisk('R3', 'bogus')).toBe('R3');
    expect(crRoleCanSign(null, ['media_buyer'])).toBe(false);
  });

  it('write readiness needs an admin tenant and an approver', () => {
    expect(crWriteReadiness([])).toEqual({
      has_admin: false,
      has_approver: false,
      write_allowed: false,
      missing_roles: ['admin_tenant', 'approver'],
      admin_user_refs: [],
    });
    const ready = crWriteReadiness([['b', 'admin_tenant'], ['a', 'admin_tenant'], ['c', 'approver']]);
    expect(ready.write_allowed).toBe(true);
    expect(ready.admin_user_refs).toEqual(['a', 'b']);
  });
});
