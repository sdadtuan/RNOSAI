import { generateKeyPairSync } from 'crypto';
import { Logger } from '@nestjs/common';
import { AutomationWorkerLoop } from '../automation-engine/automation-worker.loop';
import { AppConfigService } from '../config/app-config.service';
import { resetGscTokenCache } from './seo-gsc';
import { assertNotMarketplace, assertPaidUrl, dispatchSeoHttp, SeoHttp, SeoHttpResponse } from './seo-http';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { roundMs, toDecimalOrNull, toIntOrNull, toIntOrZero } from './seo-number.util';
import { SeoPersist } from './seo-persist';
import { SeoResultsRepository } from './seo-results.repository';

/** Every HTTP call here is a mock. Nothing reaches Google, PageSpeed or any paid API. */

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
    pages: [],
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

const allow = () => ({ allow: true as const, warn: false });

type MetricRow = Extract<SeoPersist, { kind: 'page_metrics' }>['rows'][number];

describe('seo-number.util', () => {
  it('rounds milliseconds to whole numbers and keeps null', () => {
    expect(roundMs(1970.0098)).toBe(1970);
    expect(roundMs(1970.5)).toBe(1971);
    expect(roundMs(0)).toBe(0);
    expect(roundMs(null)).toBeNull();
    expect(roundMs(undefined)).toBeNull();
    expect(roundMs('')).toBeNull();
    expect(roundMs(Number.NaN)).toBeNull();
    expect(roundMs(Number.POSITIVE_INFINITY)).toBeNull();
    expect(roundMs('1234.6')).toBe(1235);
  });

  it('rounds decimals to the column scale and keeps null', () => {
    expect(toDecimalOrNull(0.123456, 4)).toBe(0.1235);
    expect(toDecimalOrNull(0.0001, 4)).toBe(0.0001);
    expect(toDecimalOrNull(91.26, 1)).toBe(91.3);
    expect(toDecimalOrNull(null, 4)).toBeNull();
    expect(toDecimalOrNull(undefined, 4)).toBeNull();
    expect(toDecimalOrNull(Number.NaN, 4)).toBeNull();
  });

  it('coerces INT columns with and without a NOT NULL default', () => {
    expect(toIntOrNull(12.4)).toBe(12);
    expect(toIntOrNull(null)).toBeNull();
    expect(toIntOrZero(null)).toBe(0);
    expect(toIntOrZero(7.6)).toBe(8);
  });
});

describe('WF02 PageSpeed writes integers to INT columns', () => {
  const psiBody = JSON.stringify({
    lighthouseResult: {
      categories: { performance: { score: 0.9126 } },
      audits: {
        'largest-contentful-paint': { numericValue: 1970.0098 },
        'interaction-to-next-paint': { numericValue: 187.4999 },
        'cumulative-layout-shift': { numericValue: 0.123456789 },
      },
    },
    loadingExperience: {
      metrics: {
        LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2301.7 },
        INTERACTION_TO_NEXT_PAINT: { percentile: 143.2 },
        CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 7.5 },
      },
    },
  });

  async function run(body: string): Promise<{ rows: MetricRow[]; output: Record<string, unknown> }> {
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: emptyStore(),
      env: { SEO_PAGESPEED_API_KEY: 'psi-test' },
      budget: allow,
      sleep: async () => undefined,
      http: async (): Promise<SeoHttpResponse> => ({ status: 200, headers: {}, body }),
    });
    expect(result.status).toBe('ok');
    return { rows: (result.output.persist as { rows: MetricRow[] }).rows, output: result.output };
  }

  it('rounds fractional lcp and inp, keeps cls decimal and crux values typed for their columns', async () => {
    const { rows, output } = await run(psiBody);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.lcpMs).toBe(1970);
    expect(row.inpMs).toBe(187);
    expect(row.cls).toBe(0.1235);
    expect(row.cruxLcp).toBe(2302);
    expect(row.cruxInp).toBe(143);
    expect(row.cruxCls).toBe(0.075);
    expect(row.perfScore).toBe(91.3);
    expect(row.cruxAvailable).toBe(true);
    for (const value of [row.lcpMs, row.inpMs, row.cruxLcp, row.cruxInp]) expect(Number.isInteger(value)).toBe(true);
    expect(output.lcp_ms).toBe(1970);
    expect(output.inp_ms).toBe(187);
  });

  it('keeps missing metrics as null instead of 0', async () => {
    const { rows } = await run(JSON.stringify({ lighthouseResult: { categories: { performance: { score: 0.5 } }, audits: {} } }));
    expect(rows[0]).toMatchObject({ lcpMs: null, inpMs: null, cls: null, cruxLcp: null, cruxInp: null, cruxCls: null, cruxAvailable: false });
  });
});

describe('page_metrics persistence passes INT-safe parameters to Postgres', () => {
  type Call = { text: string; values: unknown[] };

  const calls: Call[] = [];
  const client = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values });
      return { rows: [] as Array<Record<string, unknown>> };
    },
  };
  const repository = new SeoResultsRepository({} as AppConfigService);

  beforeEach(() => { calls.length = 0; });

  async function write(payload: SeoPersist): Promise<void> {
    await (repository as unknown as { writePayload: (c: unknown, i: unknown, p: SeoPersist) => Promise<void> })
      .writePayload(client, { siteId: 'site-1', executionId: null, customerId: null, projectId: null, nodeKey: 'n', runId: 'r', payload, costs: [] }, payload);
  }

  it('rounds a hand-built fractional row before UPDATE and INSERT, so Postgres never sees 1970.0098 for an INT column', async () => {
    await write({
      kind: 'page_metrics',
      rows: [{
        url: 'https://example.test/', strategy: 'mobile', perfScore: 91.26, lcpMs: 1970.0098, inpMs: 187.49, cls: 0.123456789,
        cruxLcp: 2301.7, cruxInp: 143.2, cruxCls: 0.07512, cruxAvailable: true,
      }],
    });
    expect(calls.map((call) => call.text.trim().split(/\s+/)[0])).toEqual(['UPDATE', 'INSERT']);
    for (const call of calls) {
      // $4 perf_score, $5 lcp_ms, $6 inp_ms, $7 cls, $8 crux_lcp, $9 crux_inp, $10 crux_cls, $11 crux_available
      expect(call.values.slice(3)).toEqual([91.3, 1970, 187, 0.1235, 2302, 143, 0.0751, true]);
    }
  });

  it('rounds INT columns of the other result tables', async () => {
    await write({
      kind: 'keywords',
      metrics: [{ keyword: 'spa', locationCode: 2704, languageCode: 'vi', searchVolume: 1000.4, keywordDifficulty: 33.6 }],
      embeddings: [],
      clusters: [],
    } as unknown as SeoPersist);
    expect(calls[0].values).toEqual(['spa', 2704, 'vi', 1000, 34]);
    calls.length = 0;
    await write({
      kind: 'gsc',
      daily: [{ day: '2026-12-10', clicks: 12.0, impressions: 340.4, ctr: 0.035, position: 8.25 }],
      queries: [],
    } as unknown as SeoPersist);
    expect(calls[0].values).toEqual(['site-1', '2026-12-10', 12, 340, 0.035, 8.25]);
  });
});

describe('WF04 GSC: assertPaidUrl', () => {
  const GSC_V3 = 'https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.test/searchAnalytics/query';
  const GSC_V1 = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';

  it('allows every allow-listed API host, including paths that contain /search', () => {
    expect(() => assertPaidUrl(GSC_V3)).not.toThrow();
    expect(() => assertPaidUrl('https://searchconsole.googleapis.com/webmasters/v3/sites/x/searchanalytics/query')).not.toThrow();
    expect(() => assertPaidUrl('https://searchconsole.googleapis.com/search/anything')).not.toThrow();
    expect(() => assertPaidUrl(GSC_V1)).not.toThrow();
    expect(() => assertPaidUrl('https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=https%3A%2F%2Fexample.test')).not.toThrow();
    expect(() => assertPaidUrl('https://www.googleapis.com/search/v1/whatever')).not.toThrow();
    expect(() => assertPaidUrl('https://oauth2.googleapis.com/token')).not.toThrow();
    expect(() => assertPaidUrl('https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent')).not.toThrow();
    expect(() => assertPaidUrl('https://api.dataforseo.com/v3/serp/google/organic/live/advanced')).not.toThrow();
  });

  it('still refuses Google web search on any google.<tld> host', () => {
    for (const url of [
      'https://www.google.com/search?q=spa',
      'https://google.com/search?q=spa',
      'https://www.google.com.vn/search?q=spa',
      'https://google.com.vn/search/?q=spa',
      'https://www.google.co.uk/search?q=spa',
      'https://www.google.de/search/images?q=spa',
    ]) {
      expect(() => assertPaidUrl(url)).toThrow('serp_scrape_denied');
    }
  });

  it('refuses hosts outside the allow-list and non-search Google web paths as provider_host_denied', () => {
    expect(() => assertPaidUrl('https://www.google.com/maps')).toThrow('provider_host_denied');
    expect(() => assertPaidUrl('https://www.google.com/searchbyimage?q=x')).toThrow('provider_host_denied');
    expect(() => assertPaidUrl('https://evil.example.test/search')).toThrow('provider_host_denied');
    expect(() => assertPaidUrl('https://google.evil.test/search')).toThrow('provider_host_denied');
  });

  it('still refuses Shopee, Lazada, TikTok Shop, Tiki and Google SERP through assertNotMarketplace', () => {
    for (const url of ['https://shopee.vn/p', 'https://www.lazada.vn/p', 'https://shop.tiktok.com/p', 'https://tiki.vn/p', 'https://www.google.com/search?q=x']) {
      expect(() => assertNotMarketplace(url)).toThrow('marketplace_or_serp_denied');
    }
    expect(() => assertNotMarketplace('https://example.test/page')).not.toThrow();
  });
});

describe('WF04 GSC end to end through dispatchSeoHttp with a mocked fetch', () => {
  const fetchSpy = jest.spyOn(globalThis, 'fetch');

  afterEach(() => {
    fetchSpy.mockReset();
    resetGscTokenCache();
  });
  afterAll(() => fetchSpy.mockRestore());

  function accountEnv(): Record<string, string> {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    return { SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'gsc@example.test', private_key: pem }) };
  }

  it('reaches searchconsole.googleapis.com searchAnalytics/query instead of failing with serp_scrape_denied', async () => {
    resetGscTokenCache();
    const urls: string[] = [];
    fetchSpy.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ rows: [] }), { status: 200 });
    });
    const http: SeoHttp = (req) => dispatchSeoHttp(req);
    const result = await executeSeoNode({
      nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env: accountEnv(), now: new Date('2026-12-13T03:00:00.000Z'), budget: allow, http,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('ok');
    expect(urls.some((url) => url.includes('searchconsole.googleapis.com') && url.includes('/searchAnalytics/query'))).toBe(true);
  });

  it('never calls fetch for Google web search', async () => {
    await expect(dispatchSeoHttp({ url: 'https://www.google.com/search?q=spa', timeoutMs: 1000 })).rejects.toThrow('marketplace_or_serp_denied');
    await expect(dispatchSeoHttp({ url: 'https://shopee.vn/p', timeoutMs: 1000 })).rejects.toThrow('marketplace_or_serp_denied');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('WF schedule tick log line', () => {
  function loop(workflows: Array<{ id: string; definition_json: Record<string, unknown> }>) {
    const enqueue = jest.fn(async () => ({ queued: true }));
    const insertExecution = jest.fn(async () => ({ row: { id: 'exec-1' }, created: true }));
    const repo = {
      approverUserIds: async () => [] as string[],
      expireApprovals: async () => undefined,
      listActiveSchedules: async () => workflows.map((w) => ({ client_id: null, customer_id: null, project_id: null, ...w })),
      insertExecution,
      enqueue,
    };
    const links = { expireTogether: async () => ({ expiring: [] as Array<{ id: string; title: string }> }) };
    const worker = new AutomationWorkerLoop({} as never, repo as never, {} as never, links as never, { create: jest.fn() } as never);
    return { worker, enqueue, insertExecution };
  }

  async function tick(worker: AutomationWorkerLoop, now: Date): Promise<string[]> {
    const lines: string[] = [];
    const spy = jest.spyOn(Logger.prototype, 'log').mockImplementation((message?: unknown) => { lines.push(String(message ?? '')); });
    await (worker as unknown as { tick: (d: Date) => Promise<void> }).tick(now);
    spy.mockRestore();
    return lines;
  }

  it('logs active and matched counts, with cron read as Vietnam time', async () => {
    const { worker, enqueue } = loop([
      { id: 'wf02', definition_json: { cron: '0 6 * * *' } },
      { id: 'wf04', definition_json: { cron: '30 7 * * *' } },
    ]);
    // 23:00 UTC on 16 Dec = 06:00 ICT on 17 Dec: only WF02 matches.
    const lines = await tick(worker, new Date('2026-12-16T23:00:20.000Z'));
    expect(lines).toContain('schedule tick 2026-12-16T23:00Z (vn 06:00): active=2 matched=1');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('logs matched=0 at 06:00 UTC, which is 13:00 ICT', async () => {
    const { worker, enqueue } = loop([{ id: 'wf02', definition_json: { cron: '0 6 * * *' } }]);
    const lines = await tick(worker, new Date('2026-12-16T06:00:10.000Z'));
    expect(lines).toContain('schedule tick 2026-12-16T06:00Z (vn 13:00): active=1 matched=0');
    expect(enqueue).not.toHaveBeenCalled();
  });
});
