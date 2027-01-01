import { SeoBacklinksService } from './seo-backlinks.service';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };

describe('GĐ2-B backlink screen and report', () => {
  const previous = process.env.SEO_COMPETITOR_ENABLED;
  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });

  it('matches the report reader and shows missing backlinks without a zero', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const service = new SeoBacklinksService(
      { tableReady: async () => true, list: async () => [] } as never,
      { siteForCustomer: async () => ({ siteId: 's', domain: 'client.test' }), list: async () => [] } as never,
      { listSourceStatus: async () => [{ source: 'dataforseo_backlinks', status: 'vượt ngân sách' }], listManualInputs: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    const blocked = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('network blocked')));
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    const report = await service.readBacklinksForReport('5', '2026-12', OPEN);
    expect(report).toEqual(screen);
    expect(screen.label).toBe('Chưa có dữ liệu');
    expect(screen.reason).toBe('vượt ngân sách');
    expect(screen.rows).toEqual([]);
    blocked.mockRestore();
  });

  it('labels a stored DataForSEO rank as Domain Rank (DataForSEO)', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const service = new SeoBacklinksService(
      {
        tableReady: async () => true,
        list: async () => [{
          id: '1', domain: 'client.test', role: 'client', backlinks: 4, referring_domains: 2,
          referring_domains_dofollow: 1, dofollow_ratio: 0.5, domain_rank: 20, domain_rank_scale: '0-1000',
          source: 'dataforseo', manual_input_id: null, fetched_at: '2026-12-02',
        }],
      } as never,
      { list: async () => [] } as never,
      { listSourceStatus: async () => [], listManualInputs: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    const report = await service.readBacklinksForReport('5', '2026-12', OPEN);
    expect(report.rows).toEqual(screen.rows);
    expect(screen.rows[0].rank_label).toBe('Domain Rank (DataForSEO)');
    expect(screen.rows[0].rank_label).not.toMatch(/\bDR\b/);
  });
});
