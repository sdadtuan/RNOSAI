import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoGscIndexRepository } from './seo-gsc-index.repository';
import { SeoGscIndexService } from './seo-gsc-index.service';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { computeKpis } from './seo-monthly-report.util';
import { MonthData } from './seo-monthly-report.types';

const url = process.env.SEO_REPORT_TEST_DATABASE_URL;
const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

(url ? describe : describe.skip)('GĐ1-B indexing SQL on a real Postgres', () => {
  let pool: Pool;
  let site = '';
  const config = { databaseUrl: url } as AppConfigService;
  let repo: SeoGscIndexRepository;
  let inputs: SeoReportInputsRepository;
  let service: SeoGscIndexService;
  const previous = process.env.SEO_GSC_INDEX_ENABLED;

  const q = (text: string, values?: unknown[]) => pool.query(text, values);

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 2 });
    await q(`DELETE FROM seo_gsc_url_inspections WHERE customer_id = 5`);
    await q(`DELETE FROM seo_gsc_sitemap_urls WHERE customer_id = 5`);
    await q(`DELETE FROM seo_gsc_sitemap_snapshots WHERE customer_id = 5`);
    await q(`DELETE FROM seo_agent_pages WHERE site_id IN (SELECT id FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'index-gd1b.example')`);
    await q(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'index-gd1b.example'`);
    const created = await q(
      `INSERT INTO seo_agent_sites (customer_id, client_id, domain, base_url, gsc_property)
       VALUES (5, $1::uuid, 'index-gd1b.example', 'https://index-gd1b.example/', 'sc-domain:index-gd1b.example')
       RETURNING id::text`,
      [CLIENT],
    );
    site = String(created.rows[0].id);
    await q(
      `INSERT INTO seo_agent_pages (site_id, url, fetched_at) VALUES
       ($1::uuid, 'https://index-gd1b.example/a', '2026-12-02T03:00:00Z'),
       ($1::uuid, 'https://index-gd1b.example/b', '2026-12-02T03:00:00Z')`,
      [site],
    );
    await q(
      `INSERT INTO seo_gsc_sitemap_urls (customer_id, site_id, sitemap_url, url, lastmod, fetched_at) VALUES
       (5, $1::uuid, 'https://index-gd1b.example/sitemap.xml', 'https://index-gd1b.example/a', '2026-12-01', '2026-12-03T03:00:00Z'),
       (5, $1::uuid, 'https://index-gd1b.example/sitemap.xml', 'https://index-gd1b.example/b', NULL, '2026-12-03T03:00:00Z')`,
      [site],
    );
    await q(
      `INSERT INTO seo_gsc_url_inspections
         (customer_id, site_id, url, inspected_at, verdict, coverage_state, indexed)
       VALUES (5, $1::uuid, 'https://index-gd1b.example/crawl-only', '2026-12-04T03:00:00Z', 'PASS', 'Submitted and indexed', TRUE)`,
      [site],
    );
    await q(
      `INSERT INTO seo_gsc_url_inspections
         (customer_id, site_id, url, inspected_at, verdict, coverage_state, indexed)
       VALUES
         (5, $1::uuid, 'https://index-gd1b.example/a', '2026-12-04T03:00:00Z', 'PASS', 'Submitted and indexed', TRUE),
         (5, $1::uuid, 'https://index-gd1b.example/b', '2026-12-04T03:00:00Z', 'NEUTRAL', 'Crawled - currently not indexed', FALSE)`,
      [site],
    );
    repo = new SeoGscIndexRepository(config);
    inputs = new SeoReportInputsRepository(config);
    service = new SeoGscIndexService(repo, inputs);
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.SEO_GSC_INDEX_ENABLED;
    else process.env.SEO_GSC_INDEX_ENABLED = previous;
    await q(`DELETE FROM seo_gsc_url_inspections WHERE site_id = $1::uuid`, [site]);
    await q(`DELETE FROM seo_gsc_sitemap_urls WHERE site_id = $1::uuid`, [site]);
    await q(`DELETE FROM seo_gsc_sitemap_snapshots WHERE site_id = $1::uuid`, [site]);
    await q(`DELETE FROM seo_gsc_inspection_jobs WHERE site_id = $1::uuid`, [site]);
    await q(`DELETE FROM seo_agent_pages WHERE site_id = $1::uuid`, [site]);
    await q(`DELETE FROM seo_agent_sites WHERE id = $1::uuid`, [site]);
    await repo.onModuleDestroy();
    await inputs.onModuleDestroy();
    await pool.end();
  });

  it('keeps screen KPI 11 and 12 equal to the report reader and does not call the network', async () => {
    process.env.SEO_GSC_INDEX_ENABLED = '1';
    const blocked = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('network blocked')));
    try {
      const screen = await service.readForCustomer('5', '2026-12');
      const kpis = await service.reportKpis('5', '2026-12');
      expect(screen.sitemapUrlCount).toBeNull();
      expect(screen.sitemapUrlReason).toBe('Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.');
      expect(screen.indexedUrlCount).toBe(1);
      expect(screen.inspectionProgress).toBe('đã kiểm 2/2 URL sitemap');
      expect(screen.rows.map((row) => row.url).sort()).toEqual([
        'https://index-gd1b.example/a',
        'https://index-gd1b.example/b',
      ]);
      expect(screen.notIndexedByReason['Crawled - currently not indexed']).toBe(1);
      expect(kpis.sitemapPages).toBe(screen.sitemapUrlCount);
      expect(kpis.indexedPages).toBe(screen.indexedUrlCount);
      const month: MonthData = {
        cwv: [], gscDaily: [], gscWindows: [], gscQueries: [], gscPages: [], issues: [],
        technicalAudit: null, geoAudit: null, geo: [], proposals: [], approvals: [],
        sitemapPages: kpis.sitemapPages, indexedPages: kpis.indexedPages,
      };
      const report = computeKpis(month);
      expect(report['11']).toBe(screen.sitemapUrlCount);
      expect(report['12']).toBe(screen.indexedUrlCount);
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }
  });

  it('uses the Sitemaps API snapshot for KPI 11 and does not count crawl-only inspections', async () => {
    process.env.SEO_GSC_INDEX_ENABLED = '1';
    await q(
      `INSERT INTO seo_gsc_sitemap_snapshots (customer_id, site_id, sitemap_path, submitted_urls, fetched_at)
       VALUES (5, $1::uuid, 'https://index-gd1b.example/sitemap.xml', 2, '2026-12-03T03:00:00Z')`,
      [site],
    );
    const screen = await service.readForCustomer('5', '2026-12');
    const kpis = await service.reportKpis('5', '2026-12');
    expect(screen.sitemapUrlCount).toBe(2);
    expect(screen.indexedUrlCount).toBe(1);
    expect(kpis.sitemapPages).toBe(2);
    expect(kpis.indexedPages).toBe(1);
  });

  it('returns Chưa có dữ liệu for KPI 11 and 12 when the flag is off', async () => {
    delete process.env.SEO_GSC_INDEX_ENABLED;
    const screen = await service.readForCustomer('5', '2026-12');
    const kpis = await service.reportKpis('5', '2026-12');
    expect(screen.sitemapUrlCount).toBeNull();
    expect(screen.indexedUrlCount).toBeNull();
    expect(screen.sourceStatus).toBe('tắt cờ');
    expect(kpis.sitemapPages).toBeNull();
    expect(kpis.indexedPages).toBeNull();
    expect(kpis.sitemapReason).toBeNull();
    expect(kpis.indexedReason).toBeNull();
  });
});
