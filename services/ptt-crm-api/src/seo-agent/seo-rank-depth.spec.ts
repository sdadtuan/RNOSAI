import { DATAFORSEO_USD_PER_DEPTH_100_TASK, DATAFORSEO_USD_PER_TASK } from './seo-pricing';
import { executeSeoNode } from './seo-nodes';
import { top100Label, topBand } from './seo-rank-depth';

const site = {
  id: 's', domain: 'example.test', baseUrl: 'https://example.test/', sitemapUrl: null, gscProperty: null,
  industry: null, brandNames: [], brandDomains: ['example.test'], competitors: [], ownerAuthorized: true,
  maxUrls: 10, name: 'ex', urlPattern: null, sitemapHosts: [],
};

describe('GĐ2-F depth 100', () => {
  const previous = process.env.SEO_RANK_DEPTH_100_ENABLED;
  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_RANK_DEPTH_100_ENABLED;
    else process.env.SEO_RANK_DEPTH_100_ENABLED = previous;
  });

  it('keeps stored depth when the flag is off and sends depth 100 for the first tracked keywords when on', async () => {
    const bodies: string[] = [];
    const http = async (req: { body?: string }) => {
      bodies.push(String(req.body || ''));
      return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ result: [{ cost: 0.002, items: Array.from({ length: 12 }, (_, i) => ({ type: 'organic', rank_absolute: i + 1, url: `https://example.test/${i}` })) }] }] }) };
    };
    const store = {
      seeds: [], ranks: [], measuredToday: [],
      rankKeywords: [{ id: '1', keyword: 'spa', targetUrl: null, device: 'desktop', depth: 30, locationCode: 2704, languageCode: 'vi' }],
    };
    delete process.env.SEO_RANK_DEPTH_100_ENABLED;
    const off = await executeSeoNode({
      nodeType: 'seo_rank_tracking', config: {}, site: site as never, store: store as never,
      env: { SEO_DATAFORSEO_LOGIN: 'x', SEO_DATAFORSEO_PASSWORD: 'y' }, http: http as never,
      budget: async () => ({ allow: true, warn: false }),
    });
    expect(bodies[0]).toContain('"depth":30');
    expect((off.output.rows as Array<{ top10: string[]; depthUsed: number | null }>)[0].top10).toHaveLength(10);
    expect((off.output.rows as Array<{ depthUsed: number | null }>)[0].depthUsed).toBeNull();

    process.env.SEO_RANK_DEPTH_100_ENABLED = '1';
    bodies.length = 0;
    const reserved: number[] = [];
    const on = await executeSeoNode({
      nodeType: 'seo_rank_tracking', config: {}, site: site as never, store: store as never,
      env: { SEO_DATAFORSEO_LOGIN: 'x', SEO_DATAFORSEO_PASSWORD: 'y', SEO_RANK_DEPTH_100_ENABLED: '1' }, http: http as never,
      budget: async (_provider: string, costUsd: number) => {
        reserved.push(costUsd);
        return { allow: true, warn: false };
      },
    });
    expect(reserved).toContain(DATAFORSEO_USD_PER_DEPTH_100_TASK);
    expect(reserved).not.toContain(DATAFORSEO_USD_PER_TASK);
    expect(DATAFORSEO_USD_PER_DEPTH_100_TASK).not.toBe(DATAFORSEO_USD_PER_TASK);
    expect(bodies[0]).toContain('"depth":100');
    expect((on.output.rows as Array<{ top10: string[] }>)[0].top10).toHaveLength(10);
    expect(on.costs[0].costUsd).toBeCloseTo(0.002);
  });

  it('does not count Top 100 when depth is 30', () => {
    expect(topBand(12, 100)).toBe(true);
    expect(top100Label(30).reason).toBe('độ sâu kiểm tra chưa đủ 100');
    expect(top100Label(100).countReady).toBe(true);
  });
});
