import { generateKeyPairSync } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { resetGscTokenCache } from './seo-gsc';
import { parseSitemapList, submittedFromContents } from './seo-gsc-sitemaps';
import { collectSitemapUrls, parseSitemapXml, SITEMAP_XML_TIMEOUT_MS } from './seo-sitemap-xml';
import { buildFieldValues } from './seo-monthly-report.fields';
import { emptySnapshot } from './seo-monthly-report.fixtures';
import {
  GSC_INSPECT_DAILY_QUOTA,
  GSC_INSPECT_PER_MINUTE,
  parseUrlInspection,
  runInspectionBatch,
  summarizeInspections,
} from './seo-gsc-inspection';
import { computeKpis } from './seo-monthly-report.util';
import { seoGscIndexEnabled } from './seo-report-flags';
import { MonthData } from './seo-monthly-report.types';

const emptyMonth = (): MonthData => ({
  cwv: [], gscDaily: [], gscWindows: [], gscQueries: [], gscPages: [], issues: [],
  technicalAudit: null, geoAudit: null, geo: [], proposals: [], approvals: [],
});

describe('GĐ1-B GSC index', () => {
  it('sums contents.submitted and ignores contents.indexed', () => {
    expect(submittedFromContents([
      { type: 'web', submitted: 10 },
      { type: 'image', submitted: '4' },
    ])).toBe(14);
    const rows = parseSitemapList(JSON.stringify({
      sitemap: [{ path: 'https://example.test/sitemap.xml', contents: [{ submitted: 8, indexed: 99 }] }],
    }));
    expect(rows[0].submittedUrls).toBe(8);
  });

  it('groups not-indexed URLs so the reason totals match', () => {
    const summary = summarizeInspections([
      { url: 'https://example.test/a', indexed: true, coverageState: 'Submitted and indexed', inspectedAt: '2026-12-02T00:00:00.000Z' },
      { url: 'https://example.test/b', indexed: false, coverageState: 'Crawled - currently not indexed', inspectedAt: '2026-12-02T00:00:00.000Z' },
      { url: 'https://example.test/c', indexed: false, coverageState: 'Discovered - currently not indexed', inspectedAt: '2026-12-03T00:00:00.000Z' },
      { url: 'https://example.test/b', indexed: false, coverageState: 'Crawled - currently not indexed', inspectedAt: '2026-12-04T00:00:00.000Z' },
    ]);
    expect(summary.inspected).toBe(3);
    expect(summary.indexed).toBe(1);
    expect(summary.notIndexed).toBe(2);
    expect(summary.reasonTotal).toBe(summary.notIndexed);
  });

  it('parses a URL Inspection fixture', () => {
    const row = parseUrlInspection('https://example.test/a', JSON.stringify({
      inspectionResult: { indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed', indexingState: 'INDEXING_ALLOWED' } },
    }));
    expect(row.indexed).toBe(false);
    expect(row.coverageState).toBe('Crawled - currently not indexed');
  });

  it('splits more than 2000 URLs across days and resumes without inspecting a URL twice', async () => {
    const urls = Array.from({ length: GSC_INSPECT_DAILY_QUOTA + 3 }, (_, i) => `https://example.test/${i}`);
    const seen: string[] = [];
    const inspect = async (url: string) => {
      seen.push(url);
      return parseUrlInspection(url, JSON.stringify({ inspectionResult: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed' } } }));
    };
    const day1 = await runInspectionBatch({
      job: { urls, nextIndex: 0, usedOnQuotaDate: 0, quotaDate: null, status: 'pending' },
      quotaDate: '2026-12-30',
      paceMs: 0,
      inspect,
    });
    expect(day1.inspected).toHaveLength(2000);
    expect(day1.job.nextIndex).toBe(2000);
    expect(day1.job.status).toBe('paused_quota');
    expect(day1.sourceStatus).toBe('vượt hạn mức');
    const day2 = await runInspectionBatch({ job: day1.job, quotaDate: '2026-12-31', paceMs: 0, inspect });
    expect(day2.inspected).toHaveLength(3);
    expect(day2.job.status).toBe('done');
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(2003);
    expect(GSC_INSPECT_PER_MINUTE).toBe(600);
  });

  it('records a source error on HTTP 429 and keeps the cursor', async () => {
    const result = await runInspectionBatch({
      job: { urls: ['https://example.test/a', 'https://example.test/b'], nextIndex: 0, usedOnQuotaDate: 0, quotaDate: '2026-12-31', status: 'pending' },
      quotaDate: '2026-12-31',
      paceMs: 0,
      inspect: async () => { throw new Error('gsc_inspect_http_429'); },
    });
    expect(result.sourceStatus).toBe('lỗi nguồn');
    expect(result.job.nextIndex).toBe(0);
    expect(result.inspected).toHaveLength(0);
  });

  it('leaves KPI 11 and 12 null when the flag is off or the counts are missing', () => {
    expect(seoGscIndexEnabled({})).toBe(false);
    const missing = computeKpis(emptyMonth());
    expect(missing['11']).toBeNull();
    expect(missing['12']).toBeNull();
    const filled = computeKpis({ ...emptyMonth(), sitemapPages: 12, indexedPages: 9 });
    expect(filled['11']).toBe(12);
    expect(filled['12']).toBe(9);
  });

  it('paces inspections to the per-minute cap', async () => {
    const waits: number[] = [];
    await runInspectionBatch({
      job: { urls: ['https://example.test/a', 'https://example.test/b'], nextIndex: 0, usedOnQuotaDate: 0, quotaDate: '2026-12-31', status: 'pending' },
      quotaDate: '2026-12-31',
      paceMs: 100,
      sleep: async (ms) => { waits.push(ms); },
      inspect: async (url) => parseUrlInspection(url, JSON.stringify({ inspectionResult: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed' } } })),
    });
    expect(waits).toEqual([100]);
    expect(GSC_INSPECT_PER_MINUTE).toBe(600);
  });

  it('reads the indexing screen from CRM while outbound fetch is blocked', async () => {
    const previous = process.env.SEO_GSC_INDEX_ENABLED;
    process.env.SEO_GSC_INDEX_ENABLED = '1';
    const blocked = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    try {
      const { SeoGscIndexService } = await import('./seo-gsc-index.service');
      const repo = {
        inspectionsForPeriod: async () => ([
          { url: 'https://example.test/a', indexed: true, coverageState: 'Submitted and indexed', inspectedAt: '2026-12-02T17:00:00.000Z', siteId: 's1' },
          { url: 'https://example.test/outside', indexed: true, coverageState: 'Submitted and indexed', inspectedAt: '2026-12-02T17:00:00.000Z', siteId: 's1' },
        ]),
        latestSitemaps: async () => ([{ path: 'https://example.test/sitemap.xml', submittedUrls: 4, fetchedAt: '2026-12-02T00:00:00.000Z' }]),
        latestSitemapUrls: async () => ({ urls: ['https://example.test/a', 'https://example.test/b'], asOf: '2026-12-02T00:00:00.000Z' }),
        crawlUrlCount: async () => ({ count: 9, asOf: '2026-12-01T00:00:00.000Z' }),
      };
      const inputs = {
        listManualInputs: async () => [],
        listSourceStatus: async () => [],
      };
      const service = new SeoGscIndexService(repo as never, inputs as never);
      const screen = await service.readForCustomer('5', '2026-12');
      const kpis = await service.reportKpis('5', '2026-12');
      expect(screen.sitemapUrlCount).toBe(4);
      expect(screen.indexedUrlCount).toBe(1);
      expect(screen.inspectionProgress).toBe('đã kiểm 1/2 URL sitemap');
      expect(kpis.sitemapPages).toBe(screen.sitemapUrlCount);
      expect(kpis.indexedPages).toBe(screen.indexedUrlCount);
      expect(screen.daily[0]?.day).toBe('2026-12-03');
      expect(screen.sitemapCompare.find((row) => row.source === 'XML sitemap (WF01 crawl)')?.urlCount).toBe(9);
    } finally {
      globalThis.fetch = blocked;
      if (previous === undefined) delete process.env.SEO_GSC_INDEX_ENABLED;
      else process.env.SEO_GSC_INDEX_ENABLED = previous;
    }
  });

  it('does not fall KPI 11 back to the crawl URL count', async () => {
    const previous = process.env.SEO_GSC_INDEX_ENABLED;
    process.env.SEO_GSC_INDEX_ENABLED = '1';
    try {
      const { SeoGscIndexService } = await import('./seo-gsc-index.service');
      const repo = {
        inspectionsForPeriod: async () => [],
        latestSitemaps: async () => [],
        latestSitemapUrls: async () => ({ urls: [], asOf: null }),
        crawlUrlCount: async () => ({ count: 9, asOf: '2026-12-01T00:00:00.000Z' }),
      };
      const service = new SeoGscIndexService(repo as never, { listManualInputs: async () => [], listSourceStatus: async () => [] } as never);
      const screen = await service.readForCustomer('5', '2026-12');
      const kpis = await service.reportKpis('5', '2026-12');
      expect(screen.sitemapUrlCount).toBeNull();
      expect(screen.sitemapUrlReason).toBe('Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.');
      expect(kpis.sitemapPages).toBeNull();
      expect(screen.sitemapCompare.find((row) => row.source === 'XML sitemap (WF01 crawl)')).toEqual({
        source: 'XML sitemap (WF01 crawl)',
        urlCount: 9,
        asOf: '2026-12-01T00:00:00.000Z',
      });
    } finally {
      if (previous === undefined) delete process.env.SEO_GSC_INDEX_ENABLED;
      else process.env.SEO_GSC_INDEX_ENABLED = previous;
    }
  });

  it('parses a sitemap index and a urlset, and fetches with the configured timeout', async () => {
    expect(parseSitemapXml('<sitemapindex><sitemap><loc>https://example.test/child.xml</loc></sitemap></sitemapindex>').index).toBe(true);
    const parsed = parseSitemapXml('<urlset><url><loc>https://example.test/a</loc><lastmod>2026-12-01</lastmod></url></urlset>');
    expect(parsed.entries).toEqual([{ url: 'https://example.test/a', lastmod: '2026-12-01' }]);
    const calls: Array<{ url: string; timeoutMs: number }> = [];
    const collected = await collectSitemapUrls({
      baseUrl: 'https://example.test/',
      startUrl: 'https://example.test/sitemap.xml',
      http: async (req) => {
        calls.push({ url: req.url, timeoutMs: req.timeoutMs });
        if (req.url.endsWith('/sitemap.xml')) {
          return { status: 200, headers: {}, body: '<sitemapindex><sitemap><loc>https://example.test/child.xml</loc></sitemap></sitemapindex>' };
        }
        return { status: 200, headers: {}, body: '<urlset><url><loc>https://example.test/a</loc><lastmod>2026-12-02</lastmod></url><url><loc>https://example.test/b</loc></url></urlset>' };
      },
    });
    expect(collected.urls.map((row) => row.url)).toEqual(['https://example.test/a', 'https://example.test/b']);
    expect(calls.every((call) => call.timeoutMs === SITEMAP_XML_TIMEOUT_MS)).toBe(true);
  });

  it('rejects an oversized sitemap and truncates at the URL cap', async () => {
    await expect(collectSitemapUrls({
      baseUrl: 'https://example.test/',
      startUrl: 'https://example.test/sitemap.xml',
      maxBytes: 20,
      http: async () => ({ status: 200, headers: {}, body: '<urlset><url><loc>https://example.test/a</loc></url></urlset>' }),
    })).rejects.toThrow('sitemap_xml_too_large');
    const collected = await collectSitemapUrls({
      baseUrl: 'https://example.test/',
      startUrl: 'https://example.test/sitemap.xml',
      maxUrls: 1,
      http: async () => ({
        status: 200,
        headers: {},
        body: '<urlset><url><loc>https://example.test/a</loc></url><url><loc>https://other.test/x</loc></url><url><loc>https://example.test/b</loc></url></urlset>',
      }),
    });
    expect(collected.urls.map((row) => row.url)).toEqual(['https://example.test/a']);
    expect(collected.truncated).toBe(true);
  });

  it('inspects the sitemap XML URL set and not the crawl set', async () => {
    const previous = process.env.SEO_GSC_INDEX_ENABLED;
    process.env.SEO_GSC_INDEX_ENABLED = '1';
    const inspected: string[] = [];
    resetGscTokenCache();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    try {
      const { SeoGscIndexService } = await import('./seo-gsc-index.service');
      const saved: string[] = [];
      const repo = {
        siteForCustomer: async () => ({ siteId: 's1', gscProperty: 'sc-domain:example.test', sitemapUrl: 'https://example.test/sitemap.xml', baseUrl: 'https://example.test/' }),
        saveSitemaps: async () => undefined,
        replaceSitemapUrls: async (_c: string, _s: string, _m: string, rows: Array<{ url: string }>) => { saved.push(...rows.map((row) => row.url)); },
        loadJob: async () => null,
        saveJob: async () => undefined,
        saveInspections: async () => undefined,
        sitemapUrlsFromCrawl: async () => ['https://example.test/crawl-only'],
      };
      const service = new SeoGscIndexService(repo as never, { upsertSourceStatus: async () => ({}) } as never);
      const result = await service.runJob({
        customerId: '5',
        period: '2026-12',
        env: { SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'gsc@example.test', private_key: pem }) },
        now: new Date('2026-12-15T03:00:00Z'),
        http: async (req) => {
          if (req.url.includes('/sitemaps')) return { status: 200, headers: {}, body: JSON.stringify({ sitemap: [{ path: 'https://example.test/sitemap.xml', contents: [{ submitted: 2 }] }] }) };
          if (req.url.includes('oauth2') || req.url.includes('token')) return { status: 200, headers: {}, body: JSON.stringify({ access_token: 't', expires_in: 3600 }) };
          if (req.url.endsWith('/sitemap.xml')) {
            return { status: 200, headers: {}, body: '<urlset><url><loc>https://example.test/a</loc></url><url><loc>https://example.test/b</loc></url></urlset>' };
          }
          if (req.url.includes('urlInspection')) {
            const body = JSON.parse(String(req.body)) as { inspectionUrl: string };
            inspected.push(body.inspectionUrl);
            return { status: 200, headers: {}, body: JSON.stringify({ inspectionResult: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed' } } }) };
          }
          return { status: 404, headers: {}, body: '' };
        },
      });
      expect(saved).toEqual(['https://example.test/a', 'https://example.test/b']);
      expect(inspected).toEqual(['https://example.test/a', 'https://example.test/b']);
      expect(inspected).not.toContain('https://example.test/crawl-only');
      expect(result.inspected).toBe(2);
    } finally {
      if (previous === undefined) delete process.env.SEO_GSC_INDEX_ENABLED;
      else process.env.SEO_GSC_INDEX_ENABLED = previous;
    }
  });

  it('writes the Sitemaps missing reason on the report when KPI 11 is empty, and keeps the old note when no reason is set', () => {
    const ctx = { preparedBy: 'A', generatedAt: new Date('2026-12-31T00:00:00Z') };
    const plain = buildFieldValues(emptySnapshot(), { kind: 'none' }, ctx);
    expect((plain.t_kpi_notes as { rows: Array<{ note: string | null }> }).rows[10]?.note).toBe('Chưa có nguồn dữ liệu sitemap');
    const missing = emptySnapshot();
    missing.kpi11Note = 'Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.';
    missing.kpi12Note = 'Chưa có dữ liệu. Lý do: Chưa có kết quả URL Inspection trong kỳ.';
    const noted = buildFieldValues(missing, { kind: 'none' }, ctx);
    const notes = (noted.t_kpi_notes as { rows: Array<{ note: string | null }> }).rows;
    expect(notes[10]?.note).toBe('Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.');
    expect(notes[11]?.note).toBe('Chưa có dữ liệu. Lý do: Chưa có kết quả URL Inspection trong kỳ.');
  });

  it('keeps the monthly report reader free of GSC, GA4, PSI, and LLM imports', () => {
    const source = readFileSync(join(__dirname, 'seo-monthly-report.repository.ts'), 'utf8');
    const imports = source.split('\n').filter((line) => line.startsWith('import ')).join('\n');
    expect(imports).not.toMatch(/seo-gsc|ga4|pagespeed|openai|dataforseo/i);
    const service = readFileSync(join(__dirname, 'seo-gsc-index.service.ts'), 'utf8');
    expect(service).toContain('Reads CRM only');
  });
});
