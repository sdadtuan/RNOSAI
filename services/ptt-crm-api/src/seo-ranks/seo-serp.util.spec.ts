import { fetchSerpResults } from './seo-serp.util';

describe('SEO SERP fetch', () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env.PTT_SERP_PROVIDER = original.PTT_SERP_PROVIDER;
    process.env.SERPAPI_API_KEY = original.SERPAPI_API_KEY;
    process.env.PTT_SERPAPI_API_KEY = original.PTT_SERPAPI_API_KEY;
    process.env.DATAFORSEO_LOGIN = original.DATAFORSEO_LOGIN;
    process.env.DATAFORSEO_PASSWORD = original.DATAFORSEO_PASSWORD;
  });

  it('UAT-25 returns unconfigured instead of stub ranks', async () => {
    process.env.PTT_SERP_PROVIDER = 'stub';
    const out = await fetchSerpResults('thiet ke website', 'example.test');
    expect(out.source).toBe('unconfigured');
    expect(out.results).toEqual([]);
    expect(out.error).toBe('Chưa cấu hình nguồn SERP');
  });
});
