import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, type PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { taskAcceptDueAt } from '../leads-contract/impl-task.util';
import {
  evaluateImplGate,
  type MarketingPlanImplGate,
  MP_SECTION_KEYS,
  parseSectionsJson,
  sectionsDoneCount,
  type MpSectionKey,
  type MpSectionState,
  type MpSectionsMap,
  type MpWorkflowStatus,
} from './marketing-plan-sections.util';
import {
  emptyImplTaskSeedResult,
  type ImplTaskSeedResult,
  type WorkPlanSeedItem,
  workPlanTaskSourceKey,
} from './marketing-plan-impl-tasks.util';

export const MP_WORKSPACE_DDL = `
ALTER TABLE crm_marketing_plans
  ADD COLUMN IF NOT EXISTS mp_workflow_status TEXT NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS mp_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mp_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_sla_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_approved_by TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mp_returned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_return_notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mp_gate_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS mp_sections_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS crm_marketing_plan_reviews (
  id BIGSERIAL PRIMARY KEY,
  plan_id BIGINT NOT NULL REFERENCES crm_marketing_plans(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  sla_due_at TIMESTAMPTZ,
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_crm_mp_reviews_plan
  ON crm_marketing_plan_reviews (plan_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_mp_official_lead
  ON crm_marketing_plans (lead_id, plan_kind)
  WHERE lead_id IS NOT NULL;

ALTER TABLE crm_marketing_plans
  ADD COLUMN IF NOT EXISTS mp_sla_reminded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_impl_seed_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS crm_marketing_plan_files (
  id BIGSERIAL PRIMARY KEY,
  plan_id BIGINT NOT NULL REFERENCES crm_marketing_plans(id) ON DELETE CASCADE,
  section_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  uploaded_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_crm_mp_files_plan_section
  ON crm_marketing_plan_files (plan_id, section_key, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_mp_sla_due
  ON crm_marketing_plans (mp_sla_due_at)
  WHERE mp_workflow_status = 'pending_ceo' AND mp_sla_reminded_at IS NULL;
`;

export type MpReviewRow = {
  id: number;
  plan_id: number;
  version: number;
  action: string;
  actor: string;
  notes: string;
  sla_due_at: string | null;
  created_at: string;
};

export type MpSectionFileRow = {
  id: number;
  plan_id: number;
  section_key: string;
  file_name: string;
  mime_type: string;
  byte_size: number;
  storage_path: string;
  uploaded_by: string;
  created_at: string;
};

function mapSectionFile(row: Record<string, unknown>): MpSectionFileRow {
  return {
    id: Number(row.id),
    plan_id: Number(row.plan_id),
    section_key: String(row.section_key ?? ''),
    file_name: String(row.file_name ?? ''),
    mime_type: String(row.mime_type ?? ''),
    byte_size: Number(row.byte_size) || 0,
    storage_path: String(row.storage_path ?? ''),
    uploaded_by: String(row.uploaded_by ?? ''),
    created_at: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
  };
}

export type MpLeadContext = {
  lead_id: number | null;
  lead_name: string;
  am_staff_id: number | null;
  am_name: string;
  contract_title: string;
  contract_id: number | null;
  service_slug: string;
  owner_staff_id: number | null;
  owner_name: string;
};

@Injectable()
export class MarketingPlanWorkspacePg implements OnModuleDestroy {
  private pool: Pool | null = null;
  private schemaReady: Promise<void> | null = null;

  constructor(private readonly config: AppConfigService) {}

  get db(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl });
    }
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
    this.schemaReady = null;
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.db.query(MP_WORKSPACE_DDL).then(() => undefined);
    }
    await this.schemaReady;
  }

  async withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    await this.ensureSchema();
    const client = await this.db.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async listExtended(opts: {
    fiscalYear?: number;
    status?: string;
    q?: string;
    kind?: string;
  }): Promise<Array<Record<string, unknown>>> {
    await this.ensureSchema();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.fiscalYear != null) {
      params.push(opts.fiscalYear);
      clauses.push(`p.fiscal_year = $${params.length}`);
    }
    if (opts.status && opts.status !== 'all') {
      params.push(opts.status);
      clauses.push(`p.status = $${params.length}`);
    }
    const kind = String(opts.kind ?? 'all').trim().toLowerCase();
    if (kind === 'official' || kind === 'preliminary' || kind === 'standalone') {
      params.push(kind);
      clauses.push(`p.plan_kind = $${params.length}`);
    }
    if (opts.q) {
      params.push(`%${opts.q}%`);
      clauses.push(
        `(p.name ILIKE $${params.length} OR p.code ILIKE $${params.length} OR p.period_label ILIKE $${params.length} OR COALESCE(l.full_name, '') ILIKE $${params.length})`,
      );
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await this.db.query(
      `SELECT p.*,
              COALESCE(st.name, '') AS owner_name,
              COALESCE(l.full_name, '') AS lead_name,
              p.lead_id,
              p.plan_kind,
              p.mp_workflow_status,
              p.mp_gate_required,
              p.mp_sections_json,
              p.mp_sla_due_at,
              p.mp_submitted_at,
              p.mp_approved_at,
              COALESCE(am.name, '') AS am_name,
              sl.assigned_am AS am_staff_id,
              (SELECT COUNT(*)::int FROM crm_marketing_plan_campaigns mpc WHERE mpc.plan_id = p.id)
                AS linked_campaign_count,
              (SELECT COUNT(*)::int FROM crm_marketing_plan_milestones mm WHERE mm.plan_id = p.id)
                AS milestone_total,
              (SELECT COUNT(*)::int FROM crm_marketing_plan_milestones mm
                WHERE mm.plan_id = p.id AND mm.status = 'done') AS milestone_done
         FROM crm_marketing_plans p
         LEFT JOIN crm_staff st ON st.id = p.owner_staff_id
         LEFT JOIN crm_leads l ON l.sqlite_lead_id = p.lead_id
         LEFT JOIN crm_service_lifecycle sl ON sl.id = p.lifecycle_id
         LEFT JOIN crm_staff am ON am.id = sl.assigned_am
         ${whereSql}
         ORDER BY p.updated_at DESC, p.id DESC
         LIMIT 300`,
      params,
    );
    return result.rows as Array<Record<string, unknown>>;
  }

  async getPlanRecord(id: number): Promise<Record<string, unknown> | null> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT p.*,
              COALESCE(st.name, '') AS owner_name,
              COALESCE(l.full_name, '') AS lead_name,
              COALESCE(am.name, '') AS am_name,
              sl.assigned_am AS am_staff_id,
              COALESCE(ct.title, '') AS contract_title,
              ct.id AS contract_id,
              COALESCE(sl.service_slug, ct.service_slug, '') AS service_slug
         FROM crm_marketing_plans p
         LEFT JOIN crm_staff st ON st.id = p.owner_staff_id
         LEFT JOIN crm_leads l ON l.sqlite_lead_id = p.lead_id
         LEFT JOIN crm_service_lifecycle sl ON sl.id = p.lifecycle_id
         LEFT JOIN crm_staff am ON am.id = sl.assigned_am
         LEFT JOIN LATERAL (
           SELECT c.id, c.title, c.service_slug
             FROM crm_contracts c
            WHERE c.lead_id = p.lead_id
            ORDER BY CASE WHEN c.status = 'active' THEN 0 ELSE 1 END, c.id DESC
            LIMIT 1
         ) ct ON TRUE
        WHERE p.id = $1`,
      [id],
    );
    return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
  }

  async saveSections(
    id: number,
    sections: MpSectionsMap,
    workflow: MpWorkflowStatus,
  ): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      `UPDATE crm_marketing_plans
          SET mp_sections_json = $2::jsonb,
              mp_workflow_status = $3,
              updated_at = NOW()
        WHERE id = $1`,
      [id, JSON.stringify(sections), workflow],
    );
  }

  async saveWorkflow(
    id: number,
    fields: {
      workflow: MpWorkflowStatus;
      version?: number;
      submitted_at?: string | null;
      sla_due_at?: string | null;
      approved_at?: string | null;
      approved_by?: string;
      returned_at?: string | null;
      return_notes?: string;
      sla_reminded_at?: string | null;
      impl_seed_json?: unknown;
      sections?: MpSectionsMap;
    },
  ): Promise<void> {
    await this.ensureSchema();
    const sets = ['mp_workflow_status = $2', 'updated_at = NOW()'];
    const params: unknown[] = [id, fields.workflow];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      sets.push(sql.replace('?', `$${params.length}`));
    };
    if (fields.version != null) add('mp_version = ?', fields.version);
    if (fields.submitted_at !== undefined) add('mp_submitted_at = ?::timestamptz', fields.submitted_at);
    if (fields.sla_due_at !== undefined) add('mp_sla_due_at = ?::timestamptz', fields.sla_due_at);
    if (fields.approved_at !== undefined) add('mp_approved_at = ?::timestamptz', fields.approved_at);
    if (fields.approved_by !== undefined) add('mp_approved_by = ?', fields.approved_by);
    if (fields.returned_at !== undefined) add('mp_returned_at = ?::timestamptz', fields.returned_at);
    if (fields.return_notes !== undefined) add('mp_return_notes = ?', fields.return_notes);
    if (fields.sla_reminded_at !== undefined) add('mp_sla_reminded_at = ?::timestamptz', fields.sla_reminded_at);
    if (fields.impl_seed_json !== undefined) add('mp_impl_seed_json = ?::jsonb', JSON.stringify(fields.impl_seed_json ?? {}));
    if (fields.sections) add('mp_sections_json = ?::jsonb', JSON.stringify(fields.sections));
    await this.db.query(`UPDATE crm_marketing_plans SET ${sets.join(', ')} WHERE id = $1`, params);
  }

  async insertReview(input: {
    plan_id: number;
    version: number;
    action: string;
    actor: string;
    notes?: string;
    sla_due_at?: string | null;
    snapshot: unknown;
  }): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      `INSERT INTO crm_marketing_plan_reviews
         (plan_id, version, action, actor, notes, sla_due_at, snapshot_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb, NOW())`,
      [
        input.plan_id,
        input.version,
        input.action,
        input.actor.slice(0, 120),
        String(input.notes ?? '').slice(0, 8000),
        input.sla_due_at ?? null,
        JSON.stringify(input.snapshot ?? {}),
      ],
    );
  }

  async listReviews(planId: number): Promise<MpReviewRow[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT id, plan_id, version, action, actor, notes, sla_due_at, created_at
         FROM crm_marketing_plan_reviews
        WHERE plan_id = $1
        ORDER BY id DESC
        LIMIT 50`,
      [planId],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      plan_id: Number(row.plan_id),
      version: Number(row.version),
      action: String(row.action ?? ''),
      actor: String(row.actor ?? ''),
      notes: String(row.notes ?? ''),
      sla_due_at: row.sla_due_at ? new Date(row.sla_due_at as string).toISOString() : null,
      created_at: new Date(row.created_at as string).toISOString(),
    }));
  }

  async officialGateForLead(leadId: number): Promise<MarketingPlanImplGate> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT id, mp_gate_required, mp_workflow_status, mp_sections_json
         FROM crm_marketing_plans
        WHERE lead_id = $1 AND plan_kind = 'official'
        ORDER BY id DESC
        LIMIT 1`,
      [leadId],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return evaluateImplGate({});
    }
    const sections = parseSectionsJson(row.mp_sections_json);
    return evaluateImplGate({
      plan_id: Number(row.id),
      mp_gate_required: row.mp_gate_required,
      mp_workflow_status: String(row.mp_workflow_status ?? 'draft'),
      sections_done: sectionsDoneCount(sections),
    });
  }

  async officialPlanIdForLead(leadId: number): Promise<number | null> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT id FROM crm_marketing_plans
        WHERE lead_id = $1 AND plan_kind = 'official'
        ORDER BY id DESC LIMIT 1`,
      [leadId],
    );
    const id = Number(result.rows[0]?.id ?? 0);
    return id > 0 ? id : null;
  }

  async listLibraryItems(): Promise<
    Array<{ code: string; task: string; est_hours: number; role_id: string | null; group_code: string; group_name: string }>
  > {
    const result = await this.db.query(
      `SELECT i.code,
              i.task,
              i.est_hours::float8 AS est_hours,
              COALESCE(NULLIF(i.quote_role_id, ''), i.main_role_code) AS role_id,
              upper(trim(g.code)) AS group_code,
              COALESCE(g.name, '') AS group_name
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id
         LEFT JOIN crm_service_groups g ON g.id = s.group_id
        WHERE i.is_active
        ORDER BY g.code NULLS LAST, i.code
        LIMIT 800`,
    );
    return result.rows.map((row) => ({
      code: String(row.code ?? ''),
      task: String(row.task ?? ''),
      est_hours: Number(row.est_hours) || 0,
      role_id: row.role_id ? String(row.role_id) : null,
      group_code: String(row.group_code ?? ''),
      group_name: String(row.group_name ?? ''),
    }));
  }

  async listActiveStaff(): Promise<Array<{ id: number; name: string }>> {
    const result = await this.db.query(
      `SELECT id, name FROM crm_staff WHERE active IS TRUE ORDER BY lower(name) ASC LIMIT 400`,
    );
    return result.rows.map((row) => ({ id: Number(row.id), name: String(row.name ?? '') }));
  }

  async notifyByPositionCodes(
    codes: string[],
    input: { kind: string; title: string; body: string; link_href: string; meta?: Record<string, unknown> },
  ): Promise<number> {
    if (!codes.length) return 0;
    const result = await this.db.query(
      `INSERT INTO staff_notifications (user_id, kind, title, body, link_href, meta_json)
       SELECT u.id::uuid, $1, $2, $3, $4, $5::jsonb
         FROM crm_staff s
         JOIN crm_positions p ON p.id = s.position_id
         JOIN staff_users u ON lower(trim(u.email)) = lower(trim(s.email))
        WHERE s.active IS TRUE
          AND lower(replace(p.code, ' ', '')) = ANY($6::text[])
       RETURNING id`,
      [
        input.kind,
        input.title,
        input.body,
        input.link_href,
        JSON.stringify(input.meta ?? {}),
        codes.map((c) => c.toLowerCase().replace(/\s+/g, '')),
      ],
    );
    return result.rowCount ?? 0;
  }

  async notifyStaffIds(
    staffIds: number[],
    input: { kind: string; title: string; body: string; link_href: string; meta?: Record<string, unknown> },
  ): Promise<number> {
    const ids = [...new Set(staffIds.filter((id) => Number.isFinite(id) && id > 0))];
    if (!ids.length) return 0;
    const result = await this.db.query(
      `INSERT INTO staff_notifications (user_id, kind, title, body, link_href, meta_json)
       SELECT u.id::uuid, $1, $2, $3, $4, $5::jsonb
         FROM crm_staff s
         JOIN staff_users u ON lower(trim(u.email)) = lower(trim(s.email))
        WHERE s.active IS TRUE
          AND s.id = ANY($6::bigint[])
       RETURNING id`,
      [input.kind, input.title, input.body, input.link_href, JSON.stringify(input.meta ?? {}), ids],
    );
    return result.rowCount ?? 0;
  }

  async listSectionFiles(planId: number, sectionKey?: string): Promise<MpSectionFileRow[]> {
    await this.ensureSchema();
    const params: unknown[] = [planId];
    let sql = `SELECT * FROM crm_marketing_plan_files WHERE plan_id = $1`;
    if (sectionKey) {
      params.push(sectionKey);
      sql += ` AND section_key = $2`;
    }
    sql += ` ORDER BY id ASC`;
    const result = await this.db.query(sql, params);
    return result.rows.map((row) => mapSectionFile(row as Record<string, unknown>));
  }

  async getSectionFile(planId: number, fileId: number): Promise<MpSectionFileRow | null> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT * FROM crm_marketing_plan_files WHERE id = $1 AND plan_id = $2`,
      [fileId, planId],
    );
    if (!result.rows[0]) return null;
    return mapSectionFile(result.rows[0] as Record<string, unknown>);
  }

  async countSectionFiles(planId: number, sectionKey: string): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT COUNT(*)::int AS n FROM crm_marketing_plan_files WHERE plan_id = $1 AND section_key = $2`,
      [planId, sectionKey],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  async insertSectionFile(input: {
    plan_id: number;
    section_key: string;
    file_name: string;
    mime_type: string;
    byte_size: number;
    storage_path: string;
    uploaded_by: string;
  }): Promise<MpSectionFileRow> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO crm_marketing_plan_files
         (plan_id, section_key, file_name, mime_type, byte_size, storage_path, uploaded_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       RETURNING *`,
      [
        input.plan_id,
        input.section_key,
        input.file_name,
        input.mime_type,
        input.byte_size,
        input.storage_path,
        input.uploaded_by.slice(0, 120),
      ],
    );
    return mapSectionFile(result.rows[0] as Record<string, unknown>);
  }

  async deleteSectionFile(planId: number, fileId: number): Promise<MpSectionFileRow | null> {
    await this.ensureSchema();
    const result = await this.db.query(
      `DELETE FROM crm_marketing_plan_files WHERE id = $1 AND plan_id = $2 RETURNING *`,
      [fileId, planId],
    );
    if (!result.rows[0]) return null;
    return mapSectionFile(result.rows[0] as Record<string, unknown>);
  }

  async listSlaOverdue(now: Date): Promise<
    Array<{
      id: number;
      name: string;
      lead_id: number | null;
      lead_name: string;
      owner_staff_id: number | null;
      sla_due_at: string;
    }>
  > {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT p.id,
              p.name,
              p.lead_id,
              COALESCE(l.full_name, '') AS lead_name,
              p.owner_staff_id,
              p.mp_sla_due_at AS sla_due_at
         FROM crm_marketing_plans p
         LEFT JOIN crm_leads l ON l.sqlite_lead_id = p.lead_id
        WHERE p.mp_workflow_status = 'pending_ceo'
          AND p.mp_sla_due_at IS NOT NULL
          AND p.mp_sla_due_at <= $1::timestamptz
          AND p.mp_sla_reminded_at IS NULL
        ORDER BY p.mp_sla_due_at ASC, p.id ASC
        LIMIT 100`,
      [now.toISOString()],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      name: String(row.name ?? ''),
      lead_id: row.lead_id != null ? Number(row.lead_id) : null,
      lead_name: String(row.lead_name ?? ''),
      owner_staff_id: row.owner_staff_id != null ? Number(row.owner_staff_id) : null,
      sla_due_at: row.sla_due_at ? new Date(String(row.sla_due_at)).toISOString() : now.toISOString(),
    }));
  }

  async markSlaReminded(id: number, at: Date): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE crm_marketing_plans
          SET mp_sla_reminded_at = $2::timestamptz,
              updated_at = NOW()
        WHERE id = $1
          AND mp_workflow_status = 'pending_ceo'
          AND mp_sla_reminded_at IS NULL
        RETURNING id`,
      [id, at.toISOString()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async seedImplTasksFromWorkPlan(input: {
    planId: number;
    leadId: number;
    items: WorkPlanSeedItem[];
    actor: string;
  }): Promise<ImplTaskSeedResult> {
    await this.ensureSchema();
    if (!input.leadId) return emptyImplTaskSeedResult('no_lead');
    if (!input.items.length) return emptyImplTaskSeedResult('no_items');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const proj = await client.query(
        `SELECT id, status, marketing_leader_id FROM crm_impl_projects WHERE lead_id = $1`,
        [input.leadId],
      );
      if (!proj.rows[0]) {
        await client.query('ROLLBACK');
        return emptyImplTaskSeedResult('no_project');
      }
      const projectId = Number(proj.rows[0].id);
      const leaderId = proj.rows[0].marketing_leader_id != null ? Number(proj.rows[0].marketing_leader_id) : null;

      const actorStaff = await client.query(
        `SELECT id FROM crm_staff WHERE lower(trim(email)) = lower(trim($1)) LIMIT 1`,
        [input.actor],
      );
      const activatedBy =
        actorStaff.rows[0] != null ? Number(actorStaff.rows[0].id) : leaderId;

      let planIdRow = await client.query(`SELECT id, effective_version_id FROM crm_impl_plans WHERE project_id = $1`, [
        projectId,
      ]);
      let implPlanId = planIdRow.rows[0] != null ? Number(planIdRow.rows[0].id) : null;
      let versionId = planIdRow.rows[0]?.effective_version_id != null ? Number(planIdRow.rows[0].effective_version_id) : null;
      if (!implPlanId) {
        const insPlan = await client.query(
          `INSERT INTO crm_impl_plans (project_id, created_at, updated_at)
           VALUES ($1, NOW(), NOW())
           RETURNING id`,
          [projectId],
        );
        implPlanId = Number(insPlan.rows[0].id);
      }
      if (!versionId) {
        const existingVer = await client.query(
          `SELECT id FROM crm_impl_plan_versions WHERE plan_id = $1 ORDER BY id DESC LIMIT 1`,
          [implPlanId],
        );
        if (existingVer.rows[0]) {
          versionId = Number(existingVer.rows[0].id);
        } else {
          const insVer = await client.query(
            `INSERT INTO crm_impl_plan_versions
               (plan_id, version_label, status, created_by, created_at, updated_at)
             VALUES ($1, 'MP', 'draft', $2, NOW(), NOW())
             RETURNING id`,
            [implPlanId, activatedBy],
          );
          versionId = Number(insVer.rows[0].id);
        }
      }

      const existing = await client.query(
        `SELECT id, source_key FROM crm_impl_tasks
          WHERE project_id = $1 AND source_key LIKE $2`,
        [projectId, `MP|${input.planId}|%`],
      );
      const have = new Set(existing.rows.map((row) => String(row.source_key ?? '')));
      const now = new Date();
      const acceptDue = taskAcceptDueAt(now);
      const result: ImplTaskSeedResult = emptyImplTaskSeedResult(null);

      for (const item of input.items) {
        const sourceKey = workPlanTaskSourceKey(input.planId, item.uid);
        if (have.has(sourceKey)) {
          result.skipped += 1;
          result.source_keys.push(sourceKey);
          continue;
        }
        const notes = item.notes
          ? `${item.notes}\n\nSinh từ Marketing Plan #${input.planId}`
          : `Sinh từ Marketing Plan #${input.planId}`;
        const ins = await client.query(
          `INSERT INTO crm_impl_tasks (
             project_id, plan_version_id, plan_row_id, source_key, group_code, item_code,
             title, qty, role_id, assignee_staff_id, deadline, planned_hours,
             acceptance_criteria, notes, status, activated_at, activated_by, accept_due_at,
             scheduled_start_at, scheduled_due_at, due_overridden,
             created_at, updated_at
           ) VALUES (
             $1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10::date, $11,
             $16, $12, 'CHO_NHAN', $13, $14, $15, NULL, NULL, FALSE, $13, $13
           ) RETURNING id`,
          [
            projectId,
            versionId,
            sourceKey,
            item.group_code,
            item.item_code,
            item.title,
            item.qty,
            item.role_id,
            item.assignee_staff_id,
            item.deadline,
            item.planned_hours,
            notes.slice(0, 4000),
            now.toISOString(),
            activatedBy,
            acceptDue.toISOString(),
            (item.acceptance ?? '').slice(0, 4000),
          ],
        );
        const taskId = Number(ins.rows[0].id);
        result.created += 1;
        result.task_ids.push(taskId);
        result.source_keys.push(sourceKey);
        have.add(sourceKey);
        if (!item.assignee_staff_id) result.missing_assignee += 1;
      }

      await client.query(
        `UPDATE crm_marketing_plans
            SET mp_impl_seed_json = $2::jsonb, updated_at = NOW()
          WHERE id = $1`,
        [input.planId, JSON.stringify({ ...result, project_id: projectId, version_id: versionId, at: now.toISOString() })],
      );
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async applyOfficialGateOnInsert(client: PoolClient, planId: number, sections: MpSectionsMap): Promise<void> {
    await client.query(MP_WORKSPACE_DDL);
    await client.query(
      `UPDATE crm_marketing_plans
          SET mp_gate_required = TRUE,
              mp_workflow_status = 'draft',
              mp_sections_json = $2::jsonb,
              updated_at = NOW()
        WHERE id = $1`,
      [planId, JSON.stringify(sections)],
    );
  }
}

export function patchSection(
  current: MpSectionsMap,
  key: MpSectionKey,
  body: Partial<MpSectionState> & { content?: Record<string, unknown> },
): MpSectionsMap {
  const next = { ...current, [key]: { ...current[key] } };
  const target = next[key];
  if (body.owner_staff_id !== undefined) {
    const id = body.owner_staff_id == null ? null : Number(body.owner_staff_id);
    target.owner_staff_id = id != null && Number.isFinite(id) && id > 0 ? id : null;
  }
  if (body.owner_name !== undefined) target.owner_name = String(body.owner_name ?? '').slice(0, 200);
  if (body.status !== undefined) target.status = current[key].status && body.status ? (body.status as MpSectionState['status']) : target.status;
  if (body.status) target.status = body.status as MpSectionState['status'];
  if (body.deadline !== undefined) target.deadline = String(body.deadline ?? '').slice(0, 32);
  if (body.notes !== undefined) target.notes = String(body.notes ?? '').slice(0, 8000);
  if (body.attachments !== undefined && Array.isArray(body.attachments)) {
    target.attachments = body.attachments as MpSectionState['attachments'];
  }
  if (body.content && typeof body.content === 'object') {
    target.content = { ...target.content, ...body.content };
  }
  return next;
}
