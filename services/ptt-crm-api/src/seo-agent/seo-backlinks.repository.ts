import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';

export interface BacklinkSnapshotRow {
  id: string;
  customer_id: string;
  period: string;
  domain: string;
  role: string;
  backlinks: number | null;
  referring_domains: number | null;
  referring_domains_dofollow: number | null;
  dofollow_ratio: number | null;
  domain_rank: number | null;
  domain_rank_scale: string | null;
  source: string;
  manual_input_id: string | null;
  fetched_at: string;
  rank_label: string;
}

@Injectable()
export class SeoBacklinksRepository implements OnModuleDestroy {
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
    const result = await this.db().query(`SELECT to_regclass('public.seo_backlink_snapshots') AS name`);
    return Boolean(result.rows[0]?.name);
  }

  async list(customerId: string, period: string): Promise<BacklinkSnapshotRow[]> {
    const result = await this.db().query(
      `SELECT id::text, customer_id::text, period, domain, role, backlinks, referring_domains,
              referring_domains_dofollow, dofollow_ratio, domain_rank, domain_rank_scale, source,
              manual_input_id::text, fetched_at::text
         FROM seo_backlink_snapshots
        WHERE customer_id = $1::bigint AND period = $2
        ORDER BY role, domain, source`,
      [customerId, period],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      customer_id: String(row.customer_id),
      period: String(row.period),
      domain: String(row.domain),
      role: String(row.role),
      backlinks: row.backlinks == null ? null : Number(row.backlinks),
      referring_domains: row.referring_domains == null ? null : Number(row.referring_domains),
      referring_domains_dofollow: row.referring_domains_dofollow == null ? null : Number(row.referring_domains_dofollow),
      dofollow_ratio: row.dofollow_ratio == null ? null : Number(row.dofollow_ratio),
      domain_rank: row.domain_rank == null ? null : Number(row.domain_rank),
      domain_rank_scale: row.domain_rank_scale ? String(row.domain_rank_scale) : null,
      source: String(row.source),
      manual_input_id: row.manual_input_id ? String(row.manual_input_id) : null,
      fetched_at: String(row.fetched_at),
      rank_label: '',
    }));
  }

  async upsert(input: {
    customerId: string;
    siteId: string | null;
    period: string;
    domain: string;
    role: 'client' | 'competitor';
    backlinks: number | null;
    referringDomains: number | null;
    referringDomainsDofollow: number | null;
    dofollowRatio: number | null;
    domainRank: number | null;
    domainRankScale: string | null;
    source: 'dataforseo' | 'ahrefs_csv' | 'manual_csv';
    manualInputId: string | null;
  }): Promise<void> {
    await this.db().query(
      `INSERT INTO seo_backlink_snapshots
         (customer_id, site_id, period, domain, role, backlinks, referring_domains, referring_domains_dofollow,
          dofollow_ratio, domain_rank, domain_rank_scale, source, manual_input_id, fetched_at)
       VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::uuid, NOW())
       ON CONFLICT (customer_id, period, domain, source) DO UPDATE
         SET backlinks = EXCLUDED.backlinks,
             referring_domains = EXCLUDED.referring_domains,
             referring_domains_dofollow = EXCLUDED.referring_domains_dofollow,
             dofollow_ratio = EXCLUDED.dofollow_ratio,
             domain_rank = EXCLUDED.domain_rank,
             domain_rank_scale = EXCLUDED.domain_rank_scale,
             manual_input_id = EXCLUDED.manual_input_id,
             fetched_at = NOW()`,
      [
        input.customerId, input.siteId, input.period, input.domain, input.role,
        input.backlinks, input.referringDomains, input.referringDomainsDofollow, input.dofollowRatio,
        input.domainRank, input.domainRankScale, input.source, input.manualInputId,
      ],
    );
  }

  async deleteByManualInput(manualInputId: string): Promise<void> {
    await this.db().query(`DELETE FROM seo_backlink_snapshots WHERE manual_input_id = $1::uuid`, [manualInputId]);
  }
}
