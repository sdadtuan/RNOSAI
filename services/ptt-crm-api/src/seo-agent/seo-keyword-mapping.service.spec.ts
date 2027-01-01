import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };

describe('GĐ2-D mapping screen and report', () => {
  const previous = process.env.SEO_KEYWORD_MAPPING_ENABLED;
  const pending = {
    id: '11111111-1111-4111-8111-111111111111',
    keyword: 'spa',
    target_url: null,
    suggested_url: 'https://a.test/spa',
    suggestion_source: 'rank_target',
    status: 'confirmed',
    confirmed_by: 'seo@ptt.test',
    confirmed_at: '2026-12-02T00:00:00Z',
    approved_by: null,
    approved_at: null,
    entered_by: 'seo@ptt.test',
    entered_at: '2026-12-01T00:00:00Z',
    updated_by: 'seo@ptt.test',
    updated_at: '2026-12-02T00:00:00Z',
    copied_from_period: null,
  };
  const approved = { ...pending, id: '22222222-2222-4222-8222-222222222222', keyword: 'massage', status: 'approved', approved_by: 'ceo@ptt.test', target_url: 'https://a.test/massage' };
  const repo = {
    tableReady: jest.fn(async () => true),
    list: jest.fn(async () => [pending, approved]),
    get: jest.fn(async () => pending),
    decide: jest.fn(),
  };
  const monthly = { customerSites: jest.fn(async () => ({ name: 'C', sites: [{ clientId: null }] })) };
  const service = new SeoKeywordMappingService(repo as never, monthly as never);

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_KEYWORD_MAPPING_ENABLED;
    else process.env.SEO_KEYWORD_MAPPING_ENABLED = previous;
  });

  it('hides mapping when the flag is off', async () => {
    delete process.env.SEO_KEYWORD_MAPPING_ENABLED;
    await expect(service.readForCustomer('5', '2026-12', OPEN)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps the report reader on approved rows and matches those values with the screen', async () => {
    process.env.SEO_KEYWORD_MAPPING_ENABLED = '1';
    const blocked = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('network blocked')));
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    const report = await service.readMappingForReport('5', '2026-12', OPEN);
    expect(screen.rows).toHaveLength(2);
    expect(report.rows).toEqual(screen.approved);
    expect(report.approved).toEqual(screen.approved);
    expect(report.rows[0].target_url).toBe('https://a.test/massage');
    blocked.mockRestore();
  });

  it('rejects Account Manager approval of mapping', async () => {
    process.env.SEO_KEYWORD_MAPPING_ENABLED = '1';
    await expect(service.decide(pending.id, 'approved', OPEN, 'am@ptt.test', 'am')).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.decide).not.toHaveBeenCalled();
  });
});
