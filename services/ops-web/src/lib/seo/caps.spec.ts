import { describe, expect, it } from 'vitest';
import type { StoredStaffUser } from '@/lib/auth';
import {
  canApproveSeo,
  canConfigureSeoSettings,
  canViewSeoAeo,
  canViewSeoAutomations,
  canViewSeoBi,
  canViewSeoClientWorkspace,
  canViewSeoCms,
  canViewSeoContent,
  canViewSeoGateA,
  canViewSeoGovernance,
  canViewSeoHub,
  canViewSeoReports,
  canViewSeoStrategy,
  canViewSeoTechnical,
  canWriteSeo,
  canWriteSeoTechnical,
  isSeoAccountManager,
  isSeoApprover,
} from './caps';

/** ACM / KD-01 handover default: agency only, no crm_seo_aeo* section. */
const AGENCY_CAPS = ['create', 'edit', 'export', 'view'].map((action) => ({ section: 'crm_agency', action }));

function staff(position_code: string, caps = AGENCY_CAPS, extra: Partial<StoredStaffUser> = {}): StoredStaffUser {
  return { id: '1', email: 'x@pttads.vn', display_name: 'X', position_id: 1, position_code, caps, ...extra };
}

const ALL_SEO_CHECKS = {
  canViewSeoHub,
  canViewSeoClientWorkspace,
  canConfigureSeoSettings,
  canWriteSeo,
  canApproveSeo,
  canViewSeoTechnical,
  canWriteSeoTechnical,
  canViewSeoReports,
  canViewSeoContent,
  canViewSeoGovernance,
  canViewSeoStrategy,
  canViewSeoAeo,
  canViewSeoAutomations,
  canViewSeoBi,
  canViewSeoCms,
  canViewSeoGateA,
};

describe('SEO caps for Account Manager', () => {
  it.each(['acm', 'ACM', 'KD-01', 'kd-01', 'kd01'])('%s passes every SEO check with agency caps only', (code) => {
    const user = staff(code);
    expect(isSeoAccountManager(user)).toBe(true);
    for (const [name, check] of Object.entries(ALL_SEO_CHECKS)) {
      expect([name, check(user)]).toEqual([name, true]);
    }
  });

  it('keeps AE on agency caps out of SEO, as before', () => {
    const ae = staff('ae');
    expect(isSeoAccountManager(ae)).toBe(false);
    for (const [name, check] of Object.entries(ALL_SEO_CHECKS)) {
      expect([name, check(ae)]).toEqual([name, false]);
    }
  });

  it('keeps cap-based checks for other positions', () => {
    const writer = staff('ce', [{ section: 'crm_seo_aeo_write', action: 'edit' }, { section: 'crm_seo_aeo_write', action: 'view' }]);
    expect(canViewSeoHub(writer)).toBe(true);
    expect(canWriteSeo(writer)).toBe(true);
    expect(canConfigureSeoSettings(writer)).toBe(false);
    expect(canApproveSeo(writer)).toBe(false);
    expect(canViewSeoHub(null)).toBe(false);
  });
});

describe('isSeoApprover', () => {
  it('is the server automation flag or Account Manager', () => {
    expect(isSeoApprover(staff('acm'))).toBe(true);
    expect(isSeoApprover(staff('KD-01'))).toBe(true);
    expect(isSeoApprover(staff('ceo', [], { is_automation_approver: true }))).toBe(true);
    expect(isSeoApprover(staff('mkl', [], { is_automation_approver: true }))).toBe(true);
    expect(isSeoApprover(staff('ae'))).toBe(false);
    expect(isSeoApprover(staff('mkl', []))).toBe(false);
    expect(isSeoApprover(null)).toBe(false);
  });
});
