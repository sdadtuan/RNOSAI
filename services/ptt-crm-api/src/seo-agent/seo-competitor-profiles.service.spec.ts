import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { SeoCompetitorProfilesService } from './seo-competitor-profiles.service';
import { CompetitorProfileRow } from './seo-competitor-profiles.repository';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };

function row(partial: Partial<CompetitorProfileRow>): CompetitorProfileRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    customer_id: '5',
    site_id: null,
    domain: 'rival.test',
    name: 'Rival',
    competitor_group: 'trực tiếp',
    selection_reason: '',
    notes: '',
    source: 'manual',
    entered_by: 'seo@ptt.test',
    entered_at: '2026-12-01T00:00:00Z',
    updated_by: 'seo@ptt.test',
    updated_at: '2026-12-01T00:00:00Z',
    approval_status: 'pending',
    approved_by: null,
    approved_at: null,
    active: true,
    ...partial,
  };
}

describe('GĐ2-A competitor profiles', () => {
  const previous = process.env.SEO_COMPETITOR_ENABLED;
  const repo = {
    tableReady: jest.fn(async () => true),
    list: jest.fn(async () => [row({}), row({ id: '22222222-2222-4222-8222-222222222222', domain: 'ok.test', approval_status: 'approved', approved_by: 'ceo@ptt.test' })]),
    get: jest.fn(async () => row({})),
    decide: jest.fn(async (_id: string, decision: string, actor: string) => row({ approval_status: decision, approved_by: actor })),
    siteForCustomer: jest.fn(async () => ({ siteId: 'site', domain: 'client.test', competitors: [{ name: 'Rival', domain: 'rival.test' }] })),
    insertIfAbsent: jest.fn(async () => null),
    update: jest.fn(),
  };
  const monthly = { customerSites: jest.fn(async () => ({ name: 'C', sites: [{ clientId: 'c1' }] })) };
  const service = new SeoCompetitorProfilesService(repo as never, monthly as never);

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });

  it('hides the API when the flag is off', async () => {
    delete process.env.SEO_COMPETITOR_ENABLED;
    await expect(service.readForCustomer('5', '2026-12', OPEN)).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.list).not.toHaveBeenCalled();
  });

  it('keeps unapproved profiles out of comparison and the report reader', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const blocked = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('network blocked')));
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    const report = await service.readProfilesForReport('5', '2026-12', OPEN);
    expect(screen.comparison.map((item) => item.domain)).toEqual(['ok.test']);
    expect(report).toEqual(screen);
    expect(screen.rows).toHaveLength(2);
    blocked.mockRestore();
  });

  it('rejects Account Manager approval and allows CEO', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    await expect(service.decide(row({}).id, 'approved', OPEN, 'am@ptt.test', 'am')).rejects.toBeInstanceOf(ForbiddenException);
    const approved = await service.decide(row({}).id, 'approved', OPEN, 'ceo@ptt.test', 'ceo');
    expect(approved.approval_status).toBe('approved');
    expect(approved.approved_by).toBe('ceo@ptt.test');
  });

  it('does not overwrite a profile that already exists when importing the site', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const out = await service.importFromSite('5', OPEN, 'seo@ptt.test');
    expect(repo.insertIfAbsent).toHaveBeenCalled();
    expect(out.created).toBe(0);
  });
});
