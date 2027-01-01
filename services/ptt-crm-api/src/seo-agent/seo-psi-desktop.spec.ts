import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { pagespeedReserveCount } from './seo-providers';
import { httpsFromCrawl } from './seo-https.util';

const site: SeoSiteContext = {
  id: 'site-1',
  domain: 'example.test',
  baseUrl: 'https://example.test',
  sitemapUrl: 'https://example.test/sitemap.xml',
  gscProperty: 'sc-domain:example.test',
  industry: 'spa',
  brandNames: ['Example'],
  brandDomains: ['example.test'],
  competitors: [],
  ownerAuthorized: true,
  maxUrls: 20,
  name: 'Example',
};

function emptyStore(): SeoWorkStore {
  return {
    pages: [{ url: 'https://example.test/key', title: 'k', h1: 'k', excerpt: '', inlinks: 1, isOrphan: false, isKey: true }],
    prompts: [],
    seeds: [],
    entity: null,
    auditCodes: [],
    issues: [],
    ranks: [],
    geo: [],
    proposalsPending: 0,
    customerName: 'Example',
    knownPages: [],
  };
}

function psiBody(strategy: string): string {
  const desktop = strategy === 'desktop';
  return JSON.stringify({
    lighthouseResult: {
      categories: { performance: { score: desktop ? 0.95 : 0.7 } },
      audits: {
        'largest-contentful-paint': { numericValue: desktop ? 1100 : 2400 },
        'cumulative-layout-shift': { numericValue: desktop ? 0.01 : 0.08 },
        'interaction-to-next-paint': { numericValue: desktop ? 60 : 180 },
      },
    },
    loadingExperience: {
      metrics: {
        LARGEST_CONTENTFUL_PAINT_MS: { percentile: desktop ? 1400 : 2600 },
        INTERACTION_TO_NEXT_PAINT: { percentile: desktop ? 90 : 200 },
        CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: desktop ? 4 : 15 },
      },
    },
  });
}

describe('WF02 PSI desktop flag', () => {
  it('calls mobile only while SEO_PSI_DESKTOP_ENABLED is off', async () => {
    const urls: string[] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: emptyStore(),
      env: { SEO_PAGESPEED_API_KEY: 'psi' },
      http: async (req) => {
        urls.push(req.url);
        return { status: 200, headers: {}, body: psiBody('mobile') };
      },
      budget: async () => ({ allow: true, warn: false }),
      sleep: async () => undefined,
    });
    expect(result.status).toBe('ok');
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.includes('strategy=mobile'))).toBe(true);
    const rows = (result.output.persist as { rows: Array<{ strategy: string }> }).rows;
    expect(rows.every((row) => row.strategy === 'mobile')).toBe(true);
    expect(pagespeedReserveCount({})).toBe(1);
  });

  it('calls desktop as well, stores both strategies, and keeps CrUX field separate from lab', async () => {
    const urls: string[] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: emptyStore(),
      env: { SEO_PAGESPEED_API_KEY: 'psi', SEO_PSI_DESKTOP_ENABLED: '1' },
      http: async (req) => {
        urls.push(req.url);
        const strategy = req.url.includes('strategy=desktop') ? 'desktop' : 'mobile';
        return { status: 200, headers: {}, body: psiBody(strategy) };
      },
      budget: async () => ({ allow: true, warn: false }),
      sleep: async () => undefined,
    });
    expect(urls.filter((url) => url.includes('strategy=mobile'))).toHaveLength(2);
    expect(urls.filter((url) => url.includes('strategy=desktop'))).toHaveLength(2);
    const rows = (result.output.persist as { rows: Array<{ strategy: string; lcpMs: number | null; cruxLcp: number | null; cruxAvailable: boolean }> }).rows;
    const mobile = rows.find((row) => row.strategy === 'mobile' && row.lcpMs === 2400);
    const desktop = rows.find((row) => row.strategy === 'desktop' && row.lcpMs === 1100);
    expect(mobile?.cruxLcp).toBe(2600);
    expect(desktop?.cruxLcp).toBe(1400);
    expect(mobile?.cruxAvailable).toBe(true);
    expect(desktop?.lcpMs).not.toBe(desktop?.cruxLcp);
    expect(pagespeedReserveCount({ SEO_PSI_DESKTOP_ENABLED: '1' })).toBe(2);
  });

  it('uses originLoadingExperience when the URL has no CrUX sample', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: { ...emptyStore(), pages: [] },
      env: { SEO_PAGESPEED_API_KEY: 'psi' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          lighthouseResult: { categories: { performance: { score: 0.8 } }, audits: { 'largest-contentful-paint': { numericValue: 1800 } } },
          originLoadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2100 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 9 } } },
        }),
      }),
      budget: async () => ({ allow: true, warn: false }),
    });
    const row = (result.output.persist as { rows: Array<{ lcpMs: number | null; cruxLcp: number | null; cruxAvailable: boolean }> }).rows[0];
    expect(row.lcpMs).toBe(1800);
    expect(row.cruxLcp).toBe(2100);
    expect(row.cruxAvailable).toBe(true);
  });

  it('keeps CWV field null when PSI has neither loadingExperience nor originLoadingExperience', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: { ...emptyStore(), pages: [] },
      env: { SEO_PAGESPEED_API_KEY: 'psi' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          lighthouseResult: {
            categories: { performance: { score: 0.8 } },
            audits: {
              'largest-contentful-paint': { numericValue: 1800 },
              'interaction-to-next-paint': { numericValue: 90 },
              'cumulative-layout-shift': { numericValue: 0.02 },
            },
          },
        }),
      }),
      budget: async () => ({ allow: true, warn: false }),
    });
    const row = (result.output.persist as { rows: Array<{ lcpMs: number | null; cruxLcp: number | null; cruxInp: number | null; cruxCls: number | null; cruxAvailable: boolean }> }).rows[0];
    expect(row.lcpMs).toBe(1800);
    expect(row.cruxLcp).toBeNull();
    expect(row.cruxInp).toBeNull();
    expect(row.cruxCls).toBeNull();
    expect(row.cruxAvailable).toBe(false);
    expect(row.cruxLcp).not.toBe(row.lcpMs);
  });
});

describe('HTTPS from WF01 crawl', () => {
  it('counts an https URL and an http URL that redirects to https', () => {
    expect(httpsFromCrawl('https://example.test/', null)).toBe(true);
    expect(httpsFromCrawl('http://example.test/', 'https://example.test/')).toBe(true);
    expect(httpsFromCrawl('http://example.test/plain', null)).toBe(false);
    expect(httpsFromCrawl('https://example.test/', 'http://example.test/')).toBe(false);
  });
});
