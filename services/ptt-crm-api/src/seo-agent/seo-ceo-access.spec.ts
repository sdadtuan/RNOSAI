import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { StaffSeoApproverGuard } from './guards/staff-seo-approver.guard';
import { SeoAgentController } from './seo-agent.controller';
import { SeoAgentService } from './seo-agent.service';
import { decideAgentItem } from './seo-approval.util';
import { isSeoApprover } from './seo-approver.util';
import { parseSeoImport } from './seo-excel-import';

jest.mock('./seo-excel-import', () => ({ parseSeoImport: jest.fn() }));

const RESTRICTED = { restricted: true, allowedClientIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] };
const CEO_VIEW_CAPS = [
  { section: 'crm_seo_aeo', action: 'view' },
  { section: 'crm_seo_aeo_reports', action: 'view' },
  { section: 'crm_seo_aeo_technical', action: 'view' },
];

function context() {
  return { switchToHttp: () => ({ getRequest: () => ({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } }) }) } as never;
}

function staffAuth(positionCode: string) {
  return { me: async () => ({ caps: CEO_VIEW_CAPS, email: 'ceo@ptt.test', position_code: positionCode }) } as never;
}

describe('CEO keeps the SEO and automation approver rights', () => {
  it.each(['ceo', 'ceo-01', 'CEO_HN'])('%s is both SEO approver and automation approver', async (code) => {
    expect(isSeoApprover(code)).toBe(true);
    expect(isAutomationApprover(code)).toBe(true);
    await expect(new StaffSeoApproverGuard(staffAuth(code)).canActivate(context())).resolves.toBe(true);
    await expect(new StaffAutomationApproverGuard(staffAuth(code)).canActivate(context())).resolves.toBe(true);
  });

  it.each(['ceos', 'ceo1', 'admin'])('%s is neither', (code) => {
    expect(isSeoApprover(code)).toBe(false);
    expect(isAutomationApprover(code)).toBe(false);
  });

  it('lets ceo-01 decide an SEO Agent item', () => {
    const now = new Date('2026-12-22T00:00:00.000Z');
    const base = { status: 'pending', expiresAt: new Date(now.getTime() + 3600_000), now, note: null };
    expect(decideAgentItem({ ...base, positionCode: 'ceo-01', decision: 'approved' })).toMatchObject({ ok: true, nextStatus: 'approved' });
  });

  it('still lets ceo-01 set the global cost caps on import', async () => {
    const parse = parseSeoImport as jest.MockedFunction<typeof parseSeoImport>;
    parse.mockResolvedValue({
      bundles: [{ customerId: '42', customerName: 'Khach', clientId: null, projectId: null, projectName: 'Du an', workflows: [], caps: [{ provider: 'all', dailyCapUsd: 5 }] }],
      errors: [],
      warnings: [],
      summary: {},
    } as never);
    const out = await new SeoAgentService({} as never).previewImport(Buffer.from(''), 'ceo-01');
    expect(out.summary).toMatchObject({ caps_to_apply: 1, caps_skipped: 0 });
  });
});

describe('SEO Agent controller and CEO with view-only caps', () => {
  function controller(positionCode: string) {
    const seo = {
      budgetPreview: jest.fn(async () => ({ ai_daily_cap_usd: 5, dataforseo_daily_cap_usd: null })),
      searchCustomers: jest.fn(async () => []),
    };
    const ctrl = new SeoAgentController(
      seo as never,
      { resolveForRequest: async () => RESTRICTED } as never,
      staffAuth(positionCode),
      {} as never,
    );
    return { ctrl, seo, req: { staffUser: { sub: '1' } } as never };
  }

  it.each(['ceo', 'ceo-01'])('%s onboards across clients and reads the budget preview', async (code) => {
    const { ctrl, seo, req } = controller(code);
    await ctrl.customers(req, '');
    expect(seo.searchCustomers).toHaveBeenCalledWith('', RESTRICTED, true);
    await expect(ctrl.budgetPreview(req)).resolves.toMatchObject({ data: { ai_daily_cap_usd: 5 } });
  });

  it('a non-CEO with the same view-only caps does not onboard across clients', async () => {
    const { ctrl, seo, req } = controller('ce');
    await ctrl.customers(req, '');
    expect(seo.searchCustomers).toHaveBeenCalledWith('', RESTRICTED, false);
  });
});
