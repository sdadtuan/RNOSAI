import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { StaffSectionCap } from '../../staff-auth/staff-auth.types';
import {
  canOnboardSeo,
  staffIsSeoAccountManager,
  StaffSeoApproveGuard,
  StaffSeoReportsGuard,
  StaffSeoSettingsGuard,
  StaffSeoTechnicalGuard,
  StaffSeoViewGuard,
  StaffSeoWriteGuard,
} from './staff-seo-view.guard';

type GuardClass = new (staffAuth: never) => { canActivate(context: ExecutionContext): Promise<boolean> };

const GUARDS: Array<[string, GuardClass]> = [
  ['view', StaffSeoViewGuard],
  ['settings', StaffSeoSettingsGuard],
  ['write', StaffSeoWriteGuard],
  ['approve', StaffSeoApproveGuard],
  ['technical', StaffSeoTechnicalGuard],
  ['reports', StaffSeoReportsGuard],
];

/** ACM / KD-01 handover default: agency only, no crm_seo_aeo* section. */
const AGENCY_CAPS: StaffSectionCap[] = ['create', 'edit', 'export', 'view'].map((action) => ({
  section: 'crm_agency',
  action,
}));

function context(req: object): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext;
}

function run(Guard: GuardClass, me: { position_code?: string | null; caps: StaffSectionCap[] }) {
  const guard = new Guard({ me: async () => me } as never);
  return guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } }));
}

describe('SEO section guards and Account Manager', () => {
  describe.each(GUARDS)('%s guard', (_name, Guard) => {
    it.each(['acm', 'ACM', 'KD-01', 'kd-01', 'kd01', ' KD 01 '])('lets %s through without any SEO section', async (code) => {
      await expect(run(Guard, { position_code: code, caps: [] })).resolves.toBe(true);
      await expect(run(Guard, { position_code: code, caps: AGENCY_CAPS })).resolves.toBe(true);
    });

    it.each(['ae', 'AE', 'ae-01', 'sales', 'mkt-01', 'gdkd', '', null])('still blocks %p with no caps', async (code) => {
      await expect(run(Guard, { position_code: code, caps: [] })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('still passes the internal key and rejects a missing staff user', async () => {
      const guard = new Guard({ me: jest.fn() } as never);
      await expect(guard.canActivate(context({ staffAuthVia: 'internal' }))).resolves.toBe(true);
      await expect(guard.canActivate(context({ staffAuthVia: 'jwt' }))).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  it('keeps AE with agency caps where it was: view and reports yes, settings / write / approve / technical no', async () => {
    const ae = { position_code: 'ae', caps: AGENCY_CAPS };
    await expect(run(StaffSeoViewGuard, ae)).resolves.toBe(true);
    await expect(run(StaffSeoReportsGuard, ae)).resolves.toBe(true);
    for (const Guard of [StaffSeoSettingsGuard, StaffSeoWriteGuard, StaffSeoApproveGuard, StaffSeoTechnicalGuard]) {
      await expect(run(Guard, ae)).rejects.toMatchObject({ status: 403, response: { error: 'missing_cap' } });
    }
  });

  it('keeps cap-based access for every other position', async () => {
    const settings = [{ section: 'crm_seo_aeo_settings', action: 'configure' }];
    await expect(run(StaffSeoSettingsGuard, { position_code: 'ce', caps: settings })).resolves.toBe(true);
    await expect(run(StaffSeoApproveGuard, { position_code: 'ce', caps: settings })).rejects.toBeInstanceOf(ForbiddenException);
    const approve = [{ section: 'crm_seo_aeo_approve', action: 'approve' }];
    await expect(run(StaffSeoApproveGuard, { position_code: 'mkl', caps: approve })).resolves.toBe(true);
  });
});

describe('canOnboardSeo', () => {
  it('treats Account Manager like SEO settings, by position code', () => {
    expect(staffIsSeoAccountManager('KD-01')).toBe(true);
    expect(staffIsSeoAccountManager('mkl')).toBe(false);
    expect(canOnboardSeo([], 'acm')).toBe(true);
    expect(canOnboardSeo(null, 'kd01')).toBe(true);
    expect(canOnboardSeo(AGENCY_CAPS, 'ae')).toBe(false);
    expect(canOnboardSeo([])).toBe(false);
    expect(canOnboardSeo([{ section: 'crm_seo_aeo_settings', action: 'edit' }], 'sales')).toBe(true);
  });
});
