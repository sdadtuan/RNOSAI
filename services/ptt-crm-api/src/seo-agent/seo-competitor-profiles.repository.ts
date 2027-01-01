import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';

export const COMPETITOR_GROUPS = ['trực tiếp', 'gián tiếp', 'thị trường', 'tìm kiếm'] as const;
export type CompetitorGroup = (typeof COMPETITOR_GROUPS)[number];

export interface CompetitorProfileRow {
  id: string;
  customer_id: string;
  site_id: string | null;
  domain: string;
  name: string;
  competitor_group: string;
  selection_reason: string;
  notes: string;
  source: string;
  entered_by: string;
  entered_at: string;
  updated_by: string;
  updated_at: string;
  approval_status: string;
  approved_by: string | null;
  approved_at: string | null;
  active: boolean;
}

const SELECT = `id::text, customer_id::text, site_id::text, domain, name, competitor_group, selection_reason, notes,
  source, entered_by, entered_at::text, updated_by, updated_at::text, approval_status, approved_by, approved_at::text, active`;

@Injectable()
export class SeoCompetitorProfilesRepository implements OnModuleDestroy {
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
    const result = await this.db().query(`SELECT to_regclass('public.seo_competitor_profiles') AS name`);
    return Boolean(result.rows[0]?.name);
  }

  async siteForCustomer(customerId: string): Promise<{ siteId: string; domain: string; competitors: unknown } | null> {
    const result = await this.db().query(
      `SELECT id::text, domain, competitors
         FROM seo_agent_sites
        WHERE customer_id = $1::bigint AND active
        ORDER BY created_at
        LIMIT 1`,
      [customerId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { siteId: String(row.id), domain: String(row.domain), competitors: row.competitors };
  }

  async list(customerId: string): Promise<CompetitorProfileRow[]> {
    const result = await this.db().query(
      `SELECT ${SELECT} FROM seo_competitor_profiles WHERE customer_id = $1::bigint ORDER BY domain`,
      [customerId],
    );
    return result.rows.map(mapRow);
  }

  async get(id: string): Promise<CompetitorProfileRow | null> {
    const result = await this.db().query(`SELECT ${SELECT} FROM seo_competitor_profiles WHERE id = $1::uuid`, [id]);
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async insertIfAbsent(input: {
    customerId: string;
    siteId: string | null;
    domain: string;
    name: string;
    source: 'onboarding' | 'manual';
    actor: string;
    competitorGroup?: string;
    selectionReason?: string;
    notes?: string;
  }): Promise<CompetitorProfileRow | null> {
    const result = await this.db().query(
      `INSERT INTO seo_competitor_profiles
         (customer_id, site_id, domain, name, competitor_group, selection_reason, notes, source, entered_by, updated_by)
       VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $9)
       ON CONFLICT (customer_id, domain) DO NOTHING
       RETURNING ${SELECT}`,
      [
        input.customerId,
        input.siteId,
        input.domain,
        input.name,
        input.competitorGroup ?? 'trực tiếp',
        input.selectionReason ?? '',
        input.notes ?? '',
        input.source,
        input.actor,
      ],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async update(id: string, input: {
    name: string;
    competitorGroup: string;
    selectionReason: string;
    notes: string;
    actor: string;
  }): Promise<CompetitorProfileRow | null> {
    const result = await this.db().query(
      `UPDATE seo_competitor_profiles
          SET name = $2,
              competitor_group = $3,
              selection_reason = $4,
              notes = $5,
              updated_by = $6,
              updated_at = NOW(),
              approval_status = 'pending',
              approved_by = NULL,
              approved_at = NULL
        WHERE id = $1::uuid
        RETURNING ${SELECT}`,
      [id, input.name, input.competitorGroup, input.selectionReason, input.notes, input.actor],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async decide(id: string, decision: 'approved' | 'rejected', actor: string): Promise<CompetitorProfileRow | null> {
    const result = await this.db().query(
      `UPDATE seo_competitor_profiles
          SET approval_status = $2,
              approved_by = $3,
              approved_at = NOW(),
              updated_by = $3,
              updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING ${SELECT}`,
      [id, decision, actor],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }
}

function mapRow(row: Record<string, unknown>): CompetitorProfileRow {
  return {
    id: String(row.id),
    customer_id: String(row.customer_id),
    site_id: row.site_id ? String(row.site_id) : null,
    domain: String(row.domain),
    name: String(row.name ?? ''),
    competitor_group: String(row.competitor_group),
    selection_reason: String(row.selection_reason ?? ''),
    notes: String(row.notes ?? ''),
    source: String(row.source),
    entered_by: String(row.entered_by),
    entered_at: String(row.entered_at),
    updated_by: String(row.updated_by),
    updated_at: String(row.updated_at),
    approval_status: String(row.approval_status),
    approved_by: row.approved_by ? String(row.approved_by) : null,
    approved_at: row.approved_at ? String(row.approved_at) : null,
    active: row.active === true,
  };
}
