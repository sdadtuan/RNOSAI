import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { StaffSeoApproverGuard, StaffSeoDecisionGuard } from './guards/staff-seo-approver.guard';
import { SeoAgentController } from './seo-agent.controller';
import { SeoAgentService } from './seo-agent.service';
import { decideAgentItem } from './seo-approval.util';
import { parseSeoImport } from './seo-excel-import';

jest.mock('./seo-excel-import', () => ({ parseSeoImport: jest.fn() }));

const OPEN = { restricted: false, allowedClientIds: [] as string[] };
const RESTRICTED = { restricted: true, allowedClientIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] };
const ITEM_ID = '11111111-1111-4111-8111-111111111111';

function bundle() {
  return {
    customerId: '42',
    customerName: 'Khach',
    clientId: null,
    projectId: null,
    projectName: 'Du an SEO',
    workflows: [] as string[],
    caps: [{ provider: 'all', dailyCapUsd: 5 }, { provider: 'dataforseo', dailyCapUsd: 2 }],
  };
}

function importResult() {
  return { bundles: [bundle()], errors: [], warnings: [] as Array<{ sheet: string; row: number; message: string }>, summary: {} };
}

describe('SEO Agent routes that Account Manager now reaches', () => {
  it.each(['siteConfig', 'setPageKey', 'testRun'] as const)('%s uses the SEO approver guard, not the automation one', (route) => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, SeoAgentController.prototype[route]) as unknown[];
    expect(guards).toContain(StaffSeoApproverGuard);
    expect(guards).not.toContain(StaffAutomationApproverGuard);
  });

  it.each(['approve', 'reject'] as const)('%s uses the decision guard so a backup approver can be checked', (route) => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, SeoAgentController.prototype[route]) as unknown[];
    expect(guards).toContain(StaffSeoDecisionGuard);
    expect(guards).not.toContain(StaffAutomationApproverGuard);
  });
});

describe('decideAgentItem with Account Manager', () => {
  const now = new Date('2026-12-22T00:00:00.000Z');
  const base = { status: 'pending', expiresAt: new Date(now.getTime() + 3600_000), now, note: null };

  it.each(['acm', 'KD-01', 'kd01'])('lets %s approve and reject with a note', (code) => {
    expect(decideAgentItem({ ...base, positionCode: code, decision: 'approved' })).toMatchObject({ ok: true, nextStatus: 'approved', siteMutated: false });
    expect(decideAgentItem({ ...base, positionCode: code, decision: 'rejected', note: 'Sai từ khoá' })).toMatchObject({ ok: true, nextStatus: 'rejected' });
  });

  it('keeps the state rules for Account Manager and still refuses AE', () => {
    expect(decideAgentItem({ ...base, positionCode: 'acm', decision: 'rejected', note: ' ' })).toMatchObject({ httpStatus: 400, error: 'reject_note_required' });
    expect(decideAgentItem({ ...base, positionCode: 'acm', decision: 'approved', status: 'approved' })).toMatchObject({ httpStatus: 409, error: 'item_not_pending' });
    expect(decideAgentItem({ ...base, positionCode: 'acm', decision: 'approved', expiresAt: now })).toMatchObject({ httpStatus: 409, error: 'item_expired' });
    expect(decideAgentItem({ ...base, positionCode: 'ae', decision: 'approved' })).toMatchObject({ httpStatus: 403, error: 'approver_required' });
  });

  it('records an Account Manager decision through the service and keeps the client scope', async () => {
    const item = {
      id: ITEM_ID,
      kind: 'proposal',
      status: 'pending',
      proposal_type: 'schema_jsonld',
      client_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    };
    const repo = { getItem: jest.fn(async () => item), decideItem: jest.fn(async () => undefined) };
    const service = new SeoAgentService(repo as never);
    const decided = await service.decide(ITEM_ID, OPEN, 'acm', 'approved', null, 'am@ptt.test');
    expect(decided?.status).toBe('approved');
    expect(repo.decideItem).toHaveBeenCalledWith(ITEM_ID, 'approved', 'am@ptt.test', null);

    repo.decideItem.mockClear();
    await expect(service.decide(ITEM_ID, RESTRICTED, 'acm', 'approved', null, 'am@ptt.test')).rejects.toMatchObject({
      status: 403,
      response: { error: 'client_scope_denied' },
    });
    await expect(service.decide(ITEM_ID, OPEN, 'ae', 'approved', null, 'ae@ptt.test')).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.decideItem).not.toHaveBeenCalled();
  });
});

describe('global cost caps stay CEO / MKL', () => {
  const parse = parseSeoImport as jest.MockedFunction<typeof parseSeoImport>;

  beforeEach(() => {
    parse.mockReset();
    parse.mockImplementation(async () => importResult() as never);
  });

  it('previewImport skips the caps for Account Manager and applies them for CEO', async () => {
    const service = new SeoAgentService({} as never);
    const am = await service.previewImport(Buffer.from(''), 'acm');
    expect(am.summary).toMatchObject({ caps_to_apply: 0, caps_skipped: 2 });
    expect(am.warnings.map((w) => w.message)).toContain('bỏ qua: chỉ CEO/MKL đặt trần');
    const ceo = await service.previewImport(Buffer.from(''), 'ceo');
    expect(ceo.summary).toMatchObject({ caps_to_apply: 2, caps_skipped: 0 });
  });

  it('commitImport saves the site for Account Manager without touching the caps', async () => {
    const saveOnboarding = jest.fn(async () => ({ siteId: 's1', projectId: 'p1', workflowIds: [] }));
    const service = new SeoAgentService({ resolveExistingClient: async () => null, saveOnboarding } as never);
    const am = await service.commitImport(Buffer.from(''), OPEN, 'am@ptt.test', 'kd-01');
    expect(am.sites).toEqual([expect.objectContaining({ siteId: 's1', status: 'draft' })]);
    expect(saveOnboarding).toHaveBeenLastCalledWith(expect.anything(), [], 'am@ptt.test', []);
    await service.commitImport(Buffer.from(''), OPEN, 'mkl@ptt.test', 'mkl');
    expect(saveOnboarding).toHaveBeenLastCalledWith(expect.anything(), [], 'mkl@ptt.test', [
      { provider: 'all', dailyCapUsd: 5 },
      { provider: 'dataforseo', dailyCapUsd: 2 },
    ]);
  });

  it('onboarding lets Account Manager save a site but not set a cap', async () => {
    const saveOnboarding = jest.fn(async () => ({ siteId: 's1', projectId: 'p1', workflowIds: [] }));
    const service = new SeoAgentService({ resolveExistingClient: async () => null, saveOnboarding } as never);
    const plain = { ...bundle(), aiDailyCapUsd: null, dataforseoDailyCapUsd: null };
    await expect(service.onboard(plain as never, OPEN, 'am@ptt.test', 'acm')).resolves.toMatchObject({ siteId: 's1' });
    expect(saveOnboarding).toHaveBeenLastCalledWith(expect.anything(), [], 'am@ptt.test', []);
    await expect(service.onboard({ ...plain, aiDailyCapUsd: 5 } as never, OPEN, 'am@ptt.test', 'acm')).rejects.toMatchObject({
      status: 403,
      response: { error: 'approver_required' },
    });
    await expect(service.onboard({ ...plain, dataforseoDailyCapUsd: 1 } as never, OPEN, 'ceo@ptt.test', 'ceo')).resolves.toMatchObject({ siteId: 's1' });
    expect(saveOnboarding).toHaveBeenLastCalledWith(expect.anything(), [], 'ceo@ptt.test', [{ provider: 'dataforseo', dailyCapUsd: 1 }]);
  });
});

describe('SEO Agent controller and Account Manager', () => {
  function controller(positionCode: string, caps: Array<{ section: string; action: string }> = []) {
    const seo = {
      budgetPreview: jest.fn(async () => ({ ai_daily_cap_usd: 5, dataforseo_daily_cap_usd: null })),
      searchCustomers: jest.fn(async () => []),
      customerProjects: jest.fn(async () => ({ available: true, projects: [] })),
    };
    const ctrl = new SeoAgentController(
      seo as never,
      { resolveForRequest: async () => RESTRICTED } as never,
      { me: async () => ({ caps, email: 'x@ptt.test', position_code: positionCode }) } as never,
      {} as never,
    );
    return { ctrl, seo, req: { staffUser: { sub: '1' } } as never };
  }

  it.each(['acm', 'KD-01', 'kd01', 'ceo', 'mkl', 'super-admin'])('budget-preview is readable by %s', async (code) => {
    const { ctrl, req } = controller(code);
    await expect(ctrl.budgetPreview(req)).resolves.toMatchObject({ data: { ai_daily_cap_usd: 5 } });
  });

  it('budget-preview still refuses AE', async () => {
    const { ctrl, req } = controller('ae');
    await expect(ctrl.budgetPreview(req)).rejects.toMatchObject({ status: 403, response: { error: 'budget_preview_denied' } });
  });

  it('treats Account Manager as able to onboard across clients, AE stays inside its scope', async () => {
    const am = controller('kd-01');
    await am.ctrl.customers(am.req, '');
    await am.ctrl.customerProjects(am.req, '99');
    expect(am.seo.searchCustomers).toHaveBeenCalledWith('', RESTRICTED, true);
    expect(am.seo.customerProjects).toHaveBeenCalledWith('99', RESTRICTED, true);
    const ae = controller('ae', [{ section: 'crm_agency', action: 'view' }]);
    await ae.ctrl.customers(ae.req, '');
    expect(ae.seo.searchCustomers).toHaveBeenCalledWith('', RESTRICTED, false);
  });
});
