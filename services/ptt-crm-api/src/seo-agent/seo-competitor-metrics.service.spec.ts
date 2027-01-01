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
});
