import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';

describe('GĐ2-C metrics reader', () => {
  it('says there is no rank check in the period and matches the report reader', async () => {
    const previous = process.env.SEO_COMPETITOR_ENABLED;
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const service = new SeoCompetitorMetricsService(
      {
        tablesReady: async () => true,
        latestRanks: async () => [],
        listGaps: async () => [],
        listTraffic: async () => [],
      } as never,
      { siteForCustomer: async () => ({ siteId: 's', domain: 'client.test' }), list: async () => [] } as never,
      { listSourceStatus: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    const scope = { restricted: false, allowedClientIds: [] as string[] };
    const screen = await service.readForCustomer('5', '2026-12', scope);
    const report = await service.readMetricsForReport('5', '2026-12', scope);
    expect(screen.gapReason).toBe('chưa có lần kiểm thứ hạng trong kỳ');
    expect(report).toEqual(screen);
    expect(screen.gaps).toEqual([]);
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });

  it('returns a gap only while the competitor profile is still approved and active', async () => {
    const previous = process.env.SEO_COMPETITOR_ENABLED;
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const service = new SeoCompetitorMetricsService(
      {
        tablesReady: async () => true,
        latestRanks: async () => [{ keyword: 'spa', rank: 12, checkDate: '2026-12-02', top10: ['https://rival.test/a'] }],
        listGaps: async () => [
          { keyword: 'spa', client_rank: 12, competitor_domain: 'rival.test', competitor_position: 1, rank_check_date: '2026-12-02', source: 'seo_agent_rank_history', computed_at: '2026-12-02' },
          { keyword: 'spa', client_rank: 12, competitor_domain: 'old.test', competitor_position: 2, rank_check_date: '2026-12-02', source: 'seo_agent_rank_history', computed_at: '2026-12-02' },
        ],
        listTraffic: async () => [],
      } as never,
      {
        siteForCustomer: async () => ({ siteId: 's', domain: 'client.test' }),
        list: async () => [
          { domain: 'rival.test', approval_status: 'approved', active: true },
          { domain: 'old.test', approval_status: 'approved', active: false },
        ],
      } as never,
      { listSourceStatus: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    const scope = { restricted: false, allowedClientIds: [] as string[] };
    const screen = await service.readForCustomer('5', '2026-12', scope);
    expect(screen.gaps.map((row: { competitor_domain: string }) => row.competitor_domain)).toEqual(['rival.test']);
    expect(screen.ranks[0].competitors).toEqual([{ domain: 'rival.test', position: 1 }]);
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });
});

