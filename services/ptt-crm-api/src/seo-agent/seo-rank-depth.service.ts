import { Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { seoRankDepth100Enabled } from './seo-report-flags';
import { top100Label, topBand } from './seo-rank-depth';

@Injectable()
export class SeoRankDepthService implements OnModuleDestroy {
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

  async readForCustomer(customerId: string, period: string) {
    if (!seoRankDepth100Enabled()) throw new NotFoundException({ error: 'seo_rank_depth_disabled', flag: 'SEO_RANK_DEPTH_100_ENABLED' });
    const col = await this.db().query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_rank_history' AND column_name = 'depth_used'`,
    );
    if (!col.rows[0]) {
      return { customerId, period, reason: 'cột depth_used chưa có', top10: null, top100: null, top100Reason: 'độ sâu kiểm tra chưa đủ 100', rows: [] };
    }
    const result = await this.db().query(
      `SELECT DISTINCT ON (h.keyword) h.keyword, h.rank_absolute, h.depth_used, h.check_date::text, h.source
         FROM seo_agent_rank_history h
         JOIN seo_agent_sites s ON s.id = h.site_id
        WHERE s.customer_id = $1::bigint
          AND h.check_date >= ($2 || '-01')::date
          AND h.check_date < (($2 || '-01')::date + INTERVAL '1 month')
        ORDER BY h.keyword, h.check_date DESC`,
      [customerId, period],
    );
    if (!result.rows.length) {
      return { customerId, period, reason: 'chưa có lần kiểm thứ hạng trong kỳ', top10: null, top100: null, top100Reason: 'chưa có lần kiểm thứ hạng trong kỳ', rows: [] };
    }
    const rows = result.rows.map((row) => ({
      keyword: String(row.keyword),
      rank: row.rank_absolute == null ? null : Number(row.rank_absolute),
      depth_used: row.depth_used == null ? null : Number(row.depth_used),
      check_date: String(row.check_date).slice(0, 10),
      source: 'seo_agent_rank_history',
    }));
    const depthOk = rows.every((row) => row.depth_used != null && row.depth_used >= 100);
    const top100 = top100Label(depthOk ? 100 : 30);
    return {
      customerId,
      period,
      reason: null,
      top10: rows.filter((row) => topBand(row.rank, 10)).length,
      top100: top100.countReady ? rows.filter((row) => topBand(row.rank, 100)).length : null,
      top100Reason: top100.reason,
      rows,
    };
  }

  async readDepthForReport(customerId: string, period: string) {
    return this.readForCustomer(customerId, period);
  }
}
