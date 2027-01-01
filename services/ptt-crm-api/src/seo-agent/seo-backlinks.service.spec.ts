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
      { tableReady: async () => true, siteForCustomer: async () => ({ siteId: 's', domain: 'client.test' }), list: async () => [] } as never,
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
      { tableReady: async () => true, list: async () => [] } as never,
      { listSourceStatus: async () => [], listManualInputs: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    const report = await service.readBacklinksForReport('5', '2026-12', OPEN);
    expect(report.rows).toEqual(screen.rows);
    expect(screen.rows[0].rank_label).toBe('Domain Rank (DataForSEO)');
    expect(screen.rows[0].rank_label).not.toMatch(/\bDR\b/);
  });

  it('drops a CSV snapshot when the manual input is no longer approved and drops an inactive competitor', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const service = new SeoBacklinksService(
      {
        tableReady: async () => true,
        list: async () => [
          {
            id: 'csv', domain: 'client.test', role: 'client', backlinks: 4, referring_domains: 2,
            referring_domains_dofollow: 1, dofollow_ratio: 0.5, domain_rank: 20, domain_rank_scale: 'manual',
            source: 'manual_csv', manual_input_id: 'm1', fetched_at: '2026-12-02',
          },
          {
            id: 'api', domain: 'rival.test', role: 'competitor', backlinks: 9, referring_domains: 3,
            referring_domains_dofollow: 1, dofollow_ratio: 0.3, domain_rank: 11, domain_rank_scale: '0-1000',
            source: 'dataforseo', manual_input_id: null, fetched_at: '2026-12-02',
          },
        ],
      } as never,
      {
        tableReady: async () => true,
        list: async () => [{ domain: 'rival.test', approval_status: 'approved', active: false }],
      } as never,
      {
        listSourceStatus: async () => [],
        listManualInputs: async () => [{ id: 'm1', input_type: 'competitor_backlinks_csv', approval_status: 'rejected', entered_by: 'seo', entered_at: '2026-12-01', file_name: null }],
      } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    expect(screen.rows).toEqual([]);
    expect(screen.label).toBe('Chưa có dữ liệu');
  });

  it('removes the CSV snapshot when a backlink CSV is rejected', async () => {
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const removed: string[] = [];
    const service = new SeoBacklinksService(
      {
        tableReady: async () => true,
        deleteByManualInput: async (id: string) => { removed.push(id); },
      } as never,
      { list: async () => [] } as never,
      {
        getManualInput: async () => ({ id: 'm1', customer_id: '5', period: '2026-12', input_type: 'competitor_backlinks_csv', approval_status: 'approved', value_json: { rows: [] } }),
        decideManualInput: async () => ({ id: 'm1', approval_status: 'rejected' }),
      } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    await service.decideCsv('m1', 'rejected', OPEN, 'ceo@ptt.test', 'ceo');
    expect(removed).toEqual(['m1']);
  });
});

