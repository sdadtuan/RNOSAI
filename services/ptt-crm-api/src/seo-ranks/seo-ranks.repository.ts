import { BadRequestException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { parseRankCsv } from './seo-rank-csv';
import { SEO_RANKS_SCHEMA } from './seo-ranks.constants';
import { SeoRankCaptureResult, SeoRankKeywordRow, SeoRankSovSummary } from './seo-ranks.types';
import { fetchSerpResults, positionForDomain } from './seo-serp.util';
import { normalizeRankPhrase, serpUnconfiguredMessage } from '../seo-common/seo-uat-consolidated';

const SCHEMA = SEO_RANKS_SCHEMA;

@Injectable()
export class SeoRanksRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async domainHint(customerId: number): Promise<string> {
    const sites = await this.db.query<{ domain: string }>(
      `SELECT domain FROM seo_agent_sites
       WHERE customer_id = $1 AND COALESCE(domain, '') <> ''
       ORDER BY domain ASC
       LIMIT 1`,
      [customerId],
    );
    const siteDomain = String(sites.rows[0]?.domain ?? '')
      .replace(/^https?:\/\//, '')
      .split('/')[0] ?? '';
    if (siteDomain) return siteDomain;
    const result = await this.db.query(
      `SELECT domains_json FROM ${SCHEMA}.seo_client_settings WHERE customer_id = $1`,
      [customerId],
    );
    const raw = result.rows[0]?.domains_json;
    let domains: string[] = [];
    if (Array.isArray(raw)) domains = raw.map(String);
    else if (raw) {
      try {
        const parsed = JSON.parse(String(raw));
        if (Array.isArray(parsed)) domains = parsed.map(String);
      } catch {
        domains = [];
      }
    }
    return (domains[0] ?? '').replace(/^https?:\/\//, '').split('/')[0] ?? '';
  }

  async listKeywords(customerId: number): Promise<SeoRankKeywordRow[]> {
    const result = await this.db.query(
      `SELECT t.*,
              (
                SELECT s.position FROM ${SCHEMA}.seo_rank_snapshots s
                WHERE s.tracked_keyword_id = t.id
                ORDER BY s.snapshot_date DESC, s.id DESC LIMIT 1
              ) AS latest_position,
              (
                SELECT s.snapshot_date::text FROM ${SCHEMA}.seo_rank_snapshots s
                WHERE s.tracked_keyword_id = t.id
                ORDER BY s.snapshot_date DESC, s.id DESC LIMIT 1
              ) AS latest_date
       FROM ${SCHEMA}.seo_rank_tracked_keywords t
       WHERE t.customer_id = $1 AND t.status = 'active'
       ORDER BY t.phrase ASC`,
      [customerId],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      customer_id: Number(row.customer_id),
      keyword_id: row.keyword_id != null ? Number(row.keyword_id) : null,
      phrase: String(row.phrase ?? ''),
      target_url: String(row.target_url ?? ''),
      locale: String(row.locale ?? 'vi-VN'),
      status: String(row.status ?? 'active'),
      latest_position: row.latest_position != null ? Number(row.latest_position) : null,
      latest_date: row.latest_date != null ? String(row.latest_date) : null,
      created_at: row.created_at != null ? String(row.created_at) : null,
      market: row.market != null ? String(row.market) : 'VN',
      device: row.device != null ? String(row.device) : 'desktop',
    }));
  }

  async addKeyword(customerId: number, body: Record<string, unknown>): Promise<SeoRankKeywordRow> {
    const phrase = normalizeRankPhrase(String(body.phrase ?? ''));
    if (!phrase) throw new BadRequestException({ error: 'missing_phrase' });
    const locale = String(body.locale ?? 'vi-VN');
    const market = String(body.market ?? 'VN');
    const device = String(body.device ?? 'desktop');
    let result;
    try {
      result = await this.db.query(
        `INSERT INTO ${SCHEMA}.seo_rank_tracked_keywords (
           customer_id, keyword_id, phrase, target_url, locale, status, market, device
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)
         ON CONFLICT (customer_id, phrase, market, device) DO UPDATE SET status = 'active', target_url = EXCLUDED.target_url
         RETURNING *`,
        [
          customerId,
          body.keyword_id != null ? Number(body.keyword_id) : null,
          phrase,
          String(body.target_url ?? ''),
          locale,
          market,
          device,
        ],
      );
    } catch {
      result = await this.db.query(
        `INSERT INTO ${SCHEMA}.seo_rank_tracked_keywords (
           customer_id, keyword_id, phrase, target_url, locale, status
         ) VALUES ($1, $2, $3, $4, $5, 'active')
         ON CONFLICT (customer_id, phrase, locale) DO UPDATE SET status = 'active', target_url = EXCLUDED.target_url
         RETURNING *`,
        [
          customerId,
          body.keyword_id != null ? Number(body.keyword_id) : null,
          phrase,
          String(body.target_url ?? ''),
          locale,
        ],
      );
    }
    const row = result.rows[0];
    return {
      id: Number(row.id),
      customer_id: Number(row.customer_id),
      keyword_id: row.keyword_id != null ? Number(row.keyword_id) : null,
      phrase: String(row.phrase),
      target_url: String(row.target_url),
      locale: String(row.locale),
      status: String(row.status),
      latest_position: null,
      latest_date: null,
      created_at: row.created_at != null ? String(row.created_at) : null,
      market: row.market != null ? String(row.market) : 'VN',
      device: row.device != null ? String(row.device) : 'desktop',
    };
  }

  async recordSnapshot(input: {
    trackedKeywordId: number;
    snapshotDate: string;
    position: number | null;
    urlFound: string;
    source: string;
    market?: string;
    device?: string;
  }): Promise<void> {
    const market = String(input.market ?? 'VN');
    const device = String(input.device ?? 'desktop');
    try {
      await this.db.query(
        `INSERT INTO ${SCHEMA}.seo_rank_snapshots (
           tracked_keyword_id, snapshot_date, position, url_found, source, market, device
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tracked_keyword_id, snapshot_date, source)
         DO UPDATE SET position = EXCLUDED.position, url_found = EXCLUDED.url_found,
                       market = EXCLUDED.market, device = EXCLUDED.device`,
        [input.trackedKeywordId, input.snapshotDate, input.position, input.urlFound, input.source, market, device],
      );
    } catch {
      await this.db.query(
        `INSERT INTO ${SCHEMA}.seo_rank_snapshots (
           tracked_keyword_id, snapshot_date, position, url_found, source
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tracked_keyword_id, snapshot_date, source)
         DO UPDATE SET position = EXCLUDED.position, url_found = EXCLUDED.url_found`,
        [input.trackedKeywordId, input.snapshotDate, input.position, input.urlFound, input.source],
      );
    }
  }

  async importCsv(
    customerId: number,
    csvText: string,
  ): Promise<{ tracked_added: number; snapshots: number; errors: Array<{ line: number; error: string }> }> {
    const parsed = parseRankCsv(csvText);
    let trackedAdded = 0;
    let snapshots = 0;
    for (const row of parsed.rows) {
      const existing = await this.db.query(
        `SELECT id FROM ${SCHEMA}.seo_rank_tracked_keywords
         WHERE customer_id = $1 AND phrase = $2 AND locale = 'vi-VN'`,
        [customerId, normalizeRankPhrase(row.phrase)],
      );
      let tid: number;
      if (existing.rows[0]) {
        tid = Number(existing.rows[0].id);
      } else {
        const kw = await this.addKeyword(customerId, { phrase: row.phrase });
        tid = kw.id;
        trackedAdded += 1;
      }
      await this.recordSnapshot({
        trackedKeywordId: tid,
        snapshotDate: row.date,
        position: row.position,
        urlFound: row.url,
        source: row.source,
        market: 'VN',
        device: 'desktop',
      });
      snapshots += 1;
    }
    return { tracked_added: trackedAdded, snapshots, errors: parsed.errors };
  }

  async captureRanks(customerId: number): Promise<SeoRankCaptureResult> {
    const domainHint = await this.domainHint(customerId);
    const keywords = await this.listKeywords(customerId);
    const snapDate = new Date().toISOString().slice(0, 10);
    let captured = 0;
    const errors: string[] = [];
    for (const kw of keywords) {
      const phrase = kw.phrase.trim();
      if (!phrase) continue;
      try {
        const { results, source, error } = await fetchSerpResults(phrase, domainHint);
        if (source === 'unconfigured' || source === 'stub') {
          errors.push(`${phrase}: ${error || serpUnconfiguredMessage()}`);
          continue;
        }
        const { position, url } = positionForDomain(results, domainHint);
        await this.recordSnapshot({
          trackedKeywordId: kw.id,
          snapshotDate: snapDate,
          position,
          urlFound: url,
          source,
          market: kw.market ?? 'VN',
          device: kw.device ?? 'desktop',
        });
        captured += 1;
      } catch (err) {
        errors.push(`${phrase}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { customer_id: customerId, captured, domain_hint: domainHint, errors };
  }

  async shareOfVoice(customerId: number, topN = 10): Promise<SeoRankSovSummary> {
    const domainHint = await this.domainHint(customerId);
    const keywords = await this.listKeywords(customerId);
    if (!keywords.length) {
      return { customer_id: customerId, domain_hint: domainHint, tracked: 0, in_top_n: 0, sov_pct: null, measured: 0, top_n: topN, formula: 'N/A – chưa có lần đo' };
    }
    const measured = keywords.filter((kw) => kw.latest_position != null);
    if (!measured.length) {
      return { customer_id: customerId, domain_hint: domainHint, tracked: keywords.length, in_top_n: 0, sov_pct: null, measured: 0, top_n: topN, formula: 'N/A – chưa có lần đo' };
    }
    let inTop = 0;
    for (const kw of measured) {
      if (kw.latest_position != null && kw.latest_position <= topN) inTop += 1;
    }
    return {
      customer_id: customerId,
      domain_hint: domainHint,
      tracked: keywords.length,
      in_top_n: inTop,
      sov_pct: Math.round((inTop * 10000) / measured.length) / 100,
      measured: measured.length,
      top_n: topN,
      formula: `SOV = số keyword trong top ${topN} / số keyword đã đo (${measured.length})`,
    };
  }

  async listSnapshots(customerId: number, filters?: { from?: string; to?: string; device?: string; market?: string }) {
    const values: unknown[] = [customerId];
    let sql = `SELECT s.id, s.tracked_keyword_id, t.phrase, s.snapshot_date::text, s.position, s.url_found, s.source,
                      s.market, s.device
                 FROM ${SCHEMA}.seo_rank_snapshots s
                 JOIN ${SCHEMA}.seo_rank_tracked_keywords t ON t.id = s.tracked_keyword_id
                WHERE t.customer_id = $1`;
    if (filters?.from) {
      values.push(filters.from);
      sql += ` AND s.snapshot_date >= $${values.length}::date`;
    }
    if (filters?.to) {
      values.push(filters.to);
      sql += ` AND s.snapshot_date <= $${values.length}::date`;
    }
    if (filters?.market) {
      values.push(filters.market);
      sql += ` AND COALESCE(NULLIF(s.market, ''), t.market, 'VN') = $${values.length}`;
    }
    if (filters?.device) {
      values.push(filters.device);
      sql += ` AND COALESCE(NULLIF(s.device, ''), t.device, 'desktop') = $${values.length}`;
    }
    sql += ' ORDER BY s.snapshot_date DESC, s.id DESC LIMIT 500';
    try {
      const result = await this.db.query(sql, values);
      return result.rows;
    } catch {
      const fallbackValues: unknown[] = [customerId];
      let fallbackSql = `SELECT s.id, s.tracked_keyword_id, t.phrase, s.snapshot_date::text, s.position, s.url_found, s.source
           FROM ${SCHEMA}.seo_rank_snapshots s
           JOIN ${SCHEMA}.seo_rank_tracked_keywords t ON t.id = s.tracked_keyword_id
          WHERE t.customer_id = $1`;
      if (filters?.from) {
        fallbackValues.push(filters.from);
        fallbackSql += ` AND s.snapshot_date >= $${fallbackValues.length}::date`;
      }
      if (filters?.to) {
        fallbackValues.push(filters.to);
        fallbackSql += ` AND s.snapshot_date <= $${fallbackValues.length}::date`;
      }
      fallbackSql += ' ORDER BY s.snapshot_date DESC, s.id DESC LIMIT 500';
      const fallback = await this.db.query(fallbackSql, fallbackValues);
      return fallback.rows;
    }
  }

  async syncOnboardingKeywords(customerId: number): Promise<{ synced: number }> {
    const sites = await this.db.query<{ id: string }>(
      `SELECT id::text FROM seo_agent_sites WHERE customer_id = $1 AND active IS TRUE`,
      [customerId],
    );
    let synced = 0;
    for (const site of sites.rows) {
      const rows = await this.db.query(
        `SELECT keyword, target_url, device FROM seo_agent_rank_keywords WHERE site_id = $1::uuid AND active IS TRUE`,
        [site.id],
      );
      for (const row of rows.rows) {
        await this.addKeyword(customerId, {
          phrase: String(row.keyword ?? ''),
          target_url: String(row.target_url ?? ''),
          device: String(row.device ?? 'desktop'),
        });
        synced += 1;
      }
    }
    return { synced };
  }
}
