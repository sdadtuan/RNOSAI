import type { Pool, PoolClient } from 'pg';
import { asRows, parseLooseNumber, WORKLOAD_LABELS, type WorkloadCode } from './marketing-execution.util';

type Db = Pool | PoolClient;

export type MxStaffLoad = {
  staff_id: number;
  name: string;
  position_code: string;
  position_name: string;
  open_tasks: number;
  open_hours: number;
  overdue_tasks: number;
  project_count: number;
  reserved_items: number;
  reserved_hours: number;
  status: WorkloadCode;
  status_label: string;
};

const OPEN = `('CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA')`;

async function thresholds(db: Db): Promise<{ free: number; medium: number; busy: number }> {
  try {
    const r = await db.query(
      `SELECT workload_free_max_tasks AS f, workload_medium_max_tasks AS m, workload_busy_max_tasks AS b
         FROM crm_impl_config ORDER BY id LIMIT 1`,
    );
    const row = r.rows[0];
    if (row) return { free: Number(row.f ?? 2), medium: Number(row.m ?? 4), busy: Number(row.b ?? 6) };
  } catch {
    /* config table optional */
  }
  return { free: 2, medium: 4, busy: 6 };
}

export function workloadCode(openTasks: number, t: { free: number; medium: number; busy: number }): WorkloadCode {
  if (openTasks <= t.free) return 'ranh';
  if (openTasks <= t.medium) return 'vua';
  if (openTasks <= t.busy) return 'ban';
  return 'qua_tai';
}

/**
 * Cross-project live load per active staff:
 * - open impl tasks (Chờ nhận / Đang làm / Chờ duyệt / Cần sửa) on non-closed projects
 * - reserved hours from Marketing Plan section 07 on official plans not yet turned into tasks
 * Status badge follows the system thresholds (open task count), like the Nhân sự board.
 */
export async function loadStaffWorkload(db: Db, opts: { excludePlanId?: number | null } = {}): Promise<MxStaffLoad[]> {
  const t = await thresholds(db);
  const staff = await db.query(
    `SELECT s.id, s.name, COALESCE(p.code, '') AS pos_code, COALESCE(p.name, s.job_title, '') AS pos_name
       FROM crm_staff s
       LEFT JOIN crm_positions p ON p.id = s.position_id
      WHERE s.active IS TRUE
      ORDER BY lower(s.name)`,
  );
  const tasks = await db.query(
    `SELECT t.assignee_staff_id AS sid,
            COUNT(*)::int AS n,
            -- T528 open question: this sums planned_hours as stored (qty is a separate column).
            -- Reserved hours below multiply hours × qty. Do not change either figure here.
            COALESCE(SUM(COALESCE(t.planned_hours, 0)), 0)::float8 AS h,
            COUNT(*) FILTER (WHERE t.deadline IS NOT NULL AND t.deadline < (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS overdue,
            COUNT(DISTINCT t.project_id)::int AS projects
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE t.assignee_staff_id IS NOT NULL
        AND t.status IN ${OPEN}
        AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
      GROUP BY t.assignee_staff_id`,
  );
  const byTask = new Map<number, { n: number; h: number; overdue: number; projects: number }>();
  for (const row of tasks.rows) {
    byTask.set(Number(row.sid), {
      n: Number(row.n) || 0,
      h: Number(row.h) || 0,
      overdue: Number(row.overdue) || 0,
      projects: Number(row.projects) || 0,
    });
  }
  // Reserved: official plans whose section 07 has not been turned into tasks yet.
  let plans: { rows: Array<Record<string, unknown>> } = { rows: [] };
  try {
    plans = await db.query(
      `SELECT p.id, p.mp_sections_json->'work_plan'->'content'->'items' AS items
         FROM crm_marketing_plans p
        WHERE p.plan_kind = 'official'
          AND p.lead_id IS NOT NULL
          AND COALESCE(p.mp_workflow_status, 'draft') IN ('draft', 'in_progress', 'pending_ceo', 'returned', 'approved')
          AND NOT EXISTS (SELECT 1 FROM crm_mx_workspaces w WHERE w.lead_id = p.lead_id)
          AND ($1::bigint IS NULL OR p.id <> $1)`,
      [opts.excludePlanId ?? null],
    );
  } catch {
    plans = { rows: [] };
  }
  const reserved = new Map<number, { n: number; h: number }>();
  for (const plan of plans.rows) {
    for (const item of asRows(plan.items)) {
      const sid = Number(item.assignee_staff_id ?? 0);
      if (!sid) continue;
      const qty = parseLooseNumber(item.qty) || 1;
      const hrs = parseLooseNumber(item.planned_hours ?? item.hours_norm) || 0;
      const cur = reserved.get(sid) ?? { n: 0, h: 0 };
      cur.n += 1;
      // Hours × qty for plans that are not tasks yet. Task rows do not apply qty again (see SUM above).
      cur.h += hrs * qty;
      reserved.set(sid, cur);
    }
  }
  return staff.rows.map((row) => {
    const id = Number(row.id);
    const live = byTask.get(id) ?? { n: 0, h: 0, overdue: 0, projects: 0 };
    const res = reserved.get(id) ?? { n: 0, h: 0 };
    const status = workloadCode(live.n, t);
    return {
      staff_id: id,
      name: String(row.name ?? ''),
      position_code: String(row.pos_code ?? ''),
      position_name: String(row.pos_name ?? ''),
      open_tasks: live.n,
      open_hours: Math.round(live.h * 10) / 10,
      overdue_tasks: live.overdue,
      project_count: live.projects,
      reserved_items: res.n,
      reserved_hours: Math.round(res.h * 10) / 10,
      status,
      status_label: WORKLOAD_LABELS[status],
    };
  });
}

