import { readFileSync } from 'fs';
import { join } from 'path';
import { contentAuditFromHtml, contentQualityScore } from './seo-content-audit';
import { articleIndexStatus, publishedArticleUrl } from './seo-content-period';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { seoContentAuditDetailEnabled } from './seo-report-flags';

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

const RICH = `<!doctype html><html><head>
<title>Dich vu cham soc da mat tai nha</title>
<meta name="description" content="Mo ta du dai de vuot bay muoi ky tu cho trang dich vu cham soc da tai nha.">
<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[]}</script>
</head><body>
<h1>Cham soc da</h1>
<h2>Quy trinh</h2>
<h2>Bang gia</h2>
<img src="/a.jpg" alt="buoc 1">
<img src="/b.jpg">
<a href="/lien-he">Lien he</a>
<a href="https://other.test/ref">Tham khao</a>
<p>${'noi dung '.repeat(40)}</p>
</body></html>`;

const PLAIN = `<!doctype html><html><head><title>Trang</title></head><body>
<h1>Trang</h1>
<img src="/a.jpg" alt="">
<a href="https://example.test/">Home</a>
<p>ngan</p>
</body></html>`;

describe('GĐ1-E content audit parser', () => {
  it('counts H2, images, missing alt, links, FAQ, title and meta length', () => {
    const rich = contentAuditFromHtml('https://example.test/dich-vu', RICH);
    expect(rich.h2Count).toBe(2);
    expect(rich.imageCount).toBe(2);
    expect(rich.imagesMissingAlt).toBe(1);
    expect(rich.internalLinks).toBe(1);
    expect(rich.externalLinks).toBe(1);
    expect(rich.faqCount).toBe(1);
    expect(rich.titleLength).toBe('Dich vu cham soc da mat tai nha'.length);
    expect(rich.metaDescLength).toBeGreaterThan(70);
    expect(rich.schemaTypes).toContain('FAQPage');
    expect(rich.wordCount).toBeGreaterThan(20);

    const plain = contentAuditFromHtml('https://example.test/plain', PLAIN);
    expect(plain.h2Count).toBe(0);
    expect(plain.imageCount).toBe(1);
    expect(plain.imagesMissingAlt).toBe(1);
    expect(plain.internalLinks).toBe(1);
    expect(plain.externalLinks).toBe(0);
    expect(plain.faqCount).toBe(0);
    expect(plain.metaDescLength).toBe(0);
  });

  it('scores quality from crawl counts only and ignores an LLM number', () => {
    const stats = contentAuditFromHtml('https://example.test/dich-vu', RICH);
    const score = contentQualityScore(stats, 99);
    expect(score).toBe(contentQualityScore(stats));
    expect(score).not.toBe(99);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(100);
  });

  it('leaves the content-audit flag off by default', () => {
    expect(seoContentAuditDetailEnabled({})).toBe(false);
  });

  it('does not attach content stats to the crawl persist payload when the flag is off', async () => {
    const previous = process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
    delete process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
    try {
      const result = await crawlOnce({});
      const persist = result.output.persist as { contentStats?: unknown };
      expect(persist.contentStats).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
      else process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = previous;
    }
  });

  it('attaches crawl counts when the flag is on, using the mocked crawl body', async () => {
    const previous = process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
    process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = '1';
    try {
      const result = await crawlOnce({ SEO_CONTENT_AUDIT_DETAIL_ENABLED: '1' });
      const persist = result.output.persist as { contentStats?: Array<{ url: string; h2Count: number; faqCount: number; qualityScore: number }> };
      expect(persist.contentStats?.[0]?.h2Count).toBe(2);
      expect(persist.contentStats?.[0]?.faqCount).toBe(1);
      expect(persist.contentStats?.[0]?.qualityScore).toBe(contentQualityScore(contentAuditFromHtml('https://example.test/dich-vu', RICH)));
    } finally {
      if (previous === undefined) delete process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
      else process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = previous;
    }
  });
});

describe('GĐ1-E article index status', () => {
  it('shows Chưa có dữ liệu when a published article has no index inspection', () => {
    const status = articleIndexStatus(null);
    expect(status.indexed).toBeNull();
    expect(status.display).toBe('Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.');
    expect(status.display).not.toContain('0');
  });

  it('joins a published URL from the stored URL, and otherwise from the site base URL and slug', () => {
    expect(publishedArticleUrl({ publishedUrl: 'https://example.test/a', slug: 'a', baseUrl: 'https://example.test/' })).toBe('https://example.test/a');
    expect(publishedArticleUrl({ publishedUrl: null, slug: 'bai-viet', baseUrl: 'https://example.test/' })).toBe('https://example.test/bai-viet');
    expect(publishedArticleUrl({ publishedUrl: null, slug: 'https://example.test/from-slug', baseUrl: 'https://example.test/' })).toBe('https://example.test/from-slug');
  });

  it('uses the same indexed flag that MH04 stores on the inspection row', () => {
    const indexed = articleIndexStatus({ indexed: true, coverageState: 'Submitted and indexed', inspectedAt: '2026-12-04T03:00:00.000Z' });
    const missing = articleIndexStatus({ indexed: false, coverageState: 'Crawled - currently not indexed', inspectedAt: '2026-12-04T03:00:00.000Z' });
    expect(indexed.indexed).toBe(true);
    expect(indexed.display).toBe('Đã index');
    expect(missing.indexed).toBe(false);
    expect(missing.display).toBe('Chưa index');
  });
});

describe('GĐ1-E report reader stays on CRM', () => {
  it('does not import crawl, GSC, or LLM clients', () => {
    for (const file of ['seo-content-audit.ts', 'seo-content-period.ts', 'seo-content-audit.repository.ts']) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      const imports = source.split('\n').filter((line) => line.startsWith('import ')).join('\n');
      expect(imports).not.toMatch(/seo-gsc|seo-nodes|openai|pagespeed|dataforseo/i);
    }
  });
});

async function crawlOnce(env: Record<string, string> = {}) {
  return executeSeoNode({
    nodeType: 'seo_site_crawl',
    config: {},
    site,
    store: emptyStore(),
    env,
    http: async (req) => {
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {} as Record<string, string>, body: 'User-agent: *\nAllow: /' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 200, headers: {} as Record<string, string>, body: '<urlset><loc>https://example.test/dich-vu</loc></urlset>' };
      return { status: 200, headers: { 'content-type': 'text/html' }, body: RICH };
    },
    budget: async () => ({ allow: true, warn: false }),
  });
}
