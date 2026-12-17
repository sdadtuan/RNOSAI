import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { formatImplPlanDate, formatImplPlanTimestamp } from './impl-plan-date.util';
import { parseIdList } from './impl-task-deps.util';
import { implTaskSourceKey, taskAcceptDueAt } from './impl-task.util';
import type { ScheduledPlacement } from './impl-task-schedule.util';
import type { ImplPlanRowRow } from './impl-plan-pg.repository';

export type ImplTaskRow = {
  id: number;
  project_id: number;
  plan_version_id: number;
  plan_row_id: number | null;
  source_key: string;
  group_code: string | null;
  item_code: string | null;
  title: string;
  qty: number;
  role_id: string | null;
  assignee_staff_id: number | null;
  deadline: string | null;
  scheduled_start_at: string | null;
  scheduled_due_at: string | null;
  due_overridden: boolean;
  predecessor_task_ids: number[];
  planned_hours: number | null;
  acceptance_criteria: string | null;
  notes: string | null;
  status: string;
  activated_at: string | null;
  activated_by: number | null;
  accept_due_at: string | null;
  accepted_at: string | null;
  actual_hours: number;
  blocker: string | null;
  completed_at: string | null;
  accept_overdue_warned_at: string | null;
  kpi_first_submit_on_time: boolean | null;
  kpi_first_review_pass: boolean | null;
  kpi_accepted_on_time: boolean | null;
  created_at: string;
  updated_at: string;
};

function mapTask(row: Record<string, unknown>): ImplTaskRow {
  return {
    id: Number(row.id),
    project_id: Number(row.project_id),
    plan_version_id: Number(row.plan_version_id),
    plan_row_id: row.plan_row_id != null ? Number(row.plan_row_id) : null,
    source_key: String(row.source_key ?? ''),
    group_code: row.group_code != null ? String(row.group_code) : null,
    item_code: row.item_code != null ? String(row.item_code) : null,
    title: String(row.title ?? ''),
    qty: Number(row.qty ?? 1),
    role_id: row.role_id != null ? String(row.role_id) : null,
    assignee_staff_id: row.assignee_staff_id != null ? Number(row.assignee_staff_id) : null,
    deadline: formatImplPlanDate(row.deadline),
    scheduled_start_at: formatImplPlanTimestamp(row.scheduled_start_at),
    scheduled_due_at: formatImplPlanTimestamp(row.scheduled_due_at),
    due_overridden: Boolean(row.due_overridden),
    predecessor_task_ids: parseIdList(row.predecessor_task_ids),
    planned_hours: row.planned_hours != null ? Number(row.planned_hours) : null,
    acceptance_criteria: row.acceptance_criteria != null ? String(row.acceptance_criteria) : null,
    notes: row.notes != null ? String(row.notes) : null,
    status: String(row.status ?? 'CHO_NHAN'),
    activated_at: formatImplPlanTimestamp(row.activated_at),
    activated_by: row.activated_by != null ? Number(row.activated_by) : null,
    accept_due_at: formatImplPlanTimestamp(row.accept_due_at),
    accepted_at: formatImplPlanTimestamp(row.accepted_at),
    actual_hours: Number(row.actual_hours ?? 0),
    blocker: row.blocker != null ? String(row.blocker) : null,
    completed_at: formatImplPlanTimestamp(row.completed_at),
    accept_overdue_warned_at: formatImplPlanTimestamp(row.accept_overdue_warned_at),
    kpi_first_submit_on_time: row.kpi_first_submit_on_time == null ? null : Boolean(row.kpi_first_submit_on_time),
    kpi_first_review_pass: row.kpi_first_review_pass == null ? null : Boolean(row.kpi_first_review_pass),
    kpi_accepted_on_time: row.kpi_accepted_on_time == null ? null : Boolean(row.kpi_accepted_on_time),
    created_at: formatImplPlanTimestamp(row.created_at) ?? '',
    updated_at: formatImplPlanTimestamp(row.updated_at) ?? '',
  };
}

@Injectable()
export class ImplTaskPgRepository implements OnModuleDestroy {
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
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async loadTasksByProject(client: PoolClient, projectId: number): Promise<ImplTaskRow[]> {
    const r = await client.query(`SELECT * FROM crm_impl_tasks WHERE project_id = $1 ORDER BY id`, [projectId]);
    return r.rows.map((row) => mapTask(row as Record<string, unknown>));
  }

  async loadTask(client: PoolClient, taskId: number): Promise<ImplTaskRow | null> {
    const r = await client.query(`SELECT * FROM crm_impl_tasks WHERE id = $1`, [taskId]);
    if (!r.rows[0]) return null;
    return mapTask(r.rows[0] as Record<string, unknown>);
  }

  async insertTaskFromPlanRow(
    client: PoolClient,
    projectId: number,
    versionId: number,
    row: ImplPlanRowRow,
    activatedBy: number | null,
    activatedAt: Date,
    slot?: ScheduledPlacement | null,
  ): Promise<ImplTaskRow> {
    const acceptDue = taskAcceptDueAt(activatedAt);
    const sk = implTaskSourceKey(row.group_code, row.item_code, row.sort_order);
    const deadline = slot?.deadlineYmd ?? row.deadline;
    const ins = await client.query(
      `INSERT INTO crm_impl_tasks (
         project_id, plan_version_id, plan_row_id, source_key, group_code, item_code,
         title, qty, role_id, assignee_staff_id, deadline, planned_hours,
         acceptance_criteria, notes, status, activated_at, activated_by, accept_due_at,
         scheduled_start_at, scheduled_due_at, due_overridden,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12,
         $13, $14, 'CHO_NHAN', $15, $16, $17, $18, $19, $20, $15, $15
       ) RETURNING *`,
      [
        projectId,
        versionId,
        row.id,
        sk,
        row.group_code,
        row.item_code,
        row.title,
        row.qty,
        row.role_id,
        row.assignee_staff_id,
        deadline,
        row.planned_hours,
        row.acceptance_criteria,
        row.notes,
        activatedAt.toISOString(),
        activatedBy,
        acceptDue.toISOString(),
        slot ? slot.start.toISOString() : null,
        slot ? slot.due.toISOString() : null,
        Boolean(slot?.overridden),
      ],
    );
    return mapTask(ins.rows[0] as Record<string, unknown>);
  }

  async committedTaskHoursByStaff(client: PoolClient): Promise<Map<number, number>> {
    const r = await client.query(
      `SELECT t.assignee_staff_id AS staff_id,
              COALESCE(SUM(GREATEST(COALESCE(t.planned_hours, 0), COALESCE(t.actual_hours, 0))), 0)::float8 AS h
         FROM crm_impl_tasks t
         JOIN crm_impl_projects p ON p.id = t.project_id
        WHERE p.tasks_activated_at IS NOT NULL
          AND t.status <> 'HUY'
          AND t.assignee_staff_id IS NOT NULL
          AND p.status NOT IN ('COMPLETED', 'CANCELLED')
        GROUP BY t.assignee_staff_id`,
    );
    const map = new Map<number, number>();
    for (const row of r.rows) map.set(Number(row.staff_id), Number(row.h) || 0);
    return map;
  }

  async unactivatedPlanHoursByStaff(client: PoolClient): Promise<Map<number, number>> {
    const r = await client.query(
      `SELECT r.assignee_staff_id AS staff_id,
              COALESCE(SUM(r.planned_hours), 0)::float8 AS h
         FROM crm_impl_plan_rows r
         JOIN crm_impl_plan_versions v ON v.id = r.version_id
         JOIN crm_impl_plans pl ON pl.id = v.plan_id
         JOIN crm_impl_projects p ON p.id = pl.project_id
        WHERE v.status = 'approved'
          AND v.id = pl.effective_version_id
          AND p.tasks_activated_at IS NULL
          AND p.status NOT IN ('COMPLETED', 'CANCELLED')
          AND r.assignee_staff_id IS NOT NULL
        GROUP BY r.assignee_staff_id`,
    );
    const map = new Map<number, number>();
    for (const row of r.rows) map.set(Number(row.staff_id), Number(row.h) || 0);
    return map;
  }
}