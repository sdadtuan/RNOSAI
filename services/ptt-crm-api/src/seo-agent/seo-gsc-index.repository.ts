import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { GscSitemap } from './seo-gsc-sitemaps';
import { InspectionJobState, UrlInspection } from './seo-gsc-inspection';
import { SitemapXmlEntry } from './seo-sitemap-xml';

@Injectable()
export class SeoGscIndexRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }

  async siteForCustomer(customerId: string): Promise<{ siteId: string; gscProperty: string | null; sitemapUrl: string | null; baseUrl: string } | null> {
    const result = await this.db().query(
      `SELECT id::text, gsc_property, sitemap_url, base_url
         FROM seo_agent_sites
        WHERE customer_id = $1::bigint AND active
        ORDER BY created_at
        LIMIT 1`,
      [customerId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      siteId: String(row.id),
      gscProperty: row.gsc_property ? String(row.gsc_property) : null,
      sitemapUrl: row.sitemap_url ? String(row.sitemap_url) : null,
      baseUrl: String(row.base_url),
    };
  }

  async sitemapUrlsFromCrawl(siteId: string): Promise<string[]> {
    const result = await this.db().query(
      `SELECT url FROM seo_agent_pages WHERE site_id = $1::uuid ORDER BY url`,
      [siteId],
    );
    return result.rows.map((row) => String(row.url));
  }

  async saveSitemaps(customerId: string, siteId: string, rows: GscSitemap[], fetchedAt: Date): Promise<void> {
    for (const row of rows) {
      await this.db().query(
        `INSERT INTO seo_gsc_sitemap_snapshots
           (customer_id, site_id, sitemap_path, last_submitted, last_downloaded, is_pending, is_sitemaps_index, errors, warnings, submitted_urls, fetched_at)
         VALUES ($1::bigint, $2::uuid, $3, $4::timestamptz, $5::timestamptz, $6, $7, $8, $9, $10, $11::timestamptz)`,
        [customerId, siteId, row.path, row.lastSubmitted, row.lastDownloaded, row.isPending, row.isSitemapsIndex, row.errors, row.warnings, row.submittedUrls, fetchedAt.toISOString()],
      );
    }
  }

  async loadJob(siteId: string): Promise<(InspectionJobState & { customerId: string; period: string }) | null> {
    const result = await this.db().query(
      `SELECT customer_id::text, period, urls, next_index, used_on_quota_date, quota_date::text, status
         FROM seo_gsc_inspection_jobs WHERE site_id = $1::uuid`,
      [siteId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const urls = Array.isArray(row.urls) ? row.urls.map((url: unknown) => String(url)) : [];
    return {
      customerId: String(row.customer_id),
      period: String(row.period),
      urls,
      nextIndex: Number(row.next_index ?? 0),
      usedOnQuotaDate: Number(row.used_on_quota_date ?? 0),
      quotaDate: row.quota_date ? String(row.quota_date).slice(0, 10) : null,
      status: row.status,
    };
  }

  async saveJob(siteId: string, customerId: string, period: string, job: InspectionJobState): Promise<void> {
    await this.db().query(
      `INSERT INTO seo_gsc_inspection_jobs
         (site_id, customer_id, period, urls, next_index, used_on_quota_date, quota_date, status, updated_at)
       VALUES ($1::uuid, $2::bigint, $3, $4::jsonb, $5, $6, $7::date, $8, NOW())
       ON CONFLICT (site_id) DO UPDATE SET
         customer_id = EXCLUDED.customer_id,
         period = EXCLUDED.period,
         urls = EXCLUDED.urls,
         next_index = EXCLUDED.next_index,
         used_on_quota_date = EXCLUDED.used_on_quota_date,
         quota_date = EXCLUDED.quota_date,
         status = EXCLUDED.status,
         updated_at = NOW()`,
      [siteId, customerId, period, JSON.stringify(job.urls), job.nextIndex, job.usedOnQuotaDate, job.quotaDate, job.status],
    );
  }

  async saveInspections(customerId: string, siteId: string, rows: UrlInspection[], inspectedAt: Date): Promise<void> {
    for (const row of rows) {
      await this.db().query(
        `INSERT INTO seo_gsc_url_inspections
           (customer_id, site_id, url, inspected_at, verdict, coverage_state, indexing_state, robots_txt_state, page_fetch_state,
            google_canonical, user_canonical, last_crawl_time, crawled_as, sitemap_urls, indexed)
         VALUES ($1::bigint, $2::uuid, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13, $14::text[], $15)
         ON CONFLICT DO NOTHING`,
        [
          customerId, siteId, row.url, inspectedAt.toISOString(), row.verdict, row.coverageState, row.indexingState,
          row.robotsTxtState, row.pageFetchState, row.googleCanonical, row.userCanonical, row.lastCrawlTime, row.crawledAs,
          row.sitemapUrls, row.indexed,
        ],
      );
    }
  }

  async inspectionsForPeriod(customerId: string, fromDate: string, toDate: string): Promise<Array<{
    url: string; indexed: boolean; coverageState: string | null; inspectedAt: string; siteId: string;
  }>> {
    const result = await this.db().query(
      `SELECT site_id::text, url, indexed, coverage_state, inspected_at
         FROM seo_gsc_url_inspections
        WHERE customer_id = $1::bigint
          AND (inspected_at AT TIME ZONE 'Asia/Saigon')::date >= $2::date
          AND (inspected_at AT TIME ZONE 'Asia/Saigon')::date <= $3::date
        ORDER BY inspected_at`,
      [customerId, fromDate, toDate],
    );
    return result.rows.map((row) => ({
      siteId: String(row.site_id),
      url: String(row.url),
      indexed: row.indexed === true,
      coverageState: row.coverage_state == null ? null : String(row.coverage_state),
      inspectedAt: new Date(String(row.inspected_at)).toISOString(),
    }));
  }

  async latestSitemaps(customerId: string, toDate: string): Promise<Array<{ path: string; submittedUrls: number | null; fetchedAt: string }>> {
    const result = await this.db().query(
      `SELECT DISTINCT ON (site_id, sitemap_path) sitemap_path, submitted_urls, fetched_at
         FROM seo_gsc_sitemap_snapshots
        WHERE customer_id = $1::bigint
          AND (fetched_at AT TIME ZONE 'Asia/Saigon')::date <= $2::date
        ORDER BY site_id, sitemap_path, fetched_at DESC`,
      [customerId, toDate],
    );
    return result.rows.map((row) => ({
      path: String(row.sitemap_path),
      submittedUrls: row.submitted_urls == null ? null : Number(row.submitted_urls),
      fetchedAt: new Date(String(row.fetched_at)).toISOString(),
    }));
  }

  async replaceSitemapUrls(customerId: string, siteId: string, sitemapUrl: string, rows: SitemapXmlEntry[], fetchedAt: Date): Promise<void> {
    await this.db().query(`DELETE FROM seo_gsc_sitemap_urls WHERE site_id = $1::uuid`, [siteId]);
    for (const row of rows) {
      await this.db().query(
        `INSERT INTO seo_gsc_sitemap_urls (customer_id, site_id, sitemap_url, url, lastmod, fetched_at)
         VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6::timestamptz)`,
        [customerId, siteId, sitemapUrl, row.url, row.lastmod, fetchedAt.toISOString()],
      );
    }
  }

  async latestSitemapUrls(customerId: string, toDate: string): Promise<{ urls: string[]; asOf: string | null }> {
    const latest = await this.db().query(
      `SELECT MAX(fetched_at) AS as_of
         FROM seo_gsc_sitemap_urls
        WHERE customer_id = $1::bigint
          AND (fetched_at AT TIME ZONE 'Asia/Saigon')::date <= $2::date`,
      [customerId, toDate],
    );
    const asOfRaw = latest.rows[0]?.as_of;
    if (!asOfRaw) return { urls: [], asOf: null };
    const result = await this.db().query(
      `SELECT url FROM seo_gsc_sitemap_urls
        WHERE customer_id = $1::bigint AND fetched_at = $2::timestamptz
        ORDER BY url`,
      [customerId, asOfRaw],
    );
    return { urls: result.rows.map((row) => String(row.url)), asOf: new Date(String(asOfRaw)).toISOString() };
  }

  async crawlUrlCount(customerId: string): Promise<{ count: number; asOf: string | null }> {
    const result = await this.db().query(
      `SELECT COUNT(*)::int AS n, MAX(p.fetched_at) AS as_of
         FROM seo_agent_pages p
         JOIN seo_agent_sites s ON s.id = p.site_id
        WHERE s.customer_id = $1::bigint`,
      [customerId],
    );
    const asOf = result.rows[0]?.as_of ? new Date(String(result.rows[0].as_of)).toISOString() : null;
    return { count: Number(result.rows[0]?.n ?? 0), asOf };
  }
}
