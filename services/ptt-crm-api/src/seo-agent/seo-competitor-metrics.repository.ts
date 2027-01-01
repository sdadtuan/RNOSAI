import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';

@Injectable()
export class SeoCompetitorMetricsRepository implements OnModuleDestroy {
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

  async tablesReady(): Promise<boolean> {
    const result = await this.db().query(
      `SELECT to_regclass('public.seo_keyword_gap') AS gap, to_regclass('public.seo_competitor_traffic_snapshots') AS traffic`,
    );
    return Boolean(result.rows[0]?.gap && result.rows[0]?.traffic);
  }

  async latestRanks(siteId: string, period: string): Promise<Array<{ keyword: string; rank: number | null; top10: unknown; checkDate: string }>> {
    const result = await this.db().query(
      `SELECT DISTINCT ON (keyword) keyword, rank_absolute, top10, check_date::text
         FROM seo_agent_rank_history
        WHERE site_id = $1::uuid
          AND check_date >= ($2 || '-01')::date
          AND check_date < (($2 || '-01')::date + INTERVAL '1 month')
        ORDER BY keyword, check_date DESC`,
      [siteId, period],
    );
    return result.rows.map((row) => ({
      keyword: String(row.keyword),
      rank: row.rank_absolute == null ? null : Number(row.rank_absolute),
      top10: row.top10,
      checkDate: String(row.check_date).slice(0, 10),
    }));
  }

  async replaceGaps(customerId: string, siteId: string, period: string, rows: Array<{
    keyword: string; clientRank: number | null; competitorDomain: string; competitorPosition: number; checkDate: string;
  }>): Promise<void> {
    const client = await this.db().connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM seo_keyword_gap WHERE customer_id = $1::bigint AND period = $2`, [customerId, period]);
      for (const row of rows) {
        await client.query(
          `INSERT INTO seo_keyword_gap
             (customer_id, site_id, period, keyword, client_rank, competitor_domain, competitor_position, rank_check_date, source)
           VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6, $7, $8::date, 'rank_top10')`,
          [customerId, siteId, period, row.keyword, row.clientRank, row.competitorDomain, row.competitorPosition, row.checkDate],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listGaps(customerId: string, period: string) {
    const result = await this.db().query(
      `SELECT keyword, client_rank, competitor_domain, competitor_position, rank_check_date::text, source, computed_at::text
         FROM seo_keyword_gap WHERE customer_id = $1::bigint AND period = $2
         ORDER BY keyword, competitor_position`,
      [customerId, period],
    );
    return result.rows.map((row) => ({
      keyword: String(row.keyword),
      client_rank: row.client_rank == null ? null : Number(row.client_rank),
      competitor_domain: String(row.competitor_domain),
      competitor_position: Number(row.competitor_position),
      rank_check_date: String(row.rank_check_date).slice(0, 10),
      source: String(row.source),
      computed_at: String(row.computed_at),
    }));
  }

  async upsertTraffic(customerId: string, period: string, domain: string, estimated: number | null): Promise<void> {
    await this.db().query(
      `INSERT INTO seo_competitor_traffic_snapshots (customer_id, period, domain, estimated_traffic, source, fetched_at)
       VALUES ($1::bigint, $2, $3, $4, 'dataforseo_labs', NOW())
       ON CONFLICT (customer_id, period, domain, source) DO UPDATE
         SET estimated_traffic = EXCLUDED.estimated_traffic, fetched_at = NOW()`,
      [customerId, period, domain, estimated],
    );
  }

  async listTraffic(customerId: string, period: string) {
    const result = await this.db().query(
      `SELECT domain, estimated_traffic, source, fetched_at::text
         FROM seo_competitor_traffic_snapshots
        WHERE customer_id = $1::bigint AND period = $2
        ORDER BY domain`,
      [customerId, period],
    );
    return result.rows.map((row) => ({
      domain: String(row.domain),
      estimated_traffic: row.estimated_traffic == null ? null : Number(row.estimated_traffic),
      source: String(row.source),
      fetched_at: String(row.fetched_at),
      label: 'Lưu lượng ước tính (DataForSEO Labs)',
    }));
  }
}
