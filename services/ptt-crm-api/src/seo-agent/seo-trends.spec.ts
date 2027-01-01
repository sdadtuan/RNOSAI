import { assertCompareLabel, defaultCompare, parseTrendsCsv, parseTrendsSeries, trendsWindow } from './seo-trends';
import { SeoTrendsService } from './seo-trends.service';
import { DATAFORSEO_USD_PER_TASK } from './seo-pricing';

describe('GĐ2-E trends', () => {
  it('requires a comparison period and defaults to the same month last year', () => {
    expect(defaultCompare('2026-12')).toEqual({ label: '2026-12 so với 2025-12', from: '2025-12-01', to: '2025-12-31' });
    expect(() => assertCompareLabel('')).toThrow('compare_period_required');
    expect(assertCompareLabel('2026-12 so với 2025-12')).toBe('2026-12 so với 2025-12');
  });

  it('treats an empty Trends payload as missing data', () => {
    expect(parseTrendsSeries(JSON.stringify({ tasks: [{ result: [] }] }))).toBeNull();
    expect(parseTrendsSeries('not-json')).toBeNull();
  });

  it('parses a Trends CSV into a series and asks for about 12 months', () => {
    expect(parseTrendsCsv('keyword,value\nspa,10\nmassage,4')).toEqual([
      { keyword: 'spa', date: null, value: 10 },
      { keyword: 'massage', date: null, value: 4 },
    ]);
    expect(trendsWindow('2026-12')).toEqual({ date_from: '2026-01-01', date_to: '2026-12-31' });
  });

  it('settles Trends with the DataForSEO response cost and releases when the call throws', async () => {
    const previous = process.env.SEO_TRENDS_ENABLED;
    process.env.SEO_TRENDS_ENABLED = '1';
    const settled: number[] = [];
    const released: number[] = [];
    const budget = async () => ({
      allow: true,
      settle: async (cost: number) => { settled.push(cost); },
      release: async () => { released.push(1); },
    });
    const service = trendsService();
    const ok = await service.runJob({
      customerId: '5',
      period: '2026-12',
      keywords: ['spa'],
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ cost: 0.011, result: [{ items: [{ type: 'google_trends_graph' }] }] }] }),
      }),
      budget,
    });
    expect(ok.status).toBe('ok');
    expect(ok.costUsd).toBe(0.011);
    expect(settled).toEqual([0.011]);

    settled.length = 0;
    const missing = await trendsService().runJob({
      customerId: '5',
      period: '2026-12',
      keywords: ['spa'],
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ result: [{ items: [{ type: 'google_trends_graph' }] }] }] }),
      }),
      budget,
    });
    expect(missing.costUsd).toBe(DATAFORSEO_USD_PER_TASK);
    expect(settled).toEqual([DATAFORSEO_USD_PER_TASK]);

    const failed = await trendsService().runJob({
      customerId: '5',
      period: '2026-12',
      keywords: ['spa'],
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => { throw new Error('trends down'); },
      budget,
    });
    expect(failed.status).toBe('lỗi nguồn');
    expect(released).toEqual([1]);
    if (previous === undefined) delete process.env.SEO_TRENDS_ENABLED;
    else process.env.SEO_TRENDS_ENABLED = previous;
  });
});

function trendsService(): SeoTrendsService {
  const service = new SeoTrendsService(
    { databaseUrl: 'postgresql://unused' } as never,
    {
      upsertSourceStatus: async () => ({}),
      listManualInputs: async () => [],
    } as never,
    { customerSites: async () => ({ name: 'X', sites: [] }) } as never,
  );
  (service as unknown as { pool: { query: (sql: string) => Promise<{ rows: unknown[] }> } }).pool = {
    query: async (sql: string) => {
      if (sql.includes('to_regclass')) return { rows: [{ name: 'seo_trends_snapshots' }] };
      return { rows: [] };
    },
  };
  return service;
}

