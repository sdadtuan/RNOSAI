import type { Pool, PoolClient } from 'pg';
import { monthlyActualHoursByStaff } from './staff-workload.pg.util';
import { pctOrNull } from './staff-workload.util';

type Db = Pool | PoolClient;
export const IMPL_KPI_TZ = 'Asia/Ho_Chi_Minh';

export function implKpiMonthParts(monthYyyyMm: string): { y: number; m: number } {
  const [y, m] = monthYyyyMm.split('-').map(Number);
  return { y, m };
}

/** Parameterized revision rollup — every bind has an explicit cast for Postgres. */
export function implKpiRevisionSql(staffId?: number | null): string {
  const staffFilter =
    staffId != null
      ? ` AND t.assignee_staff_id = $4::bigint`
      : '';
  return `SELECT t.assignee_staff_id AS staff_id, COUNT(*)::int AS c
       FROM crm_impl_task_submissions s
       JOIN crm_impl_tasks t ON t.id = s.task_id
      WHERE s.review_status = 'returned'
        AND s.reviewed_at IS NOT NULL
        AND EXTRACT(YEAR FROM s.reviewed_at AT TIME ZONE $1::text) = $2::int
        AND EXTRACT(MONTH FROM s.reviewed_at AT TIME ZONE $1::text) = $3::int${staffFilter}
      GROUP BY t.assignee_staff_id`;
}

export function implKpiRevisionParams(
  monthYyyyMm: string,
  staffId?: number | null,
): { sql: string; params: Array<string | number> } {
  const { y, m } = implKpiMonthParts(monthYyyyMm);
  const params: Array<string | number> = [IMPL_KPI_TZ, y, m];
  if (staffId != null) params.push(Number(staffId));
  return { sql: implKpiRevisionSql(staffId), params };
}

export function implKpiLeaderReviewSql(staffId?: number | null): string {
  const staffFilter =
    staffId != null
      ? ` AND pr.marketing_leader_id = $4::bigint`
      : '';
  return `SELECT pr.marketing_leader_id AS staff_id,
            COUNT(*) FILTER (WHERE s.reviewed_at IS NOT NULL)::int AS reviewed,
            COUNT(*) FILTER (
              WHERE s.reviewed_at IS NOT NULL
                AND s.review_due_at IS NOT NULL
                AND s.reviewed_at <= s.review_due_at
            )::int AS on_sla,
            COUNT(*) FILTER (
              WHERE s.reviewed_at IS NULL
                AND s.review_due_at IS NOT NULL
                AND s.review_due_at < NOW()
            )::int AS pending_overdue
       FROM crm_impl_task_submissions s
       JOIN crm_impl_tasks t ON t.id = s.task_id
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE pr.marketing_leader_id IS NOT NULL
        AND (
          (s.reviewed_at IS NOT NULL
            AND EXTRACT(YEAR FROM s.reviewed_at AT TIME ZONE $1::text) = $2::int
            AND EXTRACT(MONTH FROM s.reviewed_at AT TIME ZONE $1::text) = $3::int)
          OR (s.reviewed_at IS NULL AND s.review_status = 'pending'
            AND EXTRACT(YEAR FROM s.submitted_at AT TIME ZONE $1::text) = $2::int
            AND EXTRACT(MONTH FROM s.submitted_at AT TIME ZONE $1::text) = $3::int)
        )${staffFilter}
      GROUP BY pr.marketing_leader_id`;
}

export function implKpiLeaderReviewParams(
  monthYyyyMm: string,
  staffId?: number | null,
): { sql: string; params: Array<string | number> } {
  const { y, m } = implKpiMonthParts(monthYyyyMm);
  const params: Array<string | number> = [IMPL_KPI_TZ, y, m];
  if (staffId != null) params.push(Number(staffId));
  return { sql: implKpiLeaderReviewSql(staffId), params };
}

function implKpiTaskBaseSql(): string {
  return `
    SELECT DISTINCT t.id AS task_id, t.assignee_staff_id AS staff_id, t.planned_hours, t.actual_hours,
           t.status, t.kpi_first_submit_on_time, t.kpi_first_review_pass, t.kpi_accepted_on_time
      FROM crm_impl_tasks t
      JOIN crm_impl_projects pr ON pr.id = t.project_id
      LEFT JOIN crm_impl_task_logs l ON l.task_id = t.id
      LEFT JOIN crm_impl_task_submissions sub ON sub.task_id = t.id
     WHERE t.assignee_staff_id IS NOT NULL
       AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
       AND ($4::bigint IS NULL OR t.assignee_staff_id = $4::bigint)
       AND (
         (l.created_at IS NOT NULL
           AND EXTRACT(YEAR FROM l.created_at AT TIME ZONE $3::text) = $1::int
           AND EXTRACT(MONTH FROM l.created_at AT TIME ZONE $3::text) = $2::int)
         OR (sub.submitted_at IS NOT NULL
           AND EXTRACT(YEAR FROM sub.submitted_at AT TIME ZONE $3::text) = $1::int
           AND EXTRACT(MONTH FROM sub.submitted_at AT TIME ZONE $3::text) = $2::int)
         OR (t.updated_at IS NOT NULL
           AND EXTRACT(YEAR FROM t.updated_at AT TIME ZONE $3::text) = $1::int
           AND EXTRACT(MONTH FROM t.updated_at AT TIME ZONE $3::text) = $2::int)
         OR (t.deadline IS NOT NULL
           AND EXTRACT(YEAR FROM t.deadline::date) = $1::int
           AND EXTRACT(MONTH FROM t.deadline::date) = $2::int)
       )`;
}

export function implKpiAssigneeRollupParams(
  monthYyyyMm: string,
  staffId?: number | null,
): { sql: string; params: Array<string | number | null> } {
  const { y, m } = implKpiMonthParts(monthYyyyMm);
  const staffParam = staffId != null ? Number(staffId) : null;
  const params: Array<string | number | null> = [y, m, IMPL_KPI_TZ, staffParam];
  const sql = `WITH tasks AS (${implKpiTaskBaseSql()})
     SELECT s.id AS staff_id, s.name AS staff_name,
            COUNT(*)::int AS task_count,
            COUNT(*) FILTER (WHERE t.status = 'HOAN_THANH')::int AS completed_count,
            COALESCE(SUM(COALESCE(t.planned_hours, 0)), 0)::float8 AS planned_hours,
            COUNT(*) FILTER (WHERE t.kpi_first_submit_on_time IS NOT NULL)::int AS submit_det,
            COUNT(*) FILTER (WHERE t.kpi_first_submit_on_time = TRUE)::int AS submit_ok,
            COUNT(*) FILTER (WHERE t.kpi_first_review_pass IS NOT NULL)::int AS pass_det,
            COUNT(*) FILTER (WHERE t.kpi_first_review_pass = TRUE)::int AS pass_ok,
            COUNT(*) FILTER (WHERE t.kpi_accepted_on_time IS NOT NULL)::int AS acc_det,
            COUNT(*) FILTER (WHERE t.kpi_accepted_on_time = TRUE)::int AS acc_ok
       FROM tasks t
       JOIN crm_staff s ON s.id = t.staff_id
      WHERE ($5::bigint IS NULL OR s.id = $5::bigint)
      GROUP BY s.id, s.name
      ORDER BY s.name`;
  params.push(staffParam);
  return { sql, params };
}

/**
 * Triển khai KPI per staff for a calendar month (Asia/Ho_Chi_Minh).
 * Tasks count when assignee = staff and the task had activity in the month:
 * hour log, submission row, status change, or deadline in month.
 * Monthly actual_hours = sum of hour logs in the month, attributed to task assignee (not logger).
 */
export async function implKpiRowsForMonth(
  db: Db,
  monthYyyyMm: string,
  staffId?: number,
): Promise<
  Array<{
    staff_id: number;
    staff_name: string;
    on_time_submit_pct: number | null;
    first_pass_pct: number | null;
    accepted_on_time_pct: number | null;
    revision_count: number;
    actual_hours: number;
    planned_hours: number;
    actual_planned_ratio: number | null;
    task_count: number;
    completed_count: number;
    review_sla_pct: number | null;
    pending_overdue_reviews: number;
  }>
> {
  const { sql: assigneeSql, params: assigneeParams } = implKpiAssigneeRollupParams(monthYyyyMm, staffId);
  const { sql: revisionSql, params: revisionParams } = implKpiRevisionParams(monthYyyyMm, staffId);
  const { sql: leaderSql, params: leaderParams } = implKpiLeaderReviewParams(monthYyyyMm, staffId);

  const [assigneeRes, revisionRes, leaderReviewRes, actualByStaff] = await Promise.all([
    db.query(assigneeSql, assigneeParams),
    db.query(revisionSql, revisionParams),
    db.query(leaderSql, leaderParams),
    monthlyActualHoursByStaff(db, monthYyyyMm),
  ]);

  const revisions = new Map<number, number>();
  for (const row of revisionRes.rows) revisions.set(Number(row.staff_id), Number(row.c) || 0);

  const leaderMap = new Map<
    number,
    { reviewed: number; on_sla: number; pending_overdue: number }
  >();
  for (const row of leaderReviewRes.rows) {
    leaderMap.set(Number(row.staff_id), {
      reviewed: Number(row.reviewed) || 0,
      on_sla: Number(row.on_sla) || 0,
      pending_overdue: Number(row.pending_overdue) || 0,
    });
  }

  const out: Array<{
    staff_id: number;
    staff_name: string;
    on_time_submit_pct: number | null;
    first_pass_pct: number | null;
    accepted_on_time_pct: number | null;
    revision_count: number;
    actual_hours: number;
    planned_hours: number;
    actual_planned_ratio: number | null;
    task_count: number;
    completed_count: number;
    review_sla_pct: number | null;
    pending_overdue_reviews: number;
  }> = [];

  for (const row of assigneeRes.rows) {
    const sid = Number(row.staff_id);
    const leader = leaderMap.get(sid);
    const planned = Number(row.planned_hours) || 0;
    const actual = actualByStaff.get(sid) ?? 0;
    out.push({
      staff_id: sid,
      staff_name: String(row.staff_name ?? ''),
      on_time_submit_pct: pctOrNull(Number(row.submit_ok), Number(row.submit_det)),
      first_pass_pct: pctOrNull(Number(row.pass_ok), Number(row.pass_det)),
      accepted_on_time_pct: pctOrNull(Number(row.acc_ok), Number(row.acc_det)),
      revision_count: revisions.get(sid) ?? 0,
      actual_hours: actual,
      planned_hours: planned,
      actual_planned_ratio: pctOrNull(actual, planned),
      task_count: Number(row.task_count) || 0,
      completed_count: Number(row.completed_count) || 0,
      review_sla_pct: leader ? pctOrNull(leader.on_sla, leader.reviewed) : null,
      pending_overdue_reviews: leader?.pending_overdue ?? 0,
    });
    leaderMap.delete(sid);
  }

  for (const [sid, leader] of leaderMap) {
    if (staffId && sid !== staffId) continue;
    const nameRes = await db.query(`SELECT name FROM crm_staff WHERE id = $1::bigint`, [sid]);
    out.push({
      staff_id: sid,
      staff_name: String(nameRes.rows[0]?.name ?? ''),
      on_time_submit_pct: null,
      first_pass_pct: null,
      accepted_on_time_pct: null,
      revision_count: 0,
      actual_hours: actualByStaff.get(sid) ?? 0,
      planned_hours: 0,
      actual_planned_ratio: null,
      task_count: 0,
      completed_count: 0,
      review_sla_pct: pctOrNull(leader.on_sla, leader.reviewed),
      pending_overdue_reviews: leader.pending_overdue,
    });
  }

  return out.sort((a, b) => a.staff_name.localeCompare(b.staff_name, 'vi'));
}