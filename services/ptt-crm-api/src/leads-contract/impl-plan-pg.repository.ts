import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { sqlCrmStaffActive } from '../crm-staff/crm-staff-boolean-sql.util';
import { readImplConfig } from '../crm-staff/crm-impl-config.pg.util';
import { mapImplProjectRow, type ImplProjectRow } from './impl-project-pg.util';
import type { ImplPlanRowDraft } from './impl-plan-prefill.util';
import {
  formatImplPlanDate,
  formatImplPlanTimestamp,
  parseImplPlanDeadlineAtInput,
  parseImplPlanDeadlineInput,
} from './impl-plan-date.util';
import type { ImplPlanRowInput } from './impl-plan-version.util';
import { parseIdList, planRowsHaveDependencyCycle } from './impl-task-deps.util';
import {
  IMPL_PLAN_EDITABLE_STATUSES,
  nextPlanVersionLabel,
  resolveImplPlanRowSource,
} from './impl-plan-version.util';
import { mayUpdateImplProjectPlanStatus } from './impl-project-plan-status.util';

const IMPL_PLAN_ROW_SELECT = `
  SELECT id, version_id, sort_order, group_code, group_name, item_code, title, qty::float8 AS qty,
         role_id, assignee_staff_id,
         to_char(deadline, 'YYYY-MM-DD') AS deadline,
         deadline_at,
         COALESCE(due_locked, FALSE) AS due_locked,
         acceptance_criteria, notes, planned_hours::float8 AS planned_hours, source,
         predecessor_row_ids,
         created_at, updated_at
    FROM crm_impl_plan_rows`;

let draftOnlyUniqueIndexEnsured = false;

async function mayMutateImplProjectPlanStatus(
  client: PoolClient,
  projectId: number,
  isChangeRequest: boolean,
): Promise<boolean> {
  const r = await client.query(`SELECT status, tasks_activated_at FROM crm_impl_projects WHERE id = $1`, [projectId]);
  const row = r.rows[0] as { status?: string; tasks_activated_at?: unknown } | undefined;
  if (!row) return false;
  return mayUpdateImplProjectPlanStatus(String(row.status ?? ''), isChangeRequest, row.tasks_activated_at);
}

export type ImplPlanVersionRow = {
  id: number;
  plan_id: number;
  version_label: string;
  status: string;
  is_change_request: boolean;
  change_reason: string | null;
  created_by: number | null;
  submitted_at: string | null;
  submitted_by: number | null;
  reviewed_at: string | null;
  reviewed_by: number | null;
  review_comment: string | null;
  xlsx_path: string | null;
  xlsx_generated_at: string | null;
  planned_start_at: string | null;
  planned_end_at: string | null;
  created_at: string;
  updated_at: string;
};

export type ImplPlanRowRow = {
  id: number;
  version_id: number;
  sort_order: number;
  group_code: string | null;
  group_name: string | null;
  item_code: string | null;
  title: string;
  qty: number;
  role_id: string | null;
  assignee_staff_id: number | null;
  deadline: string | null;
  deadline_at: string | null;
  due_locked: boolean;
  acceptance_criteria: string | null;
  notes: string | null;
  planned_hours: number | null;
  source: string;
  predecessor_row_ids: number[];
};

function mapVersion(row: Record<string, unknown>): ImplPlanVersionRow {
  return {
    id: Number(row.id),
    plan_id: Number(row.plan_id),
    version_label: String(row.version_label ?? '1.0'),
    status: String(row.status ?? 'draft'),
    is_change_request: Boolean(row.is_change_request),
    change_reason: row.change_reason != null ? String(row.change_reason) : null,
    created_by: row.created_by != null ? Number(row.created_by) : null,
    submitted_at: formatImplPlanTimestamp(row.submitted_at),
    submitted_by: row.submitted_by != null ? Number(row.submitted_by) : null,
    reviewed_at: formatImplPlanTimestamp(row.reviewed_at),
    reviewed_by: row.reviewed_by != null ? Number(row.reviewed_by) : null,
    review_comment: row.review_comment != null ? String(row.review_comment) : null,
    xlsx_path: row.xlsx_path != null ? String(row.xlsx_path) : null,
    xlsx_generated_at: formatImplPlanTimestamp(row.xlsx_generated_at),
    planned_start_at: formatImplPlanTimestamp(row.planned_start_at),
    planned_end_at: formatImplPlanTimestamp(row.planned_end_at),
    created_at: formatImplPlanTimestamp(row.created_at) ?? '',
    updated_at: formatImplPlanTimestamp(row.updated_at) ?? '',
  };
}

function mapPlanRow(row: Record<string, unknown>): ImplPlanRowRow {
  return {
    id: Number(row.id),
    version_id: Number(row.version_id),
    sort_order: Number(row.sort_order ?? 0),
    group_code: row.group_code != null ? String(row.group_code) : null,
    group_name: row.group_name != null ? String(row.group_name) : null,
    item_code: row.item_code != null ? String(row.item_code) : null,
    title: String(row.title ?? ''),
    qty: Number(row.qty ?? 1),
    role_id: row.role_id != null ? String(row.role_id) : null,
    assignee_staff_id: row.assignee_staff_id != null ? Number(row.assignee_staff_id) : null,
    deadline: formatImplPlanDate(row.deadline),
    deadline_at: formatImplPlanTimestamp(row.deadline_at),
    due_locked: Boolean(row.due_locked),
    acceptance_criteria: row.acceptance_criteria != null ? String(row.acceptance_criteria) : null,
    notes: row.notes != null ? String(row.notes) : null,
    planned_hours: row.planned_hours != null ? Number(row.planned_hours) : null,
    source: String(row.source ?? 'custom'),
    predecessor_row_ids: parseIdList(row.predecessor_row_ids),
  };
}

export type LibraryPickerGroup = {
  group_code: string;
  group_name: string;
  items: Array<{ code: string; task: string; role_id: string | null; est_hours: number }>;
};

@Injectable()
export class ImplPlanPgRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl });
    }
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Idempotent: unique editable version is draft-only (returned is read-only history). */
  async ensureDraftOnlyEditableIndex(client: PoolClient): Promise<void> {
    if (draftOnlyUniqueIndexEnsured) return;
    await client.query(`DROP INDEX IF EXISTS crm_impl_plan_versions_one_editable_per_plan`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS crm_impl_plan_versions_one_editable_per_plan
        ON crm_impl_plan_versions (plan_id)
        WHERE status = 'draft'`);
    draftOnlyUniqueIndexEnsured = true;
  }

  async projectByLeadId(leadId: number): Promise<ImplProjectRow | null> {
    const result = await this.db.query(`SELECT * FROM crm_impl_projects WHERE lead_id = $1`, [leadId]);
    if (!result.rows[0]) return null;
    return mapImplProjectRow(result.rows[0] as Record<string, unknown>);
  }

  async libraryMetaMap(client: PoolClient): Promise<Map<string, import('./impl-plan-prefill.util').LibraryItemMeta>> {
    const result = await client.query(
      `SELECT i.code,
              i.task,
              i.est_hours::float8 AS est_hours,
              COALESCE(NULLIF(i.quote_role_id, ''), i.main_role_code) AS quote_role_id,
              upper(trim(g.code)) AS group_code,
              g.name AS group_name
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id
         LEFT JOIN crm_service_groups g ON g.id = s.group_id
        WHERE i.is_active`,
    );
    const map = new Map<string, import('./impl-plan-prefill.util').LibraryItemMeta>();
    for (const row of result.rows) {
      const code = String(row.code ?? '').trim();
      if (!code) continue;
      map.set(code, {
        code,
        task: String(row.task ?? ''),
        est_hours: Number(row.est_hours) || 0,
        quote_role_id: row.quote_role_id ? String(row.quote_role_id) : null,
        group_code: String(row.group_code ?? code.split('-')[0] ?? ''),
        group_name: String(row.group_name ?? ''),
      });
    }
    return map;
  }

  async ensureProjectCode(client: PoolClient, projectId: number, leadId: number): Promise<string> {
    const cur = await client.query(`SELECT project_code FROM crm_impl_projects WHERE id = $1`, [projectId]);
    const existing = cur.rows[0]?.project_code;
    if (existing) return String(existing);
    const code = `PTT-L${leadId}`;
    await client.query(`UPDATE crm_impl_projects SET project_code = $2, updated_at = NOW() WHERE id = $1`, [
      projectId,
      code,
    ]);
    return code;
  }

  async getPlanId(client: PoolClient, projectId: number): Promise<number | null> {
    const r = await client.query(`SELECT id FROM crm_impl_plans WHERE project_id = $1`, [projectId]);
    return r.rows[0]?.id != null ? Number(r.rows[0].id) : null;
  }

  async findEditableVersion(client: PoolClient, planId: number): Promise<ImplPlanVersionRow | null> {
    const r = await client.query(
      `SELECT * FROM crm_impl_plan_versions
        WHERE plan_id = $1 AND status = 'draft'
        ORDER BY id DESC LIMIT 1`,
      [planId],
    );
    return r.rows[0] ? mapVersion(r.rows[0] as Record<string, unknown>) : null;
  }

  async copyRowsFromVersionSql(client: PoolClient, fromVersionId: number, toVersionId: number): Promise<void> {
    const src = await client.query(
      `SELECT id, sort_order, group_code, group_name, item_code, title, qty, role_id,
              assignee_staff_id, deadline, deadline_at, COALESCE(due_locked, FALSE) AS due_locked,
              acceptance_criteria, notes, planned_hours, source, predecessor_row_ids
         FROM crm_impl_plan_rows
        WHERE version_id = $1
        ORDER BY sort_order, id`,
      [fromVersionId],
    );
    await client.query(`DELETE FROM crm_impl_plan_rows WHERE version_id = $1`, [toVersionId]);
    const idMap = new Map<number, number>();
    for (const row of src.rows) {
      const ins = await client.query(
        `INSERT INTO crm_impl_plan_rows
           (version_id, sort_order, group_code, group_name, item_code, title, qty, role_id,
            assignee_staff_id, deadline, deadline_at, due_locked, acceptance_criteria, notes,
            planned_hours, source, predecessor_row_ids, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'{}'::bigint[],NOW(),NOW())
         RETURNING id`,
        [
          toVersionId,
          row.sort_order,
          row.group_code,
          row.group_name,
          row.item_code,
          row.title,
          row.qty,
          row.role_id,
          row.assignee_staff_id,
          row.deadline,
          row.deadline_at,
          row.due_locked,
          row.acceptance_criteria,
          row.notes,
          row.planned_hours,
          row.source,
        ],
      );
      idMap.set(Number(row.id), Number(ins.rows[0].id));
    }
    for (const row of src.rows) {
      const next = parseIdList(row.predecessor_row_ids)
        .map((id) => idMap.get(id))
        .filter((id): id is number => id != null);
      if (!next.length) continue;
      await client.query(`UPDATE crm_impl_plan_rows SET predecessor_row_ids = $2::bigint[] WHERE id = $1`, [
        idMap.get(Number(row.id)),
        next,
      ]);
    }
    await client.query(`UPDATE crm_impl_plan_versions SET updated_at = NOW() WHERE id = $1`, [toVersionId]);
  }

  private async refillEmptyDraftIfNeeded(
    client: PoolClient,
    draft: ImplPlanVersionRow,
    sourceVersionId: number,
  ): Promise<ImplPlanRowRow[]> {
    const cnt = await client.query(`SELECT COUNT(*)::int AS c FROM crm_impl_plan_rows WHERE version_id = $1`, [
      draft.id,
    ]);
    if (Number(cnt.rows[0]?.c ?? 0) === 0) {
      await this.copyRowsFromVersionSql(client, sourceVersionId, draft.id);
    }
    return this.loadRows(client, draft.id);
  }

  async effectiveVersion(client: PoolClient, planId: number, effectiveId: number | null): Promise<ImplPlanVersionRow | null> {
    if (!effectiveId) return null;
    const r = await client.query(`SELECT * FROM crm_impl_plan_versions WHERE id = $1`, [effectiveId]);
    return r.rows[0] ? mapVersion(r.rows[0] as Record<string, unknown>) : null;
  }

  async listVersions(client: PoolClient, planId: number): Promise<ImplPlanVersionRow[]> {
    const r = await client.query(
      `SELECT * FROM crm_impl_plan_versions WHERE plan_id = $1 ORDER BY id`,
      [planId],
    );
    return r.rows.map((row) => mapVersion(row as Record<string, unknown>));
  }

  async loadRows(client: PoolClient, versionId: number): Promise<ImplPlanRowRow[]> {
    const r = await client.query(`${IMPL_PLAN_ROW_SELECT} WHERE version_id = $1 ORDER BY sort_order, id`, [
      versionId,
    ]);
    return r.rows.map((row) => mapPlanRow(row as Record<string, unknown>));
  }

  async insertPlanDraft(
    client: PoolClient,
    projectId: number,
    leadId: number,
    createdBy: number | null,
    prefill: ImplPlanRowDraft[],
  ): Promise<{ plan_id: number; version: ImplPlanVersionRow; rows: ImplPlanRowRow[] }> {
    const existingPlan = await this.getPlanId(client, projectId);
    const editable = existingPlan ? await this.findEditableVersion(client, existingPlan) : null;
    if (editable) {
      const rows = await this.loadRows(client, editable.id);
      return { plan_id: existingPlan!, version: editable, rows };
    }

    await this.ensureProjectCode(client, projectId, leadId);
    let planId = existingPlan;
    if (!planId) {
      const ins = await client.query(
        `INSERT INTO crm_impl_plans (project_id, created_at, updated_at)
         VALUES ($1, NOW(), NOW())
         RETURNING id`,
        [projectId],
      );
      planId = Number(ins.rows[0].id);
    }
    const ver = await client.query(
      `INSERT INTO crm_impl_plan_versions
         (plan_id, version_label, status, created_by, created_at, updated_at)
       VALUES ($1, '1.0', 'draft', $2, NOW(), NOW())
       RETURNING *`,
      [planId, createdBy],
    );
    const version = mapVersion(ver.rows[0] as Record<string, unknown>);
    const rows = await this.replaceRowsInternal(client, version.id, prefill);
    await client.query(
      `UPDATE crm_impl_projects SET status = 'DANG_LAP_KE_HOACH', updated_at = NOW() WHERE id = $1`,
      [projectId],
    );
    return { plan_id: planId!, version, rows };
  }

  async replaceRows(client: PoolClient, versionId: number, status: string, inputs: ImplPlanRowInput[]): Promise<ImplPlanRowRow[]> {
    if (!IMPL_PLAN_EDITABLE_STATUSES.has(status)) {
      throw new Error('Phiên bản không cho phép sửa.');
    }
    if (planRowsHaveDependencyCycle(inputs)) {
      throw new Error('Phụ thuộc vòng.');
    }
    return this.replaceRowsInternal(client, versionId, inputs);
  }

  private async replaceRowsInternal(
    client: PoolClient,
    versionId: number,
    inputs: Array<ImplPlanRowInput | ImplPlanRowDraft>,
  ): Promise<ImplPlanRowRow[]> {
    await client.query(`DELETE FROM crm_impl_plan_rows WHERE version_id = $1`, [versionId]);
    const lib = await this.libraryMetaMap(client);
    const rows: ImplPlanRowRow[] = [];
    let sort = 0;
    for (const input of inputs) {
      const itemCode = input.item_code != null ? String(input.item_code).trim() : '';
      const meta = itemCode ? lib.get(itemCode) : undefined;
      const title = String(input.title ?? meta?.task ?? '').trim() || itemCode || '—';
      const qty = Number(input.qty ?? 1) || 1;
      let planned = input.planned_hours != null ? Number(input.planned_hours) : undefined;
      if ((planned == null || planned <= 0) && meta) {
        planned = Math.round(meta.est_hours * qty * 100) / 100;
      }
      const roleId = input.role_id ?? meta?.quote_role_id ?? null;
      const groupCode = input.group_code ?? meta?.group_code ?? (itemCode ? itemCode.split('-')[0] : null);
      const groupName = input.group_name ?? meta?.group_name ?? null;
      const deadlineAt =
        'deadline_at' in input && input.deadline_at ? parseImplPlanDeadlineAtInput(input.deadline_at) : null;
      const dueLocked = Boolean('due_locked' in input && input.due_locked) && Boolean(deadlineAt);
      const ins = await client.query(
        `INSERT INTO crm_impl_plan_rows
           (version_id, sort_order, group_code, group_name, item_code, title, qty, role_id,
            assignee_staff_id, deadline, deadline_at, due_locked, acceptance_criteria, notes, planned_hours, source, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW(),NOW())
         RETURNING *`,
        [
          versionId,
          input.sort_order ?? sort,
          groupCode,
          groupName,
          itemCode || null,
          title,
          qty,
          roleId,
          input.assignee_staff_id ?? null,
          input.deadline != null ? parseImplPlanDeadlineInput(input.deadline) : null,
          deadlineAt,
          dueLocked,
          input.acceptance_criteria ?? null,
          input.notes ?? null,
          planned ?? null,
          resolveImplPlanRowSource(input, itemCode),
        ],
      );
      rows.push(mapPlanRow(ins.rows[0] as Record<string, unknown>));
      sort += 1;
    }
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index];
      const raw = input && 'predecessor_indexes' in input ? input.predecessor_indexes : undefined;
      const indexes = Array.isArray(raw) ? raw : [];
      const ids: number[] = [];
      for (const value of indexes) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n >= rows.length || n === index) continue;
        const id = rows[n]?.id;
        if (id && !ids.includes(id)) ids.push(id);
      }
      await client.query(`UPDATE crm_impl_plan_rows SET predecessor_row_ids = $2::bigint[] WHERE id = $1`, [
        rows[index].id,
        ids,
      ]);
      rows[index] = { ...rows[index], predecessor_row_ids: ids };
    }
    await client.query(`UPDATE crm_impl_plan_versions SET updated_at = NOW() WHERE id = $1`, [versionId]);
    return rows;
  }

  async validateActiveAssignees(client: PoolClient, staffIds: number[]): Promise<void> {
    const uniq = [...new Set(staffIds.filter((id) => id > 0))];
    if (!uniq.length) return;
    const r = await client.query(
      `SELECT id FROM crm_staff WHERE id = ANY($1::bigint[]) AND ${sqlCrmStaffActive()}`,
      [uniq],
    );
    const ok = new Set(r.rows.map((row) => Number(row.id)));
    for (const id of uniq) {
      if (!ok.has(id)) throw new Error(`Nhân viên #${id} không hoạt động.`);
    }
  }

  async libraryPicker(client: PoolClient): Promise<LibraryPickerGroup[]> {
    const r = await client.query(
      `SELECT upper(trim(g.code)) AS group_code,
              g.name AS group_name,
              g.sort_order,
              i.code,
              i.task,
              COALESCE(NULLIF(i.quote_role_id, ''), i.main_role_code) AS role_id,
              i.est_hours::float8 AS est_hours
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id
         JOIN crm_service_groups g ON g.id = s.group_id
        WHERE i.is_active AND s.is_active AND g.is_active
        ORDER BY g.sort_order, g.code, i.code`,
    );
    const byGroup = new Map<string, LibraryPickerGroup>();
    for (const row of r.rows) {
      const code = String(row.group_code ?? '');
      let group = byGroup.get(code);
      if (!group) {
        group = { group_code: code, group_name: String(row.group_name ?? code), items: [] };
        byGroup.set(code, group);
      }
      group.items.push({
        code: String(row.code),
        task: String(row.task ?? ''),
        role_id: row.role_id ? String(row.role_id) : null,
        est_hours: Number(row.est_hours) || 0,
      });
    }
    return [...byGroup.values()];
  }

  async committedHoursByStaff(
    client: PoolClient,
    excludeVersionId: number | null,
  ): Promise<Map<number, number>> {
    const taskHours = await client.query(
      `SELECT t.assignee_staff_id AS staff_id,
              COALESCE(SUM(GREATEST(COALESCE(t.planned_hours, 0), COALESCE(t.actual_hours, 0))), 0)::float8 AS h
         FROM crm_impl_tasks t
         JOIN crm_impl_projects pr ON pr.id = t.project_id
        WHERE pr.tasks_activated_at IS NOT NULL
          AND t.status <> 'HUY'
          AND t.assignee_staff_id IS NOT NULL
          AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
        GROUP BY t.assignee_staff_id`,
    );
    const planHours = await client.query(
      `SELECT r.assignee_staff_id AS staff_id, COALESCE(SUM(r.planned_hours), 0)::float8 AS h
         FROM crm_impl_plan_rows r
         JOIN crm_impl_plan_versions v ON v.id = r.version_id
         JOIN crm_impl_plans p ON p.id = v.plan_id
         JOIN crm_impl_projects pr ON pr.id = p.project_id
        WHERE v.status = 'approved'
          AND v.id = p.effective_version_id
          AND pr.tasks_activated_at IS NULL
          AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
          AND r.assignee_staff_id IS NOT NULL
          AND ($1::bigint IS NULL OR v.id <> $1)
        GROUP BY r.assignee_staff_id`,
      [excludeVersionId],
    );
    const map = new Map<number, number>();
    for (const row of taskHours.rows) map.set(Number(row.staff_id), Number(row.h) || 0);
    for (const row of planHours.rows) {
      const id = Number(row.staff_id);
      map.set(id, (map.get(id) ?? 0) + (Number(row.h) || 0));
    }
    return map;
  }

  async assigneeCandidates(
    client: PoolClient,
    roleId: string,
    versionId: number | null,
    hoursThisPlanByStaff: Map<number, number>,
  ): Promise<
    Array<{
      staff_id: number;
      name: string;
      free_hours: number;
      overload: boolean;
      active_projects: Array<{ project_code: string | null; lead_name: string }>;
    }>
  > {
    const cfg = await readImplConfig(client);
    const committed = await this.committedHoursByStaff(client, versionId);
    const staffRes = await client.query(
      `SELECT s.id, s.name
         FROM crm_staff s
        WHERE ${sqlCrmStaffActive('s.active')}
          AND s.quote_role_id = $1
        ORDER BY s.name`,
      [roleId],
    );
    const out: Array<{
      staff_id: number;
      name: string;
      free_hours: number;
      overload: boolean;
      active_projects: Array<{ project_code: string | null; lead_name: string }>;
    }> = [];
    for (const row of staffRes.rows) {
      const staffId = Number(row.id);
      const elsewhere = committed.get(staffId) ?? 0;
      const thisPlan = hoursThisPlanByStaff.get(staffId) ?? 0;
      const free = Math.round((cfg.standard_monthly_hours - elsewhere - thisPlan) * 100) / 100;
      const projRes = await client.query(
        `SELECT DISTINCT pr.project_code,
                        COALESCE(NULLIF(trim(l.full_name), ''), 'Lead #' || l.sqlite_lead_id::text) AS lead_name
           FROM crm_impl_plan_rows r
           JOIN crm_impl_plan_versions v ON v.id = r.version_id
           JOIN crm_impl_plans p ON p.id = v.plan_id
           JOIN crm_impl_projects pr ON pr.id = p.project_id
           LEFT JOIN crm_leads l ON l.sqlite_lead_id = pr.lead_id
          WHERE r.assignee_staff_id = $1
            AND v.status = 'approved'
            AND v.id = p.effective_version_id
            AND pr.status NOT IN ('COMPLETED', 'CANCELLED')`,
        [staffId],
      );
      out.push({
        staff_id: staffId,
        name: String(row.name ?? ''),
        free_hours: free,
        overload: free < 0,
        active_projects: projRes.rows.map((p) => ({
          project_code: p.project_code != null ? String(p.project_code) : null,
          lead_name: String(p.lead_name ?? ''),
        })),
      });
    }
    return out;
  }

  async submitVersion(
    client: PoolClient,
    versionId: number,
    staffId: number | null,
    projectId: number,
  ): Promise<ImplPlanVersionRow> {
    const before = await client.query(`SELECT is_change_request FROM crm_impl_plan_versions WHERE id = $1`, [versionId]);
    const isCr = Boolean(before.rows[0]?.is_change_request);
    const r = await client.query(
      `UPDATE crm_impl_plan_versions
          SET status = 'submitted',
              submitted_at = NOW(),
              submitted_by = $2,
              updated_at = NOW()
        WHERE id = $1 AND status = 'draft'
        RETURNING *`,
      [versionId, staffId],
    );
    if (!r.rows[0]) throw new Error('Không trình được phiên bản.');
    if (await mayMutateImplProjectPlanStatus(client, projectId, isCr)) {
      await client.query(
        `UPDATE crm_impl_projects SET status = 'CHO_CEO_DUYET_KE_HOACH', updated_at = NOW() WHERE id = $1`,
        [projectId],
      );
    }
    return mapVersion(r.rows[0] as Record<string, unknown>);
  }

  async approveVersion(
    client: PoolClient,
    versionId: number,
    planId: number,
    projectId: number,
    reviewerId: number | null,
    xlsxPath: string,
  ): Promise<ImplPlanVersionRow> {
    const verMeta = await client.query(
      `SELECT COALESCE(is_change_request, FALSE) AS is_change_request FROM crm_impl_plan_versions WHERE id = $1`,
      [versionId],
    );
    const isCr = Boolean(verMeta.rows[0]?.is_change_request);
    await client.query(
      `UPDATE crm_impl_plan_versions
          SET status = 'superseded', updated_at = NOW()
        WHERE plan_id = $1 AND status = 'approved' AND id <> $2`,
      [planId, versionId],
    );
    const r = await client.query(
      `UPDATE crm_impl_plan_versions
          SET status = 'approved',
              reviewed_at = NOW(),
              reviewed_by = $2,
              xlsx_path = $3,
              xlsx_generated_at = NOW(),
              updated_at = NOW()
        WHERE id = $1 AND status = 'submitted'
        RETURNING *`,
      [versionId, reviewerId, xlsxPath],
    );
    if (!r.rows[0]) throw new Error('Không duyệt được phiên bản.');
    await client.query(
      `UPDATE crm_impl_plans SET effective_version_id = $2, updated_at = NOW() WHERE id = $1`,
      [planId, versionId],
    );
    if (await mayMutateImplProjectPlanStatus(client, projectId, isCr)) {
      await client.query(
        `UPDATE crm_impl_projects SET status = 'DA_DUYET_KE_HOACH', updated_at = NOW() WHERE id = $1`,
        [projectId],
      );
    }
    return mapVersion(r.rows[0] as Record<string, unknown>);
  }

  async returnVersion(
    client: PoolClient,
    versionId: number,
    reviewerId: number | null,
    comment: string,
    projectId: number,
  ): Promise<ImplPlanVersionRow> {
    const prior = await client.query(`SELECT is_change_request FROM crm_impl_plan_versions WHERE id = $1`, [versionId]);
    const isCr = Boolean(prior.rows[0]?.is_change_request);
    const r = await client.query(
      `UPDATE crm_impl_plan_versions
          SET status = 'returned',
              reviewed_at = NOW(),
              reviewed_by = $2,
              review_comment = $3,
              updated_at = NOW()
        WHERE id = $1 AND status = 'submitted'
        RETURNING *`,
      [versionId, reviewerId, comment.slice(0, 2000)],
    );
    if (!r.rows[0]) throw new Error('Không trả sửa được.');
    if (await mayMutateImplProjectPlanStatus(client, projectId, isCr)) {
      await client.query(
        `UPDATE crm_impl_projects SET status = 'DANG_LAP_KE_HOACH', updated_at = NOW() WHERE id = $1`,
        [projectId],
      );
    }
    return mapVersion(r.rows[0] as Record<string, unknown>);
  }

  async reviseVersion(
    client: PoolClient,
    planId: number,
    fromVersionId: number,
    staffId: number | null,
    projectId: number,
  ): Promise<{ version: ImplPlanVersionRow; rows: ImplPlanRowRow[] }> {
    await this.ensureDraftOnlyEditableIndex(client);
    const from = await client.query(`SELECT * FROM crm_impl_plan_versions WHERE id = $1`, [fromVersionId]);
    const src = from.rows[0];
    if (!src) throw new Error('Không tìm thấy phiên bản.');
    if (Number(src.plan_id) !== planId) throw new Error('Phiên bản không thuộc kế hoạch.');
    if (String(src.status) !== 'returned') throw new Error('Chỉ trả sửa mới tạo phiên bản mới.');
    const existingDraft = await this.findEditableVersion(client, planId);
    if (existingDraft) {
      const rows = await this.refillEmptyDraftIfNeeded(client, existingDraft, fromVersionId);
      return { version: existingDraft, rows };
    }
    const nextLabel = nextPlanVersionLabel(String(src.version_label ?? '1.0'));
    const ins = await client.query(
      `INSERT INTO crm_impl_plan_versions
         (plan_id, version_label, status, is_change_request, change_reason, created_by, created_at, updated_at)
       VALUES ($1, $2, 'draft', $3, $4, $5, NOW(), NOW())
       RETURNING *`,
      [
        planId,
        nextLabel,
        Boolean(src.is_change_request),
        src.change_reason != null ? String(src.change_reason) : null,
        staffId,
      ],
    );
    const version = mapVersion(ins.rows[0] as Record<string, unknown>);
    await this.copyRowsFromVersionSql(client, fromVersionId, version.id);
    const isCr = Boolean(src.is_change_request);
    if (await mayMutateImplProjectPlanStatus(client, projectId, isCr)) {
      await client.query(
        `UPDATE crm_impl_projects SET status = 'DANG_LAP_KE_HOACH', updated_at = NOW() WHERE id = $1`,
        [projectId],
      );
    }
    const rows = await this.loadRows(client, version.id);
    return { version, rows };
  }

  async changeRequestDraft(
    client: PoolClient,
    planId: number,
    projectId: number,
    effectiveVersionId: number,
    reason: string,
    staffId: number | null,
  ): Promise<{ version: ImplPlanVersionRow; rows: ImplPlanRowRow[] }> {
    await this.ensureDraftOnlyEditableIndex(client);
    const existingDraft = await this.findEditableVersion(client, planId);
    if (existingDraft) {
      const rows = await this.refillEmptyDraftIfNeeded(client, existingDraft, effectiveVersionId);
      return { version: existingDraft, rows };
    }
    const eff = await client.query(`SELECT version_label FROM crm_impl_plan_versions WHERE id = $1`, [effectiveVersionId]);
    const nextLabel = nextPlanVersionLabel(String(eff.rows[0]?.version_label ?? '1.0'));
    const ins = await client.query(
      `INSERT INTO crm_impl_plan_versions
         (plan_id, version_label, status, is_change_request, change_reason, created_by, created_at, updated_at)
       VALUES ($1, $2, 'draft', TRUE, $3, $4, NOW(), NOW())
       RETURNING *`,
      [planId, nextLabel, reason.slice(0, 2000), staffId],
    );
    const version = mapVersion(ins.rows[0] as Record<string, unknown>);
    await this.copyRowsFromVersionSql(client, effectiveVersionId, version.id);
    const rows = await this.loadRows(client, version.id);
    return { version, rows };
  }

  async validateAssigneeRolesForSubmit(client: PoolClient, rows: ImplPlanRowRow[]): Promise<string[]> {
    const errors: string[] = [];
    const staffIds = [
      ...new Set(rows.map((r) => r.assignee_staff_id).filter((id): id is number => id != null && id > 0)),
    ];
    if (!staffIds.length) return errors;
    const r = await client.query(
      `SELECT id, quote_role_id FROM crm_staff WHERE id = ANY($1::bigint[])`,
      [staffIds],
    );
    const roleByStaff = new Map<number, string | null>();
    for (const row of r.rows) {
      roleByStaff.set(
        Number(row.id),
        row.quote_role_id != null ? String(row.quote_role_id).trim() : null,
      );
    }
    rows.forEach((row, index) => {
      const expected = row.role_id != null ? String(row.role_id).trim() : '';
      if (!expected) return;
      const sid = row.assignee_staff_id;
      if (!sid) return;
      const actual = roleByStaff.get(sid) ?? '';
      if (actual && actual !== expected) {
        errors.push(`Dòng ${index + 1}: người thực hiện không đúng vai trò ${expected}.`);
      }
    });
    return errors;
  }

  async roleAppliedHourlyMap(client: PoolClient, roleIds: string[]): Promise<Map<string, number>> {
    const uniq = [...new Set(roleIds.filter(Boolean))];
    const map = new Map<string, number>();
    if (!uniq.length) return map;
    const r = await client.query(
      `SELECT role_id, applied_hourly::float8 AS applied_hourly FROM crm_quote_roles WHERE role_id = ANY($1::text[])`,
      [uniq],
    );
    for (const row of r.rows) {
      map.set(String(row.role_id), Number(row.applied_hourly) || 0);
    }
    return map;
  }

  async versionById(client: PoolClient, versionId: number): Promise<ImplPlanVersionRow | null> {
    const r = await client.query(`SELECT * FROM crm_impl_plan_versions WHERE id = $1`, [versionId]);
    return r.rows[0] ? mapVersion(r.rows[0] as Record<string, unknown>) : null;
  }

  async planByVersion(client: PoolClient, versionId: number): Promise<{ plan_id: number; project_id: number; lead_id: number } | null> {
    const r = await client.query(
      `SELECT p.id AS plan_id, pr.id AS project_id, pr.lead_id
         FROM crm_impl_plan_versions v
         JOIN crm_impl_plans p ON p.id = v.plan_id
         JOIN crm_impl_projects pr ON pr.id = p.project_id
        WHERE v.id = $1`,
      [versionId],
    );
    if (!r.rows[0]) return null;
    return {
      plan_id: Number(r.rows[0].plan_id),
      project_id: Number(r.rows[0].project_id),
      lead_id: Number(r.rows[0].lead_id),
    };
  }

  async staffSalaryAndRole(
    client: PoolClient,
    rows: ImplPlanRowRow[],
  ): Promise<Map<number, { monthly_salary_vnd: number | null; role_applied_hourly: number | null }>> {
    const staffIds = [...new Set(rows.map((r) => r.assignee_staff_id).filter((id): id is number => id != null && id > 0))];
    const roleIds = [...new Set(rows.map((r) => r.role_id).filter((id): id is string => Boolean(id)))];
    const staffMap = new Map<number, { monthly_salary_vnd: number | null; role_applied_hourly: number | null }>();
    if (staffIds.length) {
      const s = await client.query(`SELECT id, monthly_salary_vnd FROM crm_staff WHERE id = ANY($1::bigint[])`, [
        staffIds,
      ]);
      for (const row of s.rows) {
        staffMap.set(Number(row.id), {
          monthly_salary_vnd: row.monthly_salary_vnd != null ? Number(row.monthly_salary_vnd) : null,
          role_applied_hourly: null,
        });
      }
    }
    const roleHourly = new Map<string, number>();
    if (roleIds.length) {
      const r = await client.query(
        `SELECT role_id, applied_hourly::float8 AS applied_hourly FROM crm_quote_roles WHERE role_id = ANY($1::text[])`,
        [roleIds],
      );
      for (const row of r.rows) {
        roleHourly.set(String(row.role_id), Number(row.applied_hourly) || 0);
      }
    }
    for (const row of rows) {
      const sid = row.assignee_staff_id;
      if (!sid) continue;
      const base = staffMap.get(sid) ?? { monthly_salary_vnd: null, role_applied_hourly: null };
      const hourly = row.role_id ? roleHourly.get(row.role_id) ?? null : null;
      staffMap.set(sid, { ...base, role_applied_hourly: hourly });
    }
    return staffMap;
  }

  async quoteRoleLabelMap(client: PoolClient): Promise<Map<string, string>> {
    const r = await client.query(`SELECT role_id, COALESCE(NULLIF(trim(name), ''), role_id) AS label FROM crm_quote_roles`);
    const map = new Map<string, string>();
    for (const row of r.rows) map.set(String(row.role_id), String(row.label ?? row.role_id));
    return map;
  }

  async libraryDefaultQtyByCode(client: PoolClient): Promise<Map<string, number>> {
    const r = await client.query(
      `SELECT code, default_qty::float8 AS default_qty FROM crm_service_items WHERE is_active AND code IS NOT NULL`,
    );
    const map = new Map<string, number>();
    for (const row of r.rows) {
      const code = String(row.code ?? '').trim();
      if (!code) continue;
      map.set(code, Number(row.default_qty) || 1);
    }
    return map;
  }

  async persistVersionProjectWindow(
    client: PoolClient,
    versionId: number,
    plannedStart: string | null,
    plannedEnd: string | null,
  ): Promise<void> {
    await client.query(
      `UPDATE crm_impl_plan_versions
          SET planned_start_at = $2::timestamptz,
              planned_end_at = $3::timestamptz,
              updated_at = NOW()
        WHERE id = $1`,
      [versionId, plannedStart, plannedEnd],
    );
  }

  async applyRowScheduleFromProposal(
    client: PoolClient,
    updates: Array<{
      row_id: number;
      deadline: string | null;
      deadline_at: string | null;
    }>,
  ): Promise<void> {
    for (const row of updates) {
      await client.query(
        `UPDATE crm_impl_plan_rows
            SET deadline = $2::date,
                deadline_at = $3::timestamptz,
                updated_at = NOW()
          WHERE id = $1 AND COALESCE(due_locked, FALSE) = FALSE`,
        [row.row_id, row.deadline, row.deadline_at],
      );
    }
  }

  async fillEmptyAssignees(client: PoolClient, patches: Array<{ row_id: number; assignee_staff_id: number }>): Promise<number> {
    let n = 0;
    for (const patch of patches) {
      const r = await client.query(
        `UPDATE crm_impl_plan_rows
            SET assignee_staff_id = $2, updated_at = NOW()
          WHERE id = $1 AND assignee_staff_id IS NULL`,
        [patch.row_id, patch.assignee_staff_id],
      );
      n += r.rowCount ?? 0;
    }
    return n;
  }
}