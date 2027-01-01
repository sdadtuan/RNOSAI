import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { articleIndexStatus, ContentArticleRow, ContentPlanRow, publishedArticleUrl } from './seo-content-period';

@Injectable()
export class SeoContentAuditRepository implements OnModuleDestroy {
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

  async plan(customerId: string, period: string): Promise<ContentPlanRow | null> {
    const result = await this.db().query(
      `SELECT planned_count, approval_status, entered_by, entered_at, updated_by, updated_at, approved_by, approved_at
         FROM seo_content_period_plans
        WHERE customer_id = $1::bigint AND period = $2`,
      [customerId, period],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      plannedCount: Number(row.planned_count),
      approvalStatus: String(row.approval_status),
      enteredBy: String(row.entered_by),
      enteredAt: new Date(row.entered_at as string).toISOString(),
      updatedBy: String(row.updated_by),
      updatedAt: new Date(row.updated_at as string).toISOString(),
      approvedBy: row.approved_by == null ? null : String(row.approved_by),
      approvedAt: row.approved_at == null ? null : new Date(row.approved_at as string).toISOString(),
    };
  }

  async savePlan(customerId: string, period: string, plannedCount: number, note: string, actor: string): Promise<ContentPlanRow> {
    await this.db().query(
      `INSERT INTO seo_content_period_plans
         (customer_id, period, planned_count, note, entered_by, entered_at, updated_by, updated_at, approval_status, approved_by, approved_at)
       VALUES ($1::bigint, $2, $3, $4, $5, NOW(), $5, NOW(), 'pending', NULL, NULL)
       ON CONFLICT (customer_id, period) DO UPDATE
         SET planned_count = EXCLUDED.planned_count,
             note = EXCLUDED.note,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW(),
             approval_status = 'pending',
             approved_by = NULL,
             approved_at = NULL`,
      [customerId, period, plannedCount, note, actor],
    );
    const row = await this.plan(customerId, period);
    if (!row) throw new Error('content_plan_not_saved');
    return row;
  }

  async decidePlan(customerId: string, period: string, decision: 'approved' | 'rejected', actor: string): Promise<ContentPlanRow | null> {
    await this.db().query(
      `UPDATE seo_content_period_plans
          SET approval_status = $3, approved_by = $4, approved_at = NOW(), updated_by = $4, updated_at = NOW()
        WHERE customer_id = $1::bigint AND period = $2`,
      [customerId, period, decision, actor],
    );
    return this.plan(customerId, period);
  }

  async articles(customerId: string, period: string): Promise<ContentArticleRow[] | null> {
    try {
      const sites = await this.db().query(
        `SELECT base_url FROM seo_agent_sites WHERE customer_id = $1::bigint ORDER BY id LIMIT 1`,
        [customerId],
      );
      const baseUrl = sites.rows[0]?.base_url == null ? null : String(sites.rows[0].base_url);
      const hasUrl = await this.db().query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'seo_aeo' AND table_name = 'seo_content' AND column_name = 'published_url'`,
      );
      const result = await this.db().query(
        `SELECT id, title, slug, workflow_status, publish_date
                ${hasUrl.rows.length ? ', published_url' : ''}
           FROM seo_aeo.seo_content
          WHERE customer_id = $1::int
            AND workflow_status IN ('published', 'monitoring', 'refresh_required')
            AND publish_date >= $2::date
            AND publish_date < ($2::date + INTERVAL '1 month')`,
        [customerId, `${period}-01`],
      );
      const rows: ContentArticleRow[] = [];
      for (const row of result.rows) {
        const url = publishedArticleUrl({
          publishedUrl: row.published_url == null ? null : String(row.published_url),
          slug: String(row.slug ?? ''),
          baseUrl,
        });
        const inspection = url ? await this.inspection(customerId, url, period) : null;
        const status = articleIndexStatus(inspection);
        rows.push({
          id: Number(row.id),
          title: String(row.title ?? ''),
          url,
          published: true,
          indexed: status.indexed,
          indexDisplay: status.display,
        });
      }
      return rows;
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      if (code === '42P01' || code === '42703') return null;
      throw err;
    }
  }

  async inspection(customerId: string, url: string, period: string): Promise<{ indexed: boolean; coverageState: string | null; inspectedAt: string } | null> {
    const result = await this.db().query(
      `SELECT indexed, coverage_state, inspected_at
         FROM seo_gsc_url_inspections
        WHERE customer_id = $1::bigint
          AND rtrim(url, '/') = rtrim($2, '/')
          AND inspected_at >= ($3::date)
          AND inspected_at < ($3::date + INTERVAL '1 month')
        ORDER BY inspected_at DESC
        LIMIT 1`,
      [customerId, url, `${period}-01`],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      indexed: row.indexed === true,
      coverageState: row.coverage_state == null ? null : String(row.coverage_state),
      inspectedAt: new Date(row.inspected_at as string).toISOString(),
    };
  }

  async auditRows(customerId: string, period: string, pageType?: string): Promise<Array<Record<string, unknown>> | null> {
    try {
      const values: unknown[] = [customerId, `${period}-01`];
      let typeFilter = '';
      if (pageType) {
        values.push(pageType);
        typeFilter = `AND s.page_type = $${values.length}`;
      }
      const result = await this.db().query(
        `SELECT s.url, s.page_type, s.h2_count, s.image_count, s.images_missing_alt, s.internal_links, s.external_links,
                s.faq_count, s.title_length, s.meta_desc_length, s.word_count, s.schema_types, s.quality_score, s.fetched_at
           FROM seo_agent_page_content_stats s
           JOIN seo_agent_sites site ON site.id = s.site_id
          WHERE site.customer_id = $1::bigint
            AND s.fetched_at >= ($2::date)
            AND s.fetched_at < ($2::date + INTERVAL '1 month')
            AND s.h2_count IS NOT NULL
            ${typeFilter}
          ORDER BY s.url`,
        values,
      );
      return result.rows.map((row) => ({
        url: String(row.url),
        pageType: row.page_type == null ? null : String(row.page_type),
        h2Count: row.h2_count == null ? null : Number(row.h2_count),
        imageCount: row.image_count == null ? null : Number(row.image_count),
        imagesMissingAlt: row.images_missing_alt == null ? null : Number(row.images_missing_alt),
        internalLinks: row.internal_links == null ? null : Number(row.internal_links),
        externalLinks: row.external_links == null ? null : Number(row.external_links),
        faqCount: row.faq_count == null ? null : Number(row.faq_count),
        titleLength: row.title_length == null ? null : Number(row.title_length),
        metaDescLength: row.meta_desc_length == null ? null : Number(row.meta_desc_length),
        wordCount: row.word_count == null ? null : Number(row.word_count),
        schemaTypes: Array.isArray(row.schema_types) ? row.schema_types : [],
        qualityScore: row.quality_score == null ? null : Number(row.quality_score),
        fetchedAt: row.fetched_at == null ? null : new Date(row.fetched_at as string).toISOString(),
      }));
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      if (code === '42P01' || code === '42703') return null;
      throw err;
    }
  }
}
