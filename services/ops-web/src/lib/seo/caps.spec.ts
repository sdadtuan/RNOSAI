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
  isCeoUser,
  isSeoAccountManager,
  isSeoApprover,
  isSeoFullAccessUser,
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

/** CEO handover default before full SEO: view only on three SEO sections. */
const CEO_VIEW_CAPS = [
  { section: 'crm_seo_aeo', action: 'view' },
  { section: 'crm_seo_aeo_reports', action: 'view' },
  { section: 'crm_seo_aeo_technical', action: 'view' },
];

describe('SEO caps for CEO', () => {
  it.each(['ceo', 'CEO', 'ceo-01', 'CEO_HN', ' Ceo-01 '])('%s passes every SEO check with view-only caps and with none', (code) => {
    for (const caps of [CEO_VIEW_CAPS, []]) {
      const user = staff(code, caps, { is_automation_approver: true });
      expect(isCeoUser(user)).toBe(true);
      expect(isSeoFullAccessUser(user)).toBe(true);
      for (const [name, check] of Object.entries(ALL_SEO_CHECKS)) {
        expect([name, check(user)]).toEqual([name, true]);
      }
    }
  });

  it.each(['ceos', 'ceo1', 'ceox', 'admin', 'mkl', 'ae'])('does not treat %s as CEO', (code) => {
    const user = staff(code, []);
    expect(isCeoUser(user)).toBe(false);
    expect(isSeoFullAccessUser(user)).toBe(false);
    expect(canViewSeoHub(user)).toBe(false);
  });

  it('keeps a non-CEO with view-only caps at view level', () => {
    const viewer = staff('ce', CEO_VIEW_CAPS);
    expect(canViewSeoHub(viewer)).toBe(true);
    expect(canViewSeoReports(viewer)).toBe(true);
    expect(canConfigureSeoSettings(viewer)).toBe(false);
    expect(canWriteSeo(viewer)).toBe(false);
    expect(canApproveSeo(viewer)).toBe(false);
    expect(canWriteSeoTechnical(viewer)).toBe(false);
  });

  it('keeps isSeoApprover on the server flag for CEO', () => {
    expect(isSeoApprover(staff('ceo-01', CEO_VIEW_CAPS, { is_automation_approver: true }))).toBe(true);
    expect(isSeoApprover(staff('ceo-01', CEO_VIEW_CAPS))).toBe(false);
    expect(isSeoFullAccessUser(null)).toBe(false);
  });
});
