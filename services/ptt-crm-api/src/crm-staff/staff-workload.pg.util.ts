import type { Pool, PoolClient } from 'pg';
import { sqlCrmStaffActive } from './crm-staff-boolean-sql.util';
import { OPEN_IMPL_TASK_STATUS_SQL } from './staff-workload.util';

type Db = Pool | PoolClient;

const TZ = 'Asia/Ho_Chi_Minh';
const TERMINAL = `('COMPLETED', 'CANCELLED')`;

/** Phase-4 committed hours: active tasks + approved plan rows on not-yet-activated projects (no double count). */
export async function committedHoursByStaff(
  db: Db,
  excludeVersionId: number | null,
): Promise<Map<number, number>> {
  const taskHours = await db.query(
    `SELECT t.assignee_staff_id AS staff_id,
            COALESCE(SUM(GREATEST(COALESCE(t.planned_hours, 0), COALESCE(t.actual_hours, 0))), 0)::float8 AS h
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE pr.tasks_activated_at IS NOT NULL
        AND t.status <> 'HUY'
        AND t.assignee_staff_id IS NOT NULL
        AND pr.status NOT IN ${TERMINAL}
      GROUP BY t.assignee_staff_id`,
  );
  const planHours = await db.query(
    `SELECT r.assignee_staff_id AS staff_id, COALESCE(SUM(r.planned_hours), 0)::float8 AS h
       FROM crm_impl_plan_rows r
       JOIN crm_impl_plan_versions v ON v.id = r.version_id
       JOIN crm_impl_plans p ON p.id = v.plan_id
       JOIN crm_impl_projects pr ON pr.id = p.project_id
      WHERE v.status = 'approved'
        AND v.id = p.effective_version_id
        AND pr.tasks_activated_at IS NULL
        AND pr.status NOT IN ${TERMINAL}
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

export async function monthlyPlannedHoursByStaff(db: Db, monthYyyyMm: string): Promise<Map<number, number>> {
  const [y, m] = monthYyyyMm.split('-').map(Number);
  const taskRes = await db.query(
    `SELECT t.assignee_staff_id AS staff_id,
            COALESCE(SUM(COALESCE(t.planned_hours, 0)), 0)::float8 AS h
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE t.status <> 'HUY'
        AND t.assignee_staff_id IS NOT NULL
        AND t.deadline IS NOT NULL
        AND EXTRACT(YEAR FROM t.deadline::date) = $1::int
        AND EXTRACT(MONTH FROM t.deadline::date) = $2::int
      GROUP BY t.assignee_staff_id`,
    [y, m],
  );
  const planRes = await db.query(
    `SELECT r.assignee_staff_id AS staff_id,
            COALESCE(SUM(COALESCE(r.planned_hours, 0)), 0)::float8 AS h
       FROM crm_impl_plan_rows r
       JOIN crm_impl_plan_versions v ON v.id = r.version_id
       JOIN crm_impl_plans p ON p.id = v.plan_id
       JOIN crm_impl_projects pr ON pr.id = p.project_id
      WHERE v.status = 'approved'
        AND v.id = p.effective_version_id
        AND pr.tasks_activated_at IS NULL
        AND pr.status NOT IN ${TERMINAL}
        AND r.assignee_staff_id IS NOT NULL
        AND r.deadline IS NOT NULL
        AND EXTRACT(YEAR FROM r.deadline::date) = $1::int
        AND EXTRACT(MONTH FROM r.deadline::date) = $2::int
      GROUP BY r.assignee_staff_id`,
    [y, m],
  );
  const map = new Map<number, number>();
  for (const row of taskRes.rows) map.set(Number(row.staff_id), Number(row.h) || 0);
  for (const row of planRes.rows) {
    const id = Number(row.staff_id);
    map.set(id, (map.get(id) ?? 0) + (Number(row.h) || 0));
  }
  return map;
}

/** Hour logs in month attributed to task assignee (not logger). */
export const MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL = `SELECT t.assignee_staff_id AS staff_id,
            COALESCE(SUM(COALESCE(l.hours, 0)), 0)::float8 AS h
       FROM crm_impl_task_logs l
       JOIN crm_impl_tasks t ON t.id = l.task_id
      WHERE l.log_type = 'hours'
        AND to_char(l.created_at AT TIME ZONE $2::text, 'YYYY-MM') = $1::text
        AND t.assignee_staff_id IS NOT NULL
      GROUP BY t.assignee_staff_id`;

export async function monthlyActualHoursByStaff(db: Db, monthYyyyMm: string): Promise<Map<number, number>> {
  const res = await db.query(MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL, [monthYyyyMm, TZ]);
  const map = new Map<number, number>();
  for (const row of res.rows) map.set(Number(row.staff_id), Number(row.h) || 0);
  return map;
}

export type StaffTaskStatusCounts = {
  dang_lam: number;
  cho_nhan: number;
  cho_nghiem_thu: number;
  can_sua: number;
  hoan_thanh: number;
  overdue: number;
  /** Current open tasks. Not filtered by month. HOAN_THANH and HUY are excluded. */
  open_count: number;
};

/**
 * Live counts on non-terminal projects.
 * open_count is current (CHO_NHAN, DANG_THUC_HIEN, CHO_NGHIEM_THU, CAN_SUA) and ignores $1/$2.
 * hoan_thanh is completed this month only (updated_at in monthYyyyMm).
 * The month arguments must not be applied to open-task status.
 */
export const TASK_STATUS_COUNTS_SQL = `SELECT t.assignee_staff_id AS staff_id,
            COUNT(*) FILTER (WHERE t.status = 'DANG_THUC_HIEN')::int AS dang_lam,
            COUNT(*) FILTER (WHERE t.status = 'CHO_NHAN')::int AS cho_nhan,
            COUNT(*) FILTER (WHERE t.status = 'CHO_NGHIEM_THU')::int AS cho_nghiem_thu,
            COUNT(*) FILTER (WHERE t.status = 'CAN_SUA')::int AS can_sua,
            COUNT(*) FILTER (WHERE t.status IN ${OPEN_IMPL_TASK_STATUS_SQL})::int AS open_count,
            COUNT(*) FILTER (
              WHERE t.status = 'HOAN_THANH'
                AND t.updated_at IS NOT NULL
                AND EXTRACT(YEAR FROM t.updated_at AT TIME ZONE $3::text) = $1::int
                AND EXTRACT(MONTH FROM t.updated_at AT TIME ZONE $3::text) = $2::int
            )::int AS hoan_thanh,
            COUNT(*) FILTER (
              WHERE t.status NOT IN ('HUY', 'HOAN_THANH')
                AND (
                  (t.scheduled_due_at IS NOT NULL AND t.scheduled_due_at < NOW())
                  OR (
                    t.scheduled_due_at IS NULL
                    AND t.deadline IS NOT NULL
                    AND t.deadline::date < (NOW() AT TIME ZONE $3::text)::date
                  )
                )
            )::int AS overdue
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE t.assignee_staff_id IS NOT NULL
        AND pr.status NOT IN ${TERMINAL}
      GROUP BY t.assignee_staff_id`;

export async function taskStatusCountsByStaff(db: Db, monthYyyyMm: string): Promise<Map<number, StaffTaskStatusCounts>> {
  const [y, m] = monthYyyyMm.split('-').map(Number);
  const res = await db.query(TASK_STATUS_COUNTS_SQL, [y, m, TZ]);
  const map = new Map<number, StaffTaskStatusCounts>();
  for (const row of res.rows) {
    map.set(Number(row.staff_id), {
      dang_lam: Number(row.dang_lam) || 0,
      cho_nhan: Number(row.cho_nhan) || 0,
      cho_nghiem_thu: Number(row.cho_nghiem_thu) || 0,
      can_sua: Number(row.can_sua) || 0,
      hoan_thanh: Number(row.hoan_thanh) || 0,
      overdue: Number(row.overdue) || 0,
      open_count: Number(row.open_count) || 0,
    });
  }
  return map;
}

export async function activeProjectCountByStaff(db: Db): Promise<Map<number, number>> {
  const res = await db.query(
    `SELECT staff_id, COUNT(DISTINCT project_id)::int AS c FROM (
       SELECT t.assignee_staff_id AS staff_id, pr.id AS project_id
         FROM crm_impl_tasks t
         JOIN crm_impl_projects pr ON pr.id = t.project_id
        WHERE t.assignee_staff_id IS NOT NULL
          AND pr.status NOT IN ${TERMINAL}
       UNION
       SELECT pr.marketing_leader_id AS staff_id, pr.id AS project_id
         FROM crm_impl_projects pr
        WHERE pr.marketing_leader_id IS NOT NULL
          AND pr.status NOT IN ${TERMINAL}
     ) x
     WHERE staff_id IS NOT NULL
     GROUP BY staff_id`,
  );
  const map = new Map<number, number>();
  for (const row of res.rows) map.set(Number(row.staff_id), Number(row.c) || 0);
  return map;
}

export async function activeProjectsForStaff(
  db: Db,
  staffId: number,
): Promise<Array<{ project_code: string | null; lead_id: number; lead_name: string; role: string }>> {
  const res = await db.query(
    `SELECT DISTINCT pr.project_code,
                pr.lead_id,
                COALESCE(NULLIF(trim(l.full_name), ''), 'Lead #' || l.sqlite_lead_id::text) AS lead_name,
                role
       FROM (
         SELECT pr.id, pr.project_code, pr.lead_id, 'assignee'::text AS role
           FROM crm_impl_tasks t
           JOIN crm_impl_projects pr ON pr.id = t.project_id
          WHERE t.assignee_staff_id = $1
            AND pr.status NOT IN ${TERMINAL}
         UNION
         SELECT pr.id, pr.project_code, pr.lead_id, 'marketing_leader'::text AS role
           FROM crm_impl_projects pr
          WHERE pr.marketing_leader_id = $1
            AND pr.status NOT IN ${TERMINAL}
       ) pr
       JOIN crm_impl_projects p ON p.id = pr.id
       LEFT JOIN crm_leads l ON l.sqlite_lead_id = pr.lead_id
      ORDER BY pr.project_code NULLS LAST`,
    [staffId],
  );
  return res.rows.map((row) => ({
    project_code: row.project_code != null ? String(row.project_code) : null,
    lead_id: Number(row.lead_id),
    lead_name: String(row.lead_name ?? ''),
    role: String(row.role ?? 'assignee'),
  }));
}

export async function listActiveStaffForWorkload(
  db: Db,
  roleId?: string,
): Promise<
  Array<{
    id: number;
    name: string;
    quote_role_id: string | null;
    monthly_salary_vnd: number | null;
    role_applied_hourly: number | null;
  }>
> {
  const params: unknown[] = [];
  let roleFilter = '';
  if (roleId) {
    params.push(roleId);
    roleFilter = ` AND s.quote_role_id = $${params.length}`;
  }
  const res = await db.query(
    `SELECT s.id, s.name, s.quote_role_id, s.monthly_salary_vnd, qr.applied_hourly::float8 AS role_applied_hourly
       FROM crm_staff s
       LEFT JOIN crm_quote_roles qr ON qr.role_id = s.quote_role_id
      WHERE ${sqlCrmStaffActive('s.active')}${roleFilter}
      ORDER BY s.name`,
    params,
  );
  return res.rows.map((row) => ({
    id: Number(row.id),
    name: String(row.name ?? ''),
    quote_role_id: row.quote_role_id != null ? String(row.quote_role_id) : null,
    monthly_salary_vnd: row.monthly_salary_vnd != null ? Number(row.monthly_salary_vnd) : null,
    role_applied_hourly: row.role_applied_hourly != null ? Number(row.role_applied_hourly) : null,
  }));
}