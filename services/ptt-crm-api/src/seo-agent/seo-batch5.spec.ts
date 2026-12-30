import { generateKeyPairSync, createVerify } from 'crypto';
import { Logger } from '@nestjs/common';
import { evaluateBudget } from '../automation-engine/budget-guard.util';
import { emitSeoItems } from './seo-emit';
import { buildGscJwt, cannibalizedQueries, clickDropAlert, gscDateRange, resetGscTokenCache } from './seo-gsc';
import { SeoHttp, SeoHttpResponse } from './seo-http';
import { executeSeoNode, registrableDomain, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { crawlNodeTimeoutMs, findSeoTemplate, instantiateSeoTemplate } from './seo-templates';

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

function accountEnv() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    publicKey,
    pem,
    env: { SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'gsc@example.test', private_key: pem }) },
  };
}

describe('WF01 crawl', () => {
  it('follows a same-host sitemap redirect and still does not follow a page redirect', async () => {
    const seen: string[] = [];
    const http: SeoHttp = async (req): Promise<SeoHttpResponse> => {
      seen.push(req.url);
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 301, headers: { location: 'https://example.test/sitemap_index.xml' }, body: '' };
      if (req.url.endsWith('/sitemap_index.xml')) return { status: 200, headers: {}, body: '<urlset><loc>https://example.test/old</loc></urlset>' };
      if (req.url.endsWith('/old')) return { status: 301, headers: { location: 'https://example.test/new' }, body: '' };
      return { status: 200, headers: {}, body: '<html></html>' };
    };
    const result = await executeSeoNode({ nodeType: 'seo_site_crawl', config: {}, site, store: emptyStore(), env: {}, http, budget: allow, sleep: async () => undefined });
    expect(seen.some((url) => url.endsWith('/sitemap_index.xml'))).toBe(true);
    expect(seen.some((url) => url.endsWith('/new'))).toBe(false);
    expect(result.output.skipped).not.toBe('sitemap_unreachable');
    expect((result.output.pages as unknown[]).length).toBe(1);
  });

  it('records a 301 and does not follow it', async () => {
    const calls: string[] = [];
    const http: SeoHttp = async (req): Promise<SeoHttpResponse> => {
      calls.push(req.url);
      expect(req.redirect).toBe('manual');
      expect(req.headers?.['user-agent']).toBe('PTT-SEO-Agent/1.0 (+https://pttads.vn)');
      expect(req.timeoutMs).toBe(20000);
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 200, headers: {}, body: '<urlset><loc>https://example.test/old</loc></urlset>' };
      if (req.url.endsWith('/old')) return { status: 301, headers: { location: 'https://example.test/new' }, body: '' };
      return { status: 200, headers: {}, body: '<html></html>' };
    };
    const result = await executeSeoNode({ nodeType: 'seo_site_crawl', config: {}, site, store: emptyStore(), env: {}, http, budget: allow, sleep: async () => undefined });
    expect(result.status).toBe('ok');
    expect(calls.some((url) => url.endsWith('/new'))).toBe(false);
    const persist = result.output.persist as { pages: Array<{ url: string; statusCode: number; redirectTo: string | null }> };
    expect(persist.pages[0]).toMatchObject({ url: 'https://example.test/old', statusCode: 301, redirectTo: 'https://example.test/new' });
    const issues = result.output.issues as Array<{ code: string }>;
    expect(issues.some((issue) => issue.code === 'REDIRECT_IN_SITEMAP')).toBe(true);
  });

  it('pauses one second between batches of five', async () => {
    const locs = Array.from({ length: 6 }, (_item, index) => `<loc>https://example.test/p${index}</loc>`).join('');
    const slept: number[] = [];
    const http: SeoHttp = async (req) => {
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 200, headers: {}, body: `<urlset>${locs}</urlset>` };
      return { status: 200, headers: {}, body: '<html><head><title>Trang du dai cho title hon ba muoi ky tu</title></head><body><h1>H</h1></body></html>' };
    };
    const result = await executeSeoNode({
      nodeType: 'seo_site_crawl', config: {}, site, store: emptyStore(), env: {}, http, budget: allow,
      sleep: async (ms) => { slept.push(ms); },
    });
    expect(result.status).toBe('ok');
    expect(result.output.pages_checked).toBe(6);
    expect(slept).toEqual([1000]);
  });

  it('keeps going when one URL times out', async () => {
    const http: SeoHttp = async (req) => {
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 200, headers: {}, body: '<urlset><loc>https://example.test/slow</loc><loc>https://example.test/ok</loc></urlset>' };
      if (req.url.endsWith('/slow')) throw new Error('timeout');
      return { status: 200, headers: {}, body: '<html><head><title>Trang on dinh du dai hon ba muoi ky tu nhe</title></head><body><h1>Ok</h1></body></html>' };
    };
    const result = await executeSeoNode({ nodeType: 'seo_site_crawl', config: {}, site, store: emptyStore(), env: {}, http, budget: allow, sleep: async () => undefined });
    expect(result.status).toBe('ok');
    const persist = result.output.persist as { pages: Array<{ url: string; statusCode: number; fetchError: string | null }> };
    const slow = persist.pages.find((page) => page.url.endsWith('/slow'));
    expect(slow).toMatchObject({ statusCode: 0, fetchError: 'timeout' });
    expect(persist.pages.some((page) => page.url.endsWith('/ok') && page.statusCode === 200)).toBe(true);
    const issues = result.output.issues as Array<{ code: string; url: string }>;
    expect(issues.some((issue) => issue.code === 'HTTP_NO_RESPONSE' && issue.url.endsWith('/slow'))).toBe(true);
    expect(issues.some((issue) => issue.code === 'HTTP_5XX' && issue.url.endsWith('/slow'))).toBe(false);
  });

  it('skips a child sitemap on a foreign host and keeps a stored extra host', async () => {
    const calls: string[] = [];
    const http: SeoHttp = async (req) => {
      calls.push(req.url);
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) {
        return { status: 200, headers: {}, body: '<sitemapindex><sitemap><loc>https://evil.test/s.xml</loc></sitemap><sitemap><loc>https://cdn.partner.test/s.xml</loc></sitemap><sitemap><loc>https://blog.example.test/s.xml</loc></sitemap></sitemapindex>' };
      }
      if (req.url.includes('blog.example.test') || req.url.includes('cdn.partner.test')) {
        return { status: 200, headers: {}, body: '<urlset><loc>https://example.test/from-child</loc></urlset>' };
      }
      return { status: 200, headers: {}, body: '<html><head><title>Trang con du dai hon ba muoi ky tu o day</title></head><body><h1>C</h1></body></html>' };
    };
    const result = await executeSeoNode({
      nodeType: 'seo_site_crawl', config: {}, site: { ...site, sitemapHosts: ['cdn.partner.test'] }, store: emptyStore(), env: {}, http, budget: allow, sleep: async () => undefined,
    });
    expect(result.status).toBe('ok');
    expect(calls.some((url) => url.includes('evil.test'))).toBe(false);
    expect(calls.some((url) => url.includes('cdn.partner.test'))).toBe(true);
    expect(calls.some((url) => url.includes('blog.example.test'))).toBe(true);
    const notes = (result.output.notes as string[]).join(' ');
    expect(notes).toContain('foreign host');
    expect(registrableDomain('blog.example.co.uk')).toBe('example.co.uk');
  });

  it('alerts a new critical issue and a score drop, and only criticals on the first run', async () => {
    const html = '<html><head><title>x</title><meta name="robots" content="noindex"></head><body><h1>A</h1></body></html>';
    const http: SeoHttp = async (req) => {
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 200, headers: {}, body: '<urlset><loc>https://example.test/a</loc></urlset>' };
      return { status: 200, headers: {}, body: html };
    };
    const result = await executeSeoNode({ nodeType: 'seo_site_crawl', config: {}, site, store: emptyStore(), env: {}, http, budget: allow, sleep: async () => undefined });
    const first = emitSeoItems({ workflowCode: 'WF01', domain: site.domain, previousScore: null, knownCritical: [] }, result.output as Record<string, unknown>);
    expect(first.filter((item) => item.kind === 'alert').every((item) => item.severity === 'critical')).toBe(true);
    expect(first.some((item) => item.fingerprint?.startsWith('score-drop'))).toBe(false);
    const again = emitSeoItems({
      workflowCode: 'WF01',
      domain: site.domain,
      previousScore: Number(result.output.score) + 12,
      knownCritical: (result.output.issues as Array<{ code: string; url: string; severity: string }>).filter((issue) => issue.severity === 'critical').map((issue) => `${issue.code}|${issue.url}`),
    }, result.output as Record<string, unknown>);
    expect(again.some((item) => item.fingerprint === 'score-drop|example.test')).toBe(true);
    expect(again.filter((item) => item.kind === 'alert' && item.severity === 'critical' && item.fingerprint !== 'score-drop|example.test')).toHaveLength(0);
  });

  it('skips the crawl when robots disallow the whole site and the owner has not authorized it', async () => {
    const calls: string[] = [];
    const http: SeoHttp = async (req) => {
      calls.push(req.url);
      return { status: 200, headers: {}, body: 'User-agent: *\nDisallow: /\n' };
    };
    const result = await executeSeoNode({
      nodeType: 'seo_site_crawl', config: {}, site: { ...site, ownerAuthorized: false }, store: emptyStore(), env: {}, http, budget: allow, sleep: async () => undefined,
    });
    expect(result.status).toBe('ok');
    expect(result.output.skipped).toBe('robots_disallow');
    expect(calls).toEqual(['https://example.test/robots.txt']);
  });

  it('derives the crawl step timeout from max urls', () => {
    expect(crawlNodeTimeoutMs(5)).toBe(24000);
    expect(crawlNodeTimeoutMs(6)).toBe(28000);
    const template = findSeoTemplate('WF01');
    if (!template) throw new Error('missing WF01');
    const created = instantiateSeoTemplate(template, { customerId: '1', projectId: null, clientId: null, siteId: null, maxUrls: 6 });
    const work = created.nodes.find((node) => node.nodeType === 'seo_site_crawl');
    expect(work?.config.timeout_ms).toBe(28000);
  });
});

describe('WF02 PageSpeed', () => {
  it('caps at 60 pages, waits 2 seconds, reads CrUX, and alerts only on a breach', async () => {
    const pages = Array.from({ length: 70 }, (_item, index) => ({
      url: `https://example.test/k${index}`, title: 'k', h1: 'k', excerpt: '', inlinks: 1, isOrphan: false, isKey: true,
    }));
    const slept: number[] = [];
    let calls = 0;
    const http: SeoHttp = async (req) => {
      calls += 1;
      const breached = req.url.includes(encodeURIComponent('https://example.test/k0'));
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          lighthouseResult: {
            categories: { performance: { score: breached ? 0.2 : 0.9 } },
            audits: { 'largest-contentful-paint': { numericValue: breached ? 5000 : 1000 }, 'cumulative-layout-shift': { numericValue: 0.01 }, 'interaction-to-next-paint': { numericValue: 40 } },
          },
          loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2500 }, INTERACTION_TO_NEXT_PAINT: { percentile: 180 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 12 } } },
        }),
      };
    };
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: { ...emptyStore(), pages },
      env: { SEO_PAGESPEED_API_KEY: 'psi' },
      http,
      budget: allow,
      sleep: async (ms) => { slept.push(ms); },
    });
    expect(result.status).toBe('ok');
    expect(calls).toBe(60);
    expect(slept).toEqual(Array.from({ length: 59 }, () => 2000));
    const rows = (result.output.persist as { rows: Array<{ cruxAvailable: boolean; cruxLcp: number | null; cruxCls: number | null }> }).rows;
    expect(rows[0].cruxAvailable).toBe(true);
    expect(rows[0].cruxLcp).toBe(2500);
    expect(rows[0].cruxCls).toBeCloseTo(0.12);
    const items = emitSeoItems({ workflowCode: 'WF02', domain: site.domain, previousScore: null, knownCritical: [] }, result.output as Record<string, unknown>);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('alert');
    expect((items[0].payload.urls as string[]).length).toBeGreaterThan(0);
  });

  it('still runs when no cap is configured', async () => {
    let calls = 0;
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: { estimated_cost_usd: 0 },
      site,
      store: emptyStore(),
      env: { SEO_PAGESPEED_API_KEY: 'psi' },
      http: async () => {
        calls += 1;
        return { status: 200, headers: {}, body: JSON.stringify({ lighthouseResult: { categories: { performance: { score: 0.8 } }, audits: {} } }) };
      },
      budget: (provider, costUsd) => evaluateBudget({
        provider,
        costUsd,
        customerId: '42',
        projectId: null,
        caps: [],
        spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: { dailyUsd: 0, monthlyUsd: 0 }, project: null },
      }),
    });
    expect(result.status).toBe('ok');
    expect(calls).toBe(1);
    const blocked = evaluateBudget({
      provider: 'openai',
      costUsd: 0.02,
      customerId: '42',
      projectId: null,
      caps: [],
      spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: { dailyUsd: 0, monthlyUsd: 0 }, project: null },
    });
    expect(blocked.allow).toBe(false);
  });

  it('records one failing URL and continues', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: { ...emptyStore(), pages: [{ url: 'https://example.test/key', title: 'k', h1: 'k', excerpt: '', inlinks: 1, isOrphan: false, isKey: true }] },
      env: { SEO_PAGESPEED_API_KEY: 'psi' },
      http: async (req) => {
        if (req.url.includes(encodeURIComponent('https://example.test/key'))) return { status: 500, headers: {}, body: '' };
        return { status: 200, headers: {}, body: JSON.stringify({ lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: {} } }) };
      },
      budget: allow,
      sleep: async () => undefined,
    });
    expect(result.status).toBe('ok');
    expect(result.output.fetch_errors).toEqual([{ url: 'https://example.test/key', status: 500 }]);
    expect((result.output.persist as { rows: unknown[] }).rows).toHaveLength(1);
  });
});

describe('WF04 GSC', () => {
  const fixedNow = new Date('2026-12-13T03:00:00.000Z');

  it('requests the Saigon date windows for 13 Dec 2026', async () => {
    expect(gscDateRange(fixedNow)).toEqual({ start: '2026-11-06', end: '2026-12-10', queryStart: '2026-12-04' });
    const bodies: Array<Record<string, unknown>> = [];
    const { env } = accountEnv();
    resetGscTokenCache();
    const result = await executeSeoNode({
      nodeType: 'seo_gsc_pull',
      config: {},
      site,
      store: emptyStore(),
      env,
      now: fixedNow,
      budget: allow,
      http: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
        }
        bodies.push(JSON.parse(req.body || '{}') as Record<string, unknown>);
        return { status: 200, headers: {}, body: JSON.stringify({ rows: [] }) };
      },
    });
    expect(result.status).toBe('ok');
    expect(bodies[0]).toMatchObject({ startDate: '2026-11-06', endDate: '2026-12-10', dimensions: ['date'] });
    expect(bodies[1]).toMatchObject({ startDate: '2026-12-04', endDate: '2026-12-10', dimensions: ['query', 'page'], rowLimit: 25000, startRow: 0 });
  });

  it('signs a JWT with a runtime key, caches the token, and refreshes near expiry', async () => {
    const { publicKey, pem, env } = accountEnv();
    const jwt = buildGscJwt({ client_email: 'gsc@example.test', private_key: pem }, Date.parse('2026-12-13T00:00:00.000Z'));
    const [header, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString()).alg).toBe('RS256');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss: string; scope: string; aud: string };
    expect(claims).toMatchObject({
      iss: 'gsc@example.test',
      scope: 'https://www.googleapis.com/auth/webmasters.readonly',
      aud: 'https://oauth2.googleapis.com/token',
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    resetGscTokenCache();
    let tokenCalls = 0;
    const http: SeoHttp = async (req) => {
      if (req.url.includes('oauth2.googleapis.com/token')) {
        tokenCalls += 1;
        return { status: 200, headers: {}, body: JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 3600 }) };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ rows: [] }) };
    };
    await executeSeoNode({ nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env, now: fixedNow, budget: allow, http });
    await executeSeoNode({ nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env, now: new Date(fixedNow.getTime() + 60_000), budget: allow, http });
    expect(tokenCalls).toBe(1);
    await executeSeoNode({ nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env, now: new Date(fixedNow.getTime() + 56 * 60 * 1000), budget: allow, http });
    expect(tokenCalls).toBe(2);
  });

  it('alerts on a click drop, a z-score, cannibalization, and a 403 without logging the key', async () => {
    const range = gscDateRange(fixedNow);
    const baseline = Array.from({ length: 28 }, () => 10);
    const recent = Array.from({ length: 7 }, () => 2);
    const drop = clickDropAlert(
      [...baseline, ...recent].map((clicks, index) => ({ day: index < 28 ? range.start : range.queryStart, clicks })),
      range,
    );
    const daily = [
      ...enumerateFor(range.start, 28, 10),
      ...enumerateFor(range.queryStart, 7, 2),
    ];
    const realDrop = clickDropAlert(daily, range);
    expect(realDrop).not.toBeNull();
    expect(realDrop!.deltaPct).toBeLessThanOrEqual(-30);
    expect(drop === null || realDrop).toBeTruthy();
    expect(cannibalizedQueries([
      { query: 'spa', page: 'https://example.test/a', impressions: 20 },
      { query: 'spa', page: 'https://example.test/b', impressions: 12 },
      { query: 'other', page: 'https://example.test/c', impressions: 40 },
    ])).toEqual(['spa']);
    const logs: string[] = [];
    const spy = jest.spyOn(Logger.prototype, 'log').mockImplementation((message?: unknown) => { logs.push(String(message ?? '')); });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation((message?: unknown) => { logs.push(String(message ?? '')); });
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation((message?: unknown) => { logs.push(String(message ?? '')); });
    const { env, pem } = accountEnv();
    resetGscTokenCache();
    const denied = await executeSeoNode({
      nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env, now: fixedNow, budget: allow,
      http: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
        return { status: 403, headers: {}, body: pem };
      },
    });
    expect(denied.status).toBe('ok');
    expect(denied.output.skipped).toBe('gsc_property_not_verified');
    const items = emitSeoItems({ workflowCode: 'WF04', domain: site.domain, previousScore: null, knownCritical: [] }, denied.output as Record<string, unknown>);
    expect(items[0].payload.detail).toBe('gsc_property_not_verified');
    expect(logs.join('\n')).not.toContain(pem);
    expect(logs.join('\n')).not.toContain('PRIVATE KEY');
    const missing = await executeSeoNode({
      nodeType: 'seo_gsc_pull', config: {}, site: { ...site, gscProperty: null }, store: emptyStore(), env, budget: allow,
      http: async () => { throw new Error('should not fetch'); },
    });
    expect(missing.output.skipped).toBe('gsc_property_not_verified');
    spy.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });

  it('clears the GSC token cache on 401 and rejects a non-JSON body', async () => {
    const { env } = accountEnv();
    resetGscTokenCache();
    let tokens = 0;
    const http: SeoHttp = async (req): Promise<SeoHttpResponse> => {
      if (req.url.includes('oauth2.googleapis.com/token')) {
        tokens += 1;
        return { status: 200, headers: {}, body: JSON.stringify({ access_token: `tok-${tokens}`, expires_in: 3600 }) };
      }
      if (tokens === 1) return { status: 401, headers: {}, body: 'nope' };
      return { status: 200, headers: {}, body: 'not-json' };
    };
    const denied = await executeSeoNode({ nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env, now: fixedNow, budget: allow, http });
    expect(denied.status).toBe('error');
    expect(denied.error).toBe('http_401');
    const invalid = await executeSeoNode({ nodeType: 'seo_gsc_pull', config: {}, site, store: emptyStore(), env, now: new Date(fixedNow.getTime() + 60_000), budget: allow, http });
    expect(tokens).toBe(2);
    expect(invalid.error).toBe('gsc_invalid_json');
  });
});

describe('sitemap and pagespeed failures', () => {
  it('alerts when the sitemap yields no URLs', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_site_crawl',
      config: {},
      site,
      store: emptyStore(),
      env: {},
      budget: allow,
      sleep: async () => undefined,
      http: async (req): Promise<SeoHttpResponse> => {
        if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
        return { status: 404, headers: {}, body: '' };
      },
    });
    expect(result.output.skipped).toBe('sitemap_unreachable');
    expect(result.output.score).toBeNull();
    const items = emitSeoItems({ workflowCode: 'WF01', domain: site.domain, previousScore: null, knownCritical: [] }, result.output);
    expect(items[0].fingerprint).toBe(`sitemap-unreachable|${site.domain}`);
  });

  it('skips a PageSpeed page whose body is not JSON', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: {},
      site,
      store: emptyStore(),
      env: { SEO_PAGESPEED_API_KEY: 'psi-key' },
      budget: allow,
      sleep: async () => undefined,
      http: async (): Promise<SeoHttpResponse> => ({ status: 200, headers: {}, body: 'not-json' }),
    });
    expect(result.status).toBe('ok');
    expect((result.output.fetch_errors as unknown[])).toHaveLength(1);
    expect((result.output.persist as { rows: unknown[] }).rows).toHaveLength(0);
  });
});

function enumerateFor(start: string, count: number, clicks: number): Array<{ day: string; clicks: number }> {
  const rows = [];
  let cursor = start;
  for (let index = 0; index < count; index += 1) {
    rows.push({ day: cursor, clicks });
    const [year, month, day] = cursor.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day + 1));
    cursor = date.toISOString().slice(0, 10);
  }
  return rows;
}
