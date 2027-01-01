import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';

export interface KeywordMapRow {
  id: string;
  keyword: string;
  target_url: string | null;
  suggested_url: string | null;
  suggestion_source: string;
  status: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  entered_by: string;
  entered_at: string;
  updated_by: string;
  updated_at: string;
  copied_from_period: string | null;
}

@Injectable()
export class SeoKeywordMappingRepository implements OnModuleDestroy {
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
  async tableReady(): Promise<boolean> {
    const result = await this.db().query(`SELECT to_regclass('public.seo_keyword_url_map') AS name`);
    return Boolean(result.rows[0]?.name);
  }
  async siteId(customerId: string): Promise<string | null> {
    const result = await this.db().query(
      `SELECT id::text FROM seo_agent_sites WHERE customer_id = $1::bigint AND active ORDER BY created_at LIMIT 1`,
      [customerId],
    );
    return result.rows[0] ? String(result.rows[0].id) : null;
  }
  async rankTargets(siteId: string): Promise<Array<{ keyword: string; targetUrl: string | null }>> {
    const result = await this.db().query(
      `SELECT keyword, target_url FROM seo_agent_rank_keywords WHERE site_id = $1::uuid AND active ORDER BY priority, keyword`,
      [siteId],
    );
    return result.rows.map((row) => ({ keyword: String(row.keyword), targetUrl: row.target_url ? String(row.target_url) : null }));
  }
  async gscPage(siteId: string, keyword: string, period: string): Promise<string | null> {
    const exists = await this.db().query(`SELECT to_regclass('public.seo_agent_gsc_queries') AS name`);
    if (!exists.rows[0]?.name) return null;
    const result = await this.db().query(
      `SELECT page FROM seo_agent_gsc_queries
        WHERE site_id = $1::uuid AND query = $2
          AND window_end >= ($3 || '-01')::date
          AND window_end < (($3 || '-01')::date + INTERVAL '1 month')
        ORDER BY clicks DESC, impressions DESC
        LIMIT 1`,
      [siteId, keyword, period],
    );
    return result.rows[0]?.page ? String(result.rows[0].page) : null;
  }
  async clusterTarget(siteId: string, keyword: string): Promise<string | null> {
    const exists = await this.db().query(`SELECT to_regclass('public.seo_agent_keyword_clusters') AS name`);
    if (!exists.rows[0]?.name) return null;
    const result = await this.db().query(
      `SELECT target_url FROM seo_agent_keyword_clusters
        WHERE site_id = $1::uuid AND (main_keyword = $2 OR keywords::text ILIKE '%' || $2 || '%')
        ORDER BY created_at DESC LIMIT 1`,
      [siteId, keyword],
    );
    return result.rows[0]?.target_url ? String(result.rows[0].target_url) : null;
  }
  async list(customerId: string, period: string): Promise<KeywordMapRow[]> {
    const result = await this.db().query(
      `SELECT id::text, keyword, target_url, suggested_url, suggestion_source, status,
              confirmed_by, confirmed_at::text, approved_by, approved_at::text,
              entered_by, entered_at::text, updated_by, updated_at::text, copied_from_period
         FROM seo_keyword_url_map WHERE customer_id = $1::bigint AND period = $2 ORDER BY keyword`,
      [customerId, period],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      keyword: String(row.keyword),
      target_url: row.target_url ? String(row.target_url) : null,
      suggested_url: row.suggested_url ? String(row.suggested_url) : null,
      suggestion_source: String(row.suggestion_source),
      status: String(row.status),
      confirmed_by: row.confirmed_by ? String(row.confirmed_by) : null,
      confirmed_at: row.confirmed_at ? String(row.confirmed_at) : null,
      approved_by: row.approved_by ? String(row.approved_by) : null,
      approved_at: row.approved_at ? String(row.approved_at) : null,
      entered_by: String(row.entered_by),
      entered_at: String(row.entered_at),
      updated_by: String(row.updated_by),
      updated_at: String(row.updated_at),
      copied_from_period: row.copied_from_period ? String(row.copied_from_period) : null,
    }));
  }
  async upsertSuggestion(input: {
    customerId: string; siteId: string | null; period: string; keyword: string;
    suggestedUrl: string | null; source: string; actor: string;
  }): Promise<void> {
    await this.db().query(
      `INSERT INTO seo_keyword_url_map
         (customer_id, site_id, period, keyword, target_url, suggested_url, suggestion_source, status, entered_by, updated_by)
       VALUES ($1::bigint, $2::uuid, $3, $4, $5, $5, $6, 'suggested', $7, $7)
       ON CONFLICT (customer_id, period, keyword) DO NOTHING`,
      [input.customerId, input.siteId, input.period, input.keyword, input.suggestedUrl, input.source, input.actor],
    );
  }
  async confirm(id: string, targetUrl: string, actor: string): Promise<KeywordMapRow | null> {
    await this.db().query(
      `UPDATE seo_keyword_url_map
          SET target_url = $2, status = 'confirmed', confirmed_by = $3, confirmed_at = NOW(),
              approved_by = NULL, approved_at = NULL, updated_by = $3, updated_at = NOW(),
              suggestion_source = CASE WHEN target_url IS DISTINCT FROM $2 THEN 'manual' ELSE suggestion_source END
        WHERE id = $1::uuid`,
      [id, targetUrl, actor],
    );
    const rows = await this.db().query(`SELECT customer_id::text, period FROM seo_keyword_url_map WHERE id = $1::uuid`, [id]);
    if (!rows.rows[0]) return null;
    const list = await this.list(String(rows.rows[0].customer_id), String(rows.rows[0].period));
    return list.find((row) => row.id === id) ?? null;
  }
  async decide(id: string, status: 'approved' | 'rejected', actor: string): Promise<void> {
    await this.db().query(
      `UPDATE seo_keyword_url_map
          SET status = $2, approved_by = $3, approved_at = NOW(), updated_by = $3, updated_at = NOW()
        WHERE id = $1::uuid`,
      [id, status, actor],
    );
  }
  async get(id: string): Promise<{ customer_id: string; period: string; status: string } | null> {
    const result = await this.db().query(`SELECT customer_id::text, period, status FROM seo_keyword_url_map WHERE id = $1::uuid`, [id]);
    return result.rows[0]
      ? { customer_id: String(result.rows[0].customer_id), period: String(result.rows[0].period), status: String(result.rows[0].status) }
      : null;
  }
  async copyPeriod(customerId: string, fromPeriod: string, toPeriod: string, actor: string): Promise<number> {
    const result = await this.db().query(
      `INSERT INTO seo_keyword_url_map
         (customer_id, site_id, period, keyword, target_url, suggested_url, suggestion_source, status,
          entered_by, updated_by, copied_from_period)
       SELECT customer_id, site_id, $3, keyword, target_url, suggested_url, suggestion_source, 'pending',
              $4, $4, $2
         FROM seo_keyword_url_map
        WHERE customer_id = $1::bigint AND period = $2
       ON CONFLICT (customer_id, period, keyword) DO NOTHING`,
      [customerId, fromPeriod, toPeriod, actor],
    );
    return result.rowCount ?? 0;
  }
  async keywordSources(keywords: string[]): Promise<Array<{ keyword: string; source: string; fetched_at: string; search_volume: number | null; keyword_difficulty: number | null }>> {
    if (!keywords.length) return [];
    const result = await this.db().query(
      `SELECT keyword, source, fetched_at::text, search_volume, keyword_difficulty
         FROM seo_agent_keyword_metrics WHERE keyword = ANY($1::text[])`,
      [keywords],
    );
    return result.rows.map((row) => ({
      keyword: String(row.keyword),
      source: String(row.source),
      fetched_at: String(row.fetched_at),
      search_volume: row.search_volume == null ? null : Number(row.search_volume),
      keyword_difficulty: row.keyword_difficulty == null ? null : Number(row.keyword_difficulty),
    }));
  }
}
