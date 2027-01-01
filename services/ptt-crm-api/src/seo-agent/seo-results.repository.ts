import { createHash } from 'crypto';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { PersistIssue, PersistPage, SeoPersist } from './seo-persist';
import { summariseGeo } from './seo-geo.util';
import { roundMs, toDecimalOrNull, toIntOrNull, toIntOrZero } from './seo-number.util';
import { sanitizeRankAbsolute } from './seo-rank-write';
import { mirrorPayloadToSeoAeo } from './seo-aeo-mirror.util';
import { likeContains } from '../seo-common/seo-uat-consolidated';

type Sql = Pool | PoolClient;

const SEVERITY = new Set(['critical', 'high', 'medium', 'low', 'info']);

export interface PersistInput {
  siteId: string;
  executionId: string | null;
  customerId: string | null;
  projectId: string | null;
  nodeKey: string;
  runId: string;
  payload: SeoPersist | null;
  costs: Array<{ provider: string; costUsd: number }>;
}

@Injectable()
export class SeoResultsRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  useQueryExecutor(executor: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>; connect?: () => Promise<{ query: Sql['query']; release: () => void }> }): void {
    this.pool = executor as Pool;
  }

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  /** Data rows and the cost ledger commit together. A throw rolls both back. */
  async persist(input: PersistInput): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      if (input.payload) {
        await this.writePayload(client, input, input.payload);
        // Copy to the seo_aeo tables the SEO pages read. Own SAVEPOINT: a mirror error never fails this write.
        await mirrorPayloadToSeoAeo(client, input.siteId, input.payload);
      }
      await this.writeCosts(client, input);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async dataStatus(siteId: string): Promise<Record<string, unknown>> {
    const pages = await this.db.query(
      `SELECT COUNT(*)::int AS count,
              COUNT(*) FILTER (WHERE is_key IS TRUE)::int AS key_count,
              COUNT(*) FILTER (WHERE is_orphan IS TRUE)::int AS orphan_count,
              MAX(fetched_at) AS last_at
         FROM seo_agent_pages WHERE site_id = $1::uuid`,
      [siteId],
    );
    const technical = await this.latestAudit(siteId, 'technical');
    const geoOnsite = await this.latestAudit(siteId, 'geo_onsite');
    const metrics = await this.db.query(
      `SELECT COUNT(DISTINCT url)::int AS pages_measured, MAX(measured_at) AS last_at
         FROM seo_agent_page_metrics WHERE site_id = $1::uuid`,
      [siteId],
    );
    const gsc = await this.db.query(
      `SELECT COUNT(*)::int AS days, MAX(day) AS last_day FROM seo_agent_gsc_daily WHERE site_id = $1::uuid`,
      [siteId],
    );
    const geo = await this.db.query(
      `SELECT COUNT(*) FILTER (WHERE ran_at >= NOW() - INTERVAL '7 days')::int AS results_7d, MAX(ran_at) AS last_at
         FROM seo_agent_geo_results WHERE site_id = $1::uuid`,
      [siteId],
    );
    const ranks = await this.db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM seo_agent_rank_keywords WHERE site_id = $1::uuid AND active IS TRUE) AS tracked,
         (SELECT COUNT(DISTINCT tracked_id)::int FROM seo_agent_rank_history
           WHERE site_id = $1::uuid AND check_date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS measured_today,
         (SELECT MAX(check_date) FROM seo_agent_rank_history WHERE site_id = $1::uuid) AS last_date`,
      [siteId],
    );
    const clusters = await this.db.query(
      `SELECT COUNT(*)::int AS count, COUNT(*) FILTER (WHERE status = 'proposed')::int AS proposed
         FROM seo_agent_keyword_clusters WHERE site_id = $1::uuid`,
      [siteId],
    );
    const briefs = await this.db.query(`SELECT COUNT(*)::int AS count FROM seo_agent_content_briefs WHERE site_id = $1::uuid`, [siteId]);
    const page = pages.rows[0] ?? {};
    const metric = metrics.rows[0] ?? {};
    const gscRow = gsc.rows[0] ?? {};
    const geoRow = geo.rows[0] ?? {};
    const rank = ranks.rows[0] ?? {};
    return {
      site_id: siteId,
      pages: { count: Number(page.count ?? 0), key_count: Number(page.key_count ?? 0), orphan_count: Number(page.orphan_count ?? 0), last_at: asIso(page.last_at) },
      audits: {
        technical: technical ? auditStatus(technical) : null,
        geo_onsite: geoOnsite ? auditStatus(geoOnsite) : null,
      },
      metrics: { pages_measured: Number(metric.pages_measured ?? 0), last_at: asIso(metric.last_at) },
      gsc: { days: Number(gscRow.days ?? 0), last_day: asDay(gscRow.last_day) },
      geo: { results_7d: Number(geoRow.results_7d ?? 0), last_at: asIso(geoRow.last_at) },
      ranks: { tracked: Number(rank.tracked ?? 0), measured_today: Number(rank.measured_today ?? 0), last_date: asDay(rank.last_date) },
      clusters: { count: Number(clusters.rows[0]?.count ?? 0), proposed: Number(clusters.rows[0]?.proposed ?? 0) },
      briefs: { count: Number(briefs.rows[0]?.count ?? 0) },
    };
  }

  async listPages(siteId: string, input: { limit: number; offset: number; q: string; orphan: boolean; key: boolean }): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
    const where = `site_id = $1::uuid
      AND ($2 = '' OR url ILIKE $3 ESCAPE '\\' OR COALESCE(title, '') ILIKE $3 ESCAPE '\\')
      AND ($4::boolean IS FALSE OR is_orphan IS TRUE)
      AND ($5::boolean IS FALSE OR is_key IS TRUE)`;
    const like = likeContains(input.q);
    const params = [siteId, input.q, like, input.orphan, input.key];
    const total = await this.db.query(`SELECT COUNT(*)::int AS n FROM seo_agent_pages WHERE ${where}`, params);
    const rows = await this.db.query(
      `SELECT id::text, url, status_code, indexable, title, h1, word_count, inlinks, is_orphan, is_key, fetched_at
         FROM seo_agent_pages WHERE ${where}
        ORDER BY url
        LIMIT $6 OFFSET $7`,
      [...params, input.limit, input.offset],
    );
    return {
      total: Number(total.rows[0]?.n ?? 0),
      rows: rows.rows.map((row) => ({
        id: String(row.id),
        url: String(row.url),
        status_code: asNum(row.status_code),
        indexable: row.indexable == null ? null : row.indexable === true,
        title: row.title == null ? null : String(row.title),
        h1: row.h1 == null ? null : String(row.h1),
        word_count: asNum(row.word_count),
        inlinks: asNum(row.inlinks),
        is_orphan: row.is_orphan === true,
        is_key: row.is_key === true,
        fetched_at: asIso(row.fetched_at),
      })),
    };
  }

  async setPageKey(siteId: string, pageId: string, isKey: boolean): Promise<Record<string, unknown> | null> {
    const result = await this.db.query(
      `UPDATE seo_agent_pages SET is_key = $3
        WHERE site_id = $1::uuid AND id = $2::uuid
        RETURNING id::text, url, status_code, indexable, title, h1, word_count, inlinks, is_orphan, is_key, fetched_at`,
      [siteId, pageId, isKey],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      url: String(row.url),
      status_code: asNum(row.status_code),
      indexable: row.indexable == null ? null : row.indexable === true,
      title: row.title == null ? null : String(row.title),
      h1: row.h1 == null ? null : String(row.h1),
      word_count: asNum(row.word_count),
      inlinks: asNum(row.inlinks),
      is_orphan: row.is_orphan === true,
      is_key: row.is_key === true,
      fetched_at: asIso(row.fetched_at),
    };
  }

  async latestAudit(siteId: string, type: string): Promise<Record<string, unknown> | null> {
    const audit = await this.db.query(
      `SELECT id::text, audit_type, score, pages_checked, summary, started_at, finished_at
         FROM seo_agent_audits
        WHERE site_id = $1::uuid AND audit_type = $2
        ORDER BY started_at DESC
        LIMIT 1`,
      [siteId, type],
    );
    const row = audit.rows[0];
    if (!row) return null;
    const issues = await this.db.query(
      `SELECT code, severity, message, COUNT(*)::int AS n
         FROM seo_agent_issues
        WHERE audit_id = $1::uuid
        GROUP BY code, severity, message
        ORDER BY n DESC, code
        LIMIT 20`,
      [row.id],
    );
    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    const counts = await this.db.query(
      `SELECT severity, COUNT(*)::int AS n FROM seo_agent_issues WHERE audit_id = $1::uuid GROUP BY severity`,
      [row.id],
    );
    for (const item of counts.rows) {
      const key = String(item.severity) as keyof typeof bySeverity;
      if (key in bySeverity) bySeverity[key] = Number(item.n);
    }
    return {
      id: String(row.id),
      audit_type: String(row.audit_type),
      score: asNum(row.score),
      pages_checked: asNum(row.pages_checked),
      summary: row.summary ?? {},
      started_at: asIso(row.started_at),
      finished_at: asIso(row.finished_at),
      issues_by_severity: bySeverity,
      top_issues: issues.rows.map((item) => ({
        code: String(item.code),
        severity: String(item.severity),
        count: Number(item.n),
        message: String(item.message),
      })),
    };
  }

  async gscDaily(siteId: string, from: string | null, to: string | null): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT day::text AS day, clicks, impressions, ctr, position
         FROM seo_agent_gsc_daily
        WHERE site_id = $1::uuid
          AND ($2::date IS NULL OR day >= $2::date)
          AND ($3::date IS NULL OR day <= $3::date)
        ORDER BY day`,
      [siteId, from, to],
    );
    return result.rows.map((row) => ({
      day: String(row.day).slice(0, 10),
      clicks: Number(row.clicks ?? 0),
      impressions: Number(row.impressions ?? 0),
      ctr: asNum(row.ctr),
      position: asNum(row.position),
    }));
  }

  async rankHistory(siteId: string, limit: number, offset: number): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
    const total = await this.db.query(`SELECT COUNT(*)::int AS n FROM seo_agent_rank_history WHERE site_id = $1::uuid`, [siteId]);
    const result = await this.db.query(
      `SELECT keyword, device, check_date::text AS check_date, rank_absolute, found_url, target_match,
              LAG(rank_absolute) OVER (PARTITION BY tracked_id ORDER BY check_date) AS prev_rank
         FROM seo_agent_rank_history
        WHERE site_id = $1::uuid
        ORDER BY check_date DESC, keyword
        LIMIT $2 OFFSET $3`,
      [siteId, limit, offset],
    );
    return {
      total: Number(total.rows[0]?.n ?? 0),
      rows: result.rows.map((row) => ({
        keyword: String(row.keyword),
        device: row.device == null ? null : String(row.device),
        check_date: String(row.check_date).slice(0, 10),
        rank_absolute: asNum(row.rank_absolute),
        prev_rank: asNum(row.prev_rank),
        found_url: row.found_url == null ? null : String(row.found_url),
        target_match: row.target_match == null ? null : row.target_match === true,
      })),
    };
  }

  async geoSummary(siteId: string, days: number): Promise<Record<string, unknown>> {
    const result = await this.db.query(
      `SELECT brand_mentioned, own_domain_cited, citation_domains, competitors_mentioned, sentiment
         FROM seo_agent_geo_results
        WHERE site_id = $1::uuid AND ran_at >= NOW() - ($2::int * INTERVAL '1 day')`,
      [siteId, days],
    );
    const summary = summariseGeo(result.rows.map((row) => ({
      brandMentioned: row.brand_mentioned === true,
      ownDomainCited: row.own_domain_cited === true,
      citationDomains: (row.citation_domains as string[]) || [],
      competitorsMentioned: (row.competitors_mentioned as string[]) || [],
      sentiment: row.sentiment == null ? null : String(row.sentiment),
    })));
    return { days, ...summary };
  }

  async listClusters(siteId: string, status: string | null, limit: number, offset: number): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
    const total = await this.db.query(
      `SELECT COUNT(*)::int AS n FROM seo_agent_keyword_clusters WHERE site_id = $1::uuid AND ($2::text IS NULL OR status = $2)`,
      [siteId, status],
    );
    const result = await this.db.query(
      `SELECT id::text, cluster_key, label, main_keyword, intent, keyword_count, total_volume, target_url, action, priority_score, status
         FROM seo_agent_keyword_clusters
        WHERE site_id = $1::uuid AND ($2::text IS NULL OR status = $2)
        ORDER BY priority_score DESC NULLS LAST
        LIMIT $3 OFFSET $4`,
      [siteId, status, limit, offset],
    );
    return { total: Number(total.rows[0]?.n ?? 0), rows: result.rows };
  }

  async listRankKeywords(siteId: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, keyword, target_url, device, depth, location_code, language_code, priority, active
         FROM seo_agent_rank_keywords WHERE site_id = $1::uuid AND active IS TRUE ORDER BY priority, keyword`,
      [siteId],
    );
    return result.rows;
  }

  private async writePayload(client: Sql, input: PersistInput, payload: SeoPersist): Promise<void> {
    if (payload.kind === 'crawl') {
      for (const page of payload.pages) await upsertPage(client, input.siteId, page);
      await this.writeAudit(client, input, 'technical', payload);
      await writeHttpsStats(client, input.siteId, payload.https ?? []);
      await writeContentStats(client, input.siteId, payload.contentStats ?? []);
      return;
    }
    if (payload.kind === 'geo_onsite') {
      await this.writeAudit(client, input, 'geo_onsite', payload);
      return;
    }
    if (payload.kind === 'page_metrics') {
      for (const row of payload.rows) await upsertMetric(client, input.siteId, row);
      return;
    }
    if (payload.kind === 'gsc') {
      for (const row of payload.daily) {
        await client.query(
          `INSERT INTO seo_agent_gsc_daily (site_id, day, clicks, impressions, ctr, position)
           VALUES ($1::uuid, $2::date, $3, $4, $5, $6)
           ON CONFLICT (site_id, day) DO UPDATE
             SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, ctr = EXCLUDED.ctr,
                 position = EXCLUDED.position, fetched_at = NOW()`,
          [input.siteId, row.day, toIntOrZero(row.clicks), toIntOrZero(row.impressions), row.ctr, row.position],
        );
      }
      for (const row of payload.queries) {
        if (!row.query || !row.page) continue;
        await client.query(
          `INSERT INTO seo_agent_gsc_queries (site_id, window_start, window_end, query, page, clicks, impressions, ctr, position)
           VALUES ($1::uuid, $2::date, $3::date, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (site_id, window_end, query, page) DO UPDATE
             SET window_start = EXCLUDED.window_start, clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions,
                 ctr = EXCLUDED.ctr, position = EXCLUDED.position`,
          [input.siteId, row.windowStart, row.windowEnd, row.query, row.page, toIntOrZero(row.clicks), toIntOrZero(row.impressions), row.ctr, row.position],
        );
      }
      return;
    }
    if (payload.kind === 'geo_results') {
      for (const row of payload.rows) {
        const sentiment = row.sentiment === 'positive' || row.sentiment === 'neutral' || row.sentiment === 'negative' ? row.sentiment : null;
        await client.query(
          `INSERT INTO seo_agent_geo_results (
             site_id, prompt_id, run_id, engine, brand_mentioned, brand_position, own_domain_cited,
             citation_urls, citation_domains, citation_titles, competitors_mentioned, answer_excerpt,
             est_cost_usd, sentiment, web_search_used, error
           ) VALUES (
             $1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
           )
           ON CONFLICT (site_id, run_id, engine, prompt_id) DO UPDATE
             SET brand_mentioned = EXCLUDED.brand_mentioned, brand_position = EXCLUDED.brand_position,
                 own_domain_cited = EXCLUDED.own_domain_cited, citation_urls = EXCLUDED.citation_urls,
                 citation_domains = EXCLUDED.citation_domains, citation_titles = EXCLUDED.citation_titles,
                 competitors_mentioned = EXCLUDED.competitors_mentioned, answer_excerpt = EXCLUDED.answer_excerpt,
                 est_cost_usd = EXCLUDED.est_cost_usd, sentiment = EXCLUDED.sentiment,
                 web_search_used = EXCLUDED.web_search_used, error = EXCLUDED.error, ran_at = NOW()`,
          [
            input.siteId, row.promptId, input.runId, row.engine, row.brandMentioned, toIntOrNull(row.brandPosition), row.ownDomainCited,
            row.citationUrls, row.citationDomains, row.citationTitles, row.competitorsMentioned, row.answerExcerpt,
            row.estCostUsd, sentiment, row.webSearchUsed, row.error,
          ],
        );
      }
      return;
    }
    if (payload.kind === 'keywords') {
      for (const row of payload.metrics) {
        if (row.searchVolume == null || !Number.isFinite(Number(row.searchVolume))) continue;
        await client.query(
          `INSERT INTO seo_agent_keyword_metrics (keyword, location_code, language_code, search_volume, keyword_difficulty, source)
           VALUES ($1, $2, $3, $4, $5, 'dataforseo')
           ON CONFLICT (keyword, location_code, language_code) DO UPDATE
             SET search_volume = COALESCE(EXCLUDED.search_volume, seo_agent_keyword_metrics.search_volume),
                 keyword_difficulty = COALESCE(EXCLUDED.keyword_difficulty, seo_agent_keyword_metrics.keyword_difficulty),
                 fetched_at = CASE WHEN EXCLUDED.search_volume IS NOT NULL THEN NOW() ELSE seo_agent_keyword_metrics.fetched_at END`,
          [row.keyword, toIntOrNull(row.locationCode) ?? 2704, row.languageCode, toIntOrNull(row.searchVolume), toIntOrNull(row.keywordDifficulty)],
        );
      }
      for (const row of payload.embeddings) {
        await client.query(
          `INSERT INTO seo_agent_embeddings (site_id, kind, ref_key, model, dims, embedding, content_hash)
           VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7)
           ON CONFLICT (kind, ref_key, model, dims) DO UPDATE
             SET embedding = EXCLUDED.embedding, content_hash = EXCLUDED.content_hash, site_id = EXCLUDED.site_id
           WHERE seo_agent_embeddings.content_hash IS DISTINCT FROM EXCLUDED.content_hash`,
          [input.siteId, row.kind, row.refKey, row.model, toIntOrNull(row.dims), JSON.stringify(row.embedding), row.contentHash],
        );
      }
      for (const row of payload.clusters) {
        await client.query(
          `INSERT INTO seo_agent_keyword_clusters (
             site_id, run_id, cluster_key, label, intent, main_keyword, keyword_count, keywords,
             total_volume, target_url, action, priority_score, method, status
           ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, 'proposed')
           ON CONFLICT (site_id, run_id, cluster_key) DO UPDATE
             SET label = EXCLUDED.label, intent = EXCLUDED.intent, main_keyword = EXCLUDED.main_keyword,
                 keyword_count = EXCLUDED.keyword_count, keywords = EXCLUDED.keywords, total_volume = EXCLUDED.total_volume,
                 target_url = EXCLUDED.target_url, action = EXCLUDED.action, priority_score = EXCLUDED.priority_score,
                 method = EXCLUDED.method`,
          [
            input.siteId, input.runId, row.clusterKey, row.label, row.intent, row.mainKeyword, toIntOrNull(row.keywordCount),
            JSON.stringify(row.keywords ?? []), toIntOrNull(row.totalVolume), row.targetUrl, row.action, row.priorityScore, row.method,
          ],
        );
      }
      return;
    }
    if (payload.kind === 'ranks') {
      for (const row of payload.rows) {
        const tracked = await client.query(
          `SELECT id::text FROM seo_agent_rank_keywords
            WHERE site_id = $1::uuid AND keyword = $2 AND ($3::text IS NULL OR device = $3)
            ORDER BY active DESC
            LIMIT 1`,
          [input.siteId, row.keyword, row.device],
        );
        const trackedId = tracked.rows[0]?.id ? String(tracked.rows[0].id) : null;
        if (!trackedId) continue;
        const nextRank = sanitizeRankAbsolute(row.rankAbsolute);
        const incomingPresent = row.rankAbsolute != null && String(row.rankAbsolute).trim() !== '';
        if (incomingPresent && nextRank == null) continue;
        if (row.depthUsed != null) {
          await client.query(
            `INSERT INTO seo_agent_rank_history (
               site_id, tracked_id, keyword, check_date, rank_absolute, found_url, cost_usd, device, target_match, top10, serp_features, depth_used
             ) VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
             ON CONFLICT (tracked_id, check_date) DO UPDATE
               SET rank_absolute = EXCLUDED.rank_absolute, found_url = EXCLUDED.found_url, cost_usd = EXCLUDED.cost_usd,
                   device = EXCLUDED.device, target_match = EXCLUDED.target_match, top10 = EXCLUDED.top10,
                   serp_features = EXCLUDED.serp_features, depth_used = EXCLUDED.depth_used`,
            [
              input.siteId, trackedId, row.keyword, row.checkDate, nextRank, row.foundUrl, row.costUsd,
              row.device, row.targetMatch, JSON.stringify(row.top10 ?? []), row.serpFeatures ?? [], row.depthUsed,
            ],
          );
        } else {
        await client.query(
          `INSERT INTO seo_agent_rank_history (
             site_id, tracked_id, keyword, check_date, rank_absolute, found_url, cost_usd, device, target_match, top10, serp_features
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, $6, $7, $8, $9, $10::jsonb, $11)
           ON CONFLICT (tracked_id, check_date) DO UPDATE
             SET rank_absolute = EXCLUDED.rank_absolute, found_url = EXCLUDED.found_url, cost_usd = EXCLUDED.cost_usd,
                 device = EXCLUDED.device, target_match = EXCLUDED.target_match, top10 = EXCLUDED.top10,
                 serp_features = EXCLUDED.serp_features`,
          [
            input.siteId, trackedId, row.keyword, row.checkDate, nextRank, row.foundUrl, row.costUsd,
            row.device, row.targetMatch, JSON.stringify(row.top10 ?? []), row.serpFeatures ?? [],
          ],
        );
        }
      }
      return;
    }
    if (payload.kind === 'onpage') {
      await this.writeAudit(client, input, 'onpage', { score: null, pagesChecked: payload.issues.length, summary: { source: 'llm' }, issues: payload.issues });
      return;
    }
    if (payload.kind === 'schema') {
      for (const row of payload.proposals) {
        await client.query(
          `INSERT INTO seo_agent_schema_proposals (site_id, run_id, schema_type, jsonld, validation, reason)
           VALUES ($1::uuid, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)
           ON CONFLICT (site_id, run_id, schema_type) DO UPDATE
             SET jsonld = EXCLUDED.jsonld, validation = EXCLUDED.validation, reason = EXCLUDED.reason`,
          [input.siteId, input.runId, row.schemaType, JSON.stringify(row.jsonld), JSON.stringify(row.validation), JSON.stringify(row.reason)],
        );
      }
      return;
    }
    if (payload.kind === 'brief') {
      const status = rowDraftReady(input);
      await client.query(
        `INSERT INTO seo_agent_content_briefs (site_id, cluster_id, run_id, brief_json, draft_md, serp_summary, status)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5, $6::jsonb, $7)
         ON CONFLICT (site_id, run_id) DO UPDATE
           SET cluster_id = COALESCE(EXCLUDED.cluster_id, seo_agent_content_briefs.cluster_id),
               brief_json = EXCLUDED.brief_json, draft_md = EXCLUDED.draft_md,
               serp_summary = EXCLUDED.serp_summary, status = EXCLUDED.status`,
        [input.siteId, payload.clusterId, input.runId, JSON.stringify(payload.brief), payload.draftMd, JSON.stringify(payload.serpSummary), status(payload.draftMd)],
      );
      if (payload.clusterId) {
        await client.query(
          `UPDATE seo_agent_keyword_clusters SET status = 'briefed' WHERE id = $1::uuid AND site_id = $2::uuid`,
          [payload.clusterId, input.siteId],
        );
      }
      return;
    }
    for (const row of payload.suggestions) {
      await client.query(
        `INSERT INTO seo_agent_internal_link_suggestions (site_id, run_id, target_url, source_url, anchor_text, relevance)
         VALUES ($1::uuid, $2, $3, $4, $5, $6)
         ON CONFLICT (site_id, run_id, target_url, source_url) DO UPDATE
           SET anchor_text = EXCLUDED.anchor_text, relevance = EXCLUDED.relevance`,
        [input.siteId, input.runId, row.targetUrl, row.sourceUrl, row.anchorText, row.relevance],
      );
    }
  }

  private async writeAudit(client: Sql, input: PersistInput, auditType: string, audit: { score: number | null; pagesChecked: number; summary: Record<string, unknown>; issues: PersistIssue[] }): Promise<void> {
    const inserted = await client.query(
      `INSERT INTO seo_agent_audits (site_id, audit_type, pages_checked, score, summary, run_id, execution_id, finished_at)
       VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6, $7::uuid, NOW())
       RETURNING id::text`,
      [input.siteId, auditType, toIntOrZero(audit.pagesChecked), audit.score, JSON.stringify(audit.summary), input.runId, input.executionId],
    );
    const auditId = String(inserted.rows[0].id);
    const seen = new Set<string>();
    const codes = audit.issues.map((issue) => fingerprint(issue.code, issue.url));
    if (codes.length) {
      const prior = await client.query(
        `SELECT fingerprint FROM seo_agent_issues WHERE site_id = $1::uuid AND fingerprint = ANY($2::text[])`,
        [input.siteId, codes],
      );
      for (const row of prior.rows) seen.add(String(row.fingerprint));
    }
    for (const issue of audit.issues) {
      if (!issue.code || !issue.message) continue;
      const fp = fingerprint(issue.code, issue.url);
      const isNew = !seen.has(fp);
      seen.add(fp);
      const severity = SEVERITY.has(issue.severity) ? issue.severity : 'info';
      await client.query(
        `INSERT INTO seo_agent_issues (
           audit_id, site_id, url, category, code, severity, message, suggestion, source, status, fingerprint, is_new
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [auditId, input.siteId, issue.url, issue.category || auditType, issue.code, severity, issue.message, issue.suggestion, issue.source || 'rule', issue.status || 'open', fp, isNew],
      );
    }
    const currentFingerprints = audit.issues
      .filter((issue) => issue.code && issue.message)
      .map((issue) => fingerprint(issue.code, issue.url));
    await client.query(
      `UPDATE seo_agent_issues
          SET status = 'resolved',
              resolved_at = NOW(),
              last_checked_at = NOW()
        WHERE site_id = $1::uuid
          AND status = 'open'
          AND COALESCE(category, '') = $3
          AND ($2::text[] IS NULL OR fingerprint IS NULL OR NOT (fingerprint = ANY($2::text[])))`,
      [input.siteId, currentFingerprints.length ? currentFingerprints : null, auditType],
    ).catch(async () => {
      await client.query(
        `UPDATE seo_agent_issues
            SET status = 'resolved'
          WHERE site_id = $1::uuid
            AND status = 'open'
            AND COALESCE(category, '') = $3
            AND ($2::text[] IS NULL OR fingerprint IS NULL OR NOT (fingerprint = ANY($2::text[])))`,
        [input.siteId, currentFingerprints.length ? currentFingerprints : null, auditType],
      );
    });
    await client.query(
      `UPDATE seo_agent_issues SET last_checked_at = NOW() WHERE site_id = $1::uuid AND status = 'open' AND COALESCE(category, '') = $2`,
      [input.siteId, auditType],
    ).catch(() => undefined);
  }

  private async writeCosts(client: Sql, input: PersistInput): Promise<void> {
    for (const cost of input.costs) {
      if (!Number.isFinite(cost.costUsd) || cost.costUsd < 0) continue;
      await client.query(
        `INSERT INTO automation_cost_ledger (execution_id, node_key, provider, units, cost_usd, customer_id, project_id)
         VALUES ($1::uuid, $2, $3, 1, $4, $5::bigint, $6::uuid)`,
        [input.executionId, input.nodeKey, cost.provider, cost.costUsd, input.customerId, input.projectId],
      );
    }
  }
}

function rowDraftReady(input: PersistInput): (draft: string | null) => string {
  void input;
  return (draft) => (draft && draft.trim() ? 'draft_ready' : 'proposed');
}

function fingerprint(code: string, url: string | null): string {
  return createHash('md5').update(`${code}|${url ?? ''}`).digest('hex');
}

async function upsertPage(client: Sql, siteId: string, page: PersistPage): Promise<void> {
  await client.query(
    `INSERT INTO seo_agent_pages (
       site_id, url, status_code, indexable, canonical, title, meta_desc, h1, h1_count, word_count,
       inlinks, is_orphan, text_excerpt, content_hash, schema_types, hreflang, redirect_to, fetch_error, fetched_at
     ) VALUES (
       $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, NOW()
     )
     ON CONFLICT (site_id, url) DO UPDATE SET
       status_code = EXCLUDED.status_code, indexable = EXCLUDED.indexable, canonical = EXCLUDED.canonical,
       title = EXCLUDED.title, meta_desc = EXCLUDED.meta_desc, h1 = EXCLUDED.h1, h1_count = EXCLUDED.h1_count,
       word_count = EXCLUDED.word_count, inlinks = EXCLUDED.inlinks, is_orphan = EXCLUDED.is_orphan,
       text_excerpt = EXCLUDED.text_excerpt, content_hash = EXCLUDED.content_hash,
       schema_types = EXCLUDED.schema_types, hreflang = EXCLUDED.hreflang,
       redirect_to = EXCLUDED.redirect_to, fetch_error = EXCLUDED.fetch_error, fetched_at = NOW()`,
    [
      siteId, page.url, toIntOrNull(page.statusCode), page.indexable, page.canonical, page.title, page.metaDesc, page.h1,
      toIntOrNull(page.h1Count), toIntOrNull(page.wordCount), toIntOrNull(page.inlinks), page.isOrphan, page.textExcerpt, page.contentHash,
      page.schemaTypes, JSON.stringify(page.hreflang ?? []), page.redirectTo, page.fetchError,
    ],
  );
}

async function writeHttpsStats(
  client: Sql,
  siteId: string,
  rows: Array<{ url: string; https: boolean | null; redirectTo: string | null }>,
): Promise<void> {
  if (!rows.length) return;
  await client.query('SAVEPOINT seo_https_stats');
  try {
    for (const row of rows) {
      await client.query(
        `INSERT INTO seo_agent_page_content_stats (site_id, url, https, redirect_to, fetched_at)
         VALUES ($1::uuid, $2, $3, $4, NOW())
         ON CONFLICT (site_id, url) DO UPDATE
           SET https = EXCLUDED.https, redirect_to = EXCLUDED.redirect_to, fetched_at = NOW()`,
        [siteId, row.url, row.https, row.redirectTo],
      );
    }
    await client.query('RELEASE SAVEPOINT seo_https_stats');
  } catch (err) {
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    await client.query('ROLLBACK TO SAVEPOINT seo_https_stats');
    await client.query('RELEASE SAVEPOINT seo_https_stats');
    if (code !== '42P01' && code !== '42703') throw err;
  }
}

async function writeContentStats(
  client: Sql,
  siteId: string,
  rows: NonNullable<Extract<SeoPersist, { kind: 'crawl' }>['contentStats']>,
): Promise<void> {
  if (!rows.length) return;
  await client.query('SAVEPOINT seo_content_stats');
  try {
    for (const row of rows) {
      await client.query(
        `INSERT INTO seo_agent_page_content_stats
           (site_id, url, h2_count, image_count, images_missing_alt, internal_links, external_links, faq_count,
            title_length, meta_desc_length, word_count, schema_types, page_type, quality_score, fetched_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
         ON CONFLICT (site_id, url) DO UPDATE SET
           h2_count = EXCLUDED.h2_count,
           image_count = EXCLUDED.image_count,
           images_missing_alt = EXCLUDED.images_missing_alt,
           internal_links = EXCLUDED.internal_links,
           external_links = EXCLUDED.external_links,
           faq_count = EXCLUDED.faq_count,
           title_length = EXCLUDED.title_length,
           meta_desc_length = EXCLUDED.meta_desc_length,
           word_count = EXCLUDED.word_count,
           schema_types = EXCLUDED.schema_types,
           page_type = EXCLUDED.page_type,
           quality_score = EXCLUDED.quality_score,
           fetched_at = NOW()`,
        [
          siteId, row.url, row.h2Count, row.imageCount, row.imagesMissingAlt, row.internalLinks, row.externalLinks,
          row.faqCount, row.titleLength, row.metaDescLength, row.wordCount, row.schemaTypes, row.pageType, row.qualityScore,
        ],
      );
    }
    await client.query('RELEASE SAVEPOINT seo_content_stats');
  } catch (err) {
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    await client.query('ROLLBACK TO SAVEPOINT seo_content_stats');
    await client.query('RELEASE SAVEPOINT seo_content_stats');
    if (code !== '42P01' && code !== '42703') throw err;
  }
}

async function upsertMetric(client: Sql, siteId: string, row: Extract<SeoPersist, { kind: 'page_metrics' }>['rows'][number]): Promise<void> {
  // Column types: perf_score NUMERIC(5,1), lcp_ms/inp_ms/crux_*_ms INT, cls/crux_cls_p75 NUMERIC(8,4).
  const values = [
    toDecimalOrNull(row.perfScore, 1), roundMs(row.lcpMs), roundMs(row.inpMs), toDecimalOrNull(row.cls, 4),
    roundMs(row.cruxLcp), roundMs(row.cruxInp), toDecimalOrNull(row.cruxCls, 4), row.cruxAvailable,
  ];
  const updated = await client.query(
    `UPDATE seo_agent_page_metrics
        SET perf_score = $4, lcp_ms = $5, inp_ms = $6, cls = $7,
            crux_lcp_p75_ms = $8, crux_inp_p75_ms = $9, crux_cls_p75 = $10, crux_available = $11, measured_at = NOW()
      WHERE id = (
        SELECT id FROM seo_agent_page_metrics
         WHERE site_id = $1::uuid AND url = $2 AND strategy = $3
           AND (measured_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
         ORDER BY measured_at DESC
         LIMIT 1
      )
      RETURNING id`,
    [siteId, row.url, row.strategy || 'mobile', ...values],
  );
  if (updated.rows[0]) return;
  await client.query(
    `INSERT INTO seo_agent_page_metrics (
       site_id, url, strategy, perf_score, lcp_ms, inp_ms, cls, crux_lcp_p75_ms, crux_inp_p75_ms, crux_cls_p75, crux_available
     ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [siteId, row.url, row.strategy || 'mobile', ...values],
  );
}

function auditStatus(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    score: row.score,
    pages_checked: row.pages_checked,
    at: row.finished_at || row.started_at,
  };
}

function asIso(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function asDay(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function asNum(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
