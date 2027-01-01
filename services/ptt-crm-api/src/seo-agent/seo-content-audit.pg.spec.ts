import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoContentAuditRepository } from './seo-content-audit.repository';
import { SeoContentAuditService } from './seo-content-audit.service';

const url = process.env.SEO_REPORT_TEST_DATABASE_URL;

(url ? describe : describe.skip)('GĐ1-E content audit SQL on a real Postgres', () => {
  let pool: Pool;
  const config = { databaseUrl: url } as AppConfigService;
  let repo: SeoContentAuditRepository;
  let service: SeoContentAuditService;
  const previous = process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
  const q = (text: string, values?: unknown[]) => pool.query(text, values);

  beforeAll(async () => {
    process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = '1';
    pool = new Pool({ connectionString: url, max: 2 });
    await q(`DELETE FROM seo_content_period_plans WHERE customer_id = 5`);
    await q(`DELETE FROM seo_gsc_url_inspections WHERE customer_id = 5 AND url LIKE 'https://content-gd1e.example%'`);
    await q(`DELETE FROM seo_aeo.seo_content WHERE customer_id = 5 AND slug LIKE 'gd1e-%'`);
    await q(`DELETE FROM seo_agent_page_content_stats WHERE url LIKE 'https://content-gd1e.example%'`);
    await q(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'content-gd1e.example'`);
    const site = await q(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url)
       VALUES (5, 'content-gd1e.example', 'https://content-gd1e.example/')
       RETURNING id::text`,
    );
    const siteId = String(site.rows[0].id);
    await q(
      `INSERT INTO seo_aeo.seo_content (customer_id, title, slug, workflow_status, publish_date, published_url)
       VALUES (5, 'Bai A', 'gd1e-a', 'published', '2026-12-03', 'https://content-gd1e.example/a'),
              (5, 'Bai B', 'gd1e-b', 'published', '2026-12-04', 'https://content-gd1e.example/b')`,
    );
    await q(
      `INSERT INTO seo_gsc_url_inspections (customer_id, site_id, url, inspected_at, verdict, coverage_state, indexed)
       VALUES (5, $1::uuid, 'https://content-gd1e.example/a', '2026-12-10T03:00:00Z', 'PASS', 'Submitted and indexed', TRUE)`,
      [siteId],
    );
    await q(
      `INSERT INTO seo_agent_page_content_stats
         (site_id, url, h2_count, image_count, images_missing_alt, internal_links, external_links, faq_count,
          title_length, meta_desc_length, word_count, schema_types, page_type, quality_score, fetched_at)
       VALUES ($1::uuid, 'https://content-gd1e.example/a', 2, 2, 1, 1, 1, 1, 32, 72, 120, ARRAY['FAQPage'], 'page', 70, '2026-12-11T03:00:00Z')`,
      [siteId],
    );
    await q(
      `INSERT INTO seo_content_period_plans
         (customer_id, period, planned_count, entered_by, updated_by, approval_status, approved_by, approved_at)
       VALUES (5, '2026-12', 3, 'seo@ptt', 'mkl', 'approved', 'mkl', NOW())`,
    );
    repo = new SeoContentAuditRepository(config);
    service = new SeoContentAuditService(repo);
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
    else process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = previous;
    await q(`DELETE FROM seo_content_period_plans WHERE customer_id = 5`);
    await q(`DELETE FROM seo_gsc_url_inspections WHERE customer_id = 5 AND url LIKE 'https://content-gd1e.example%'`);
    await q(`DELETE FROM seo_aeo.seo_content WHERE customer_id = 5 AND slug LIKE 'gd1e-%'`);
    await q(`DELETE FROM seo_agent_page_content_stats WHERE url LIKE 'https://content-gd1e.example%'`);
    await q(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'content-gd1e.example'`);
    await repo.onModuleDestroy();
    await pool.end();
  });

  it('matches the screen reader and uses MH04 inspection rows, leaving a missing inspection as Chưa có dữ liệu', async () => {
    const blocked = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    try {
      const screen = await service.readForCustomer('5', '2026-12');
      const report = await service.readForCustomer('5', '2026-12');
      expect(screen.plannedCount).toBe(report.plannedCount);
      expect(screen.publishedCount).toBe(report.publishedCount);
      expect(screen.indexedCount).toBe(report.indexedCount);
      expect(screen.audit[0]?.h2Count).toBe(report.audit[0]?.h2Count);
      expect(screen.plannedCount).toBe(3);
      expect(screen.publishedCount).toBe(2);
      expect(screen.indexedCount).toBe(1);
      expect(screen.articles.find((row) => row.title === 'Bai A')?.indexDisplay).toBe('Đã index');
      expect(screen.articles.find((row) => row.title === 'Bai B')?.indexDisplay).toBe('Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.');
      expect(screen.audit[0]?.qualityScore).toBe(70);
    } finally {
      globalThis.fetch = blocked;
    }
  });
});
