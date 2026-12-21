import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { readImplConfig } from './crm-impl-config.pg.util';
import { realCostVndForRow } from '../leads-contract/impl-plan-cost.util';
import {
  activeProjectCountByStaff,
  activeProjectsForStaff,
  listActiveStaffForWorkload,
  monthlyActualHoursByStaff,
  monthlyPlannedHoursByStaff,
  taskStatusCountsByStaff,
  type StaffTaskStatusCounts,
} from './staff-workload.pg.util';
import { implKpiRowsForMonth } from './staff-impl-kpi.pg.util';
import { backfillNullTaskSchedules, loadOpenBookedByStaff } from '../leads-contract/impl-task-schedule.pg.util';
import { bookedHoursOnWorkingDays, earliestFreeWorkingInstant } from '../leads-contract/impl-task-schedule.util';
import { businessCalendar, businessDayHours, startOfBusinessWindow } from '../leads-funnel/business-hours.util';
import {
  computeStaffWorkloadMetrics,
  parseWorkloadMonth,
  type WorkloadStatusCode,
  type WorkloadTaskThresholds,
} from './staff-workload.util';

const EMPTY_COUNTS: StaffTaskStatusCounts = {
  dang_lam: 0,
  cho_nhan: 0,
  cho_nghiem_thu: 0,
  can_sua: 0,
  hoan_thanh: 0,
  overdue: 0,
  open_count: 0,
};

@Injectable()
export class StaffWorkloadService {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl });
    }
    return this.pool;
  }

  /**
   * workload_status is the current open-task count (all active projects).
   * month filters planned_hours, actual_hours, and hoan_thanh only — never the status badge.
   * ?status= filters that open-task status (ranh/vua/ban/qua_tai).
   */
  async listWorkload(opts: {
    month?: string;
    roleId?: string;
    status?: WorkloadStatusCode;
    includeSalary: boolean;
  }) {
    const month = parseWorkloadMonth(opts.month);
    const cfg = await readImplConfig(this.db);
    const thresholds = taskThresholds(cfg);
    const staff = await listActiveStaffForWorkload(this.db, opts.roleId?.trim() || undefined);
    const [plannedMap, actualMap, countsMap, projectMap, ranhMap] = await Promise.all([
      monthlyPlannedHoursByStaff(this.db, month),
      monthlyActualHoursByStaff(this.db, month),
      taskStatusCountsByStaff(this.db, month),
      activeProjectCountByStaff(this.db),
      this.ranhByStaff(),
    ]);
    const freeNow = startOfBusinessWindow(new Date(), businessCalendar('marketing')).toISOString();
    const rows = staff.map((s) => {
      const planned = plannedMap.get(s.id) ?? 0;
      const actual = actualMap.get(s.id) ?? 0;
      const counts = countsMap.get(s.id) ?? { ...EMPTY_COUNTS };
      const metrics = computeStaffWorkloadMetrics(
        cfg.standard_monthly_hours,
        planned,
        actual,
        thresholds,
        counts.open_count,
      );
      const row: Record<string, unknown> = {
        staff_id: s.id,
        name: s.name,
        open_task_count: metrics.open_task_count,
        workload_status: metrics.workload_status,
        ranh_tu: ranhMap.get(s.id) ?? freeNow,
        role_id: s.quote_role_id,
        quote_role_id: s.quote_role_id,
        projects_count: projectMap.get(s.id) ?? 0,
        tasks: counts,
        overdue_count: counts.overdue,
        planned_hours: planned,
        actual_hours: actual,
        standard_monthly_hours: cfg.standard_monthly_hours,
        free_hours: metrics.free_hours,
        load_pct: metrics.load_pct,
      };
      if (opts.includeSalary) {
        const cost = realCostVndForRow(
          actual,
          s.monthly_salary_vnd,
          cfg.standard_monthly_hours,
          s.role_applied_hourly,
        );
        row.monthly_salary_vnd = s.monthly_salary_vnd;
        row.actual_cost_vnd = cost;
      }
      return row;
    });
    const filtered = opts.status ? rows.filter((r) => r.workload_status === opts.status) : rows;
    return { month, thresholds, rows: filtered };
  }

  async staffWorkloadDetail(staffId: number, month?: string, includeSalary = false) {
    await backfillNullTaskSchedules(this.db);
    const monthKey = parseWorkloadMonth(month);
    const cfg = await readImplConfig(this.db);
    const thresholds = taskThresholds(cfg);
    const [projects, taskRes, plannedMap, actualMap, countsMap, staffRow] = await Promise.all([
      activeProjectsForStaff(this.db, staffId),
      this.db.query(
        `SELECT t.id, t.title, t.status, t.deadline::text AS deadline,
                t.scheduled_start_at, t.scheduled_due_at, t.activated_at,
                COALESCE(t.planned_hours, 0)::float8 AS planned_hours,
                COALESCE(t.actual_hours, 0)::float8 AS actual_hours,
                pr.project_code,
                pr.lead_id,
                COALESCE(NULLIF(trim(l.full_name), ''), 'Lead #' || l.sqlite_lead_id::text) AS lead_name,
                (t.status NOT IN ('HUY', 'HOAN_THANH')
                  AND (
                    (t.scheduled_due_at IS NOT NULL AND t.scheduled_due_at < NOW())
                    OR (
                      t.scheduled_due_at IS NULL
                      AND t.deadline IS NOT NULL
                      AND t.deadline::date < (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                    )
                  )) AS overdue
           FROM crm_impl_tasks t
           JOIN crm_impl_projects pr ON pr.id = t.project_id
           LEFT JOIN crm_leads l ON l.sqlite_lead_id = pr.lead_id
          WHERE t.assignee_staff_id = $1
            AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
          ORDER BY t.deadline NULLS LAST, t.id`,
        [staffId],
      ),
      monthlyPlannedHoursByStaff(this.db, monthKey),
      monthlyActualHoursByStaff(this.db, monthKey),
      taskStatusCountsByStaff(this.db, monthKey),
      listActiveStaffForWorkload(this.db),
    ]);
    const monthPlanned = plannedMap.get(staffId) ?? 0;
    const monthActual = actualMap.get(staffId) ?? 0;
    const counts = countsMap.get(staffId) ?? { ...EMPTY_COUNTS };
    const metrics = computeStaffWorkloadMetrics(
      cfg.standard_monthly_hours,
      monthPlanned,
      monthActual,
      thresholds,
      counts.open_count,
    );
    const me = staffRow.find((s) => s.id === staffId);
    let salaryBlock: Record<string, unknown> = {};
    if (includeSalary && me) {
      salaryBlock = {
        monthly_salary_vnd: me.monthly_salary_vnd,
        actual_cost_vnd: realCostVndForRow(
          monthActual,
          me.monthly_salary_vnd,
          cfg.standard_monthly_hours,
          me.role_applied_hourly,
        ),
      };
    }
    const cal = businessCalendar('marketing');
    const booked = (await loadOpenBookedByStaff(this.db)).get(staffId) ?? [];
    const ranh = earliestFreeWorkingInstant(new Date(), booked, cal);
    return {
      month: monthKey,
      staff_id: staffId,
      open_task_count: metrics.open_task_count,
      workload_status: metrics.workload_status,
      ranh_tu: ranh.toISOString(),
      daily_capacity_hours: businessDayHours(cal),
      schedule_days: bookedHoursOnWorkingDays(new Date(), booked, 10, cal),
      month_planned_hours: monthPlanned,
      month_actual_hours: monthActual,
      projects,
      tasks: taskRes.rows.map((row) => ({
        id: Number(row.id),
        title: String(row.title ?? ''),
        project_code: row.project_code != null ? String(row.project_code) : null,
        lead_id: Number(row.lead_id),
        lead_name: String(row.lead_name ?? ''),
        status: String(row.status ?? ''),
        deadline: row.deadline != null ? String(row.deadline) : null,
        activated_at: row.activated_at != null ? new Date(row.activated_at as string | Date).toISOString() : null,
        scheduled_start_at: row.scheduled_start_at != null ? new Date(row.scheduled_start_at as string | Date).toISOString() : null,
        scheduled_due_at: row.scheduled_due_at != null ? new Date(row.scheduled_due_at as string | Date).toISOString() : null,
        planned_hours: Number(row.planned_hours) || 0,
        actual_hours: Number(row.actual_hours) || 0,
        overdue: Boolean(row.overdue),
      })),
      ...salaryBlock,
    };
  }

  /**
   * Picker status is the same current open-task count as the board.
   * Draft plan hours are not open tasks and do not change the badge.
   * planned_hours / actual_hours are this month (deadline in month / logs in month).
   */
  async assigneeCandidates(
    roleId: string,
    _excludeVersionId: number | null,
    _hoursThisPlanByStaff: Map<number, number>,
  ) {
    const month = parseWorkloadMonth();
    const cfg = await readImplConfig(this.db);
    const staff = await listActiveStaffForWorkload(this.db, roleId);
    const thresholds = taskThresholds(cfg);
    const [plannedMap, actualMap, countsMap, ranhMap] = await Promise.all([
      monthlyPlannedHoursByStaff(this.db, month),
      monthlyActualHoursByStaff(this.db, month),
      taskStatusCountsByStaff(this.db, month),
      this.ranhByStaff(),
    ]);
    const freeNow = startOfBusinessWindow(new Date(), businessCalendar('marketing')).toISOString();
    const out = [];
    for (const row of staff) {
      const staffId = row.id;
      const planned = plannedMap.get(staffId) ?? 0;
      const actual = actualMap.get(staffId) ?? 0;
      const counts = countsMap.get(staffId) ?? { ...EMPTY_COUNTS };
      const metrics = computeStaffWorkloadMetrics(
        cfg.standard_monthly_hours,
        planned,
        actual,
        thresholds,
        counts.open_count,
      );
      const projects = await activeProjectsForStaff(this.db, staffId);
      out.push({
        staff_id: staffId,
        name: row.name,
        open_task_count: metrics.open_task_count,
        workload_status: metrics.workload_status,
        ranh_tu: ranhMap.get(staffId) ?? freeNow,
        overload: metrics.overload,
        planned_hours: planned,
        actual_hours: actual,
        free_hours: metrics.free_hours,
        load_pct: metrics.load_pct,
        active_projects: projects.map((p) => ({
          project_code: p.project_code,
          lead_name: p.lead_name,
        })),
      });
    }
    return out;
  }

  async listImplKpi(month?: string, staffId?: number) {
    const monthKey = parseWorkloadMonth(month);
    const rows = await implKpiRowsForMonth(this.db, monthKey, staffId);
    return { month: monthKey, rows };
  }

  private async ranhByStaff(): Promise<Map<number, string>> {
    const now = new Date();
    await backfillNullTaskSchedules(this.db, now);
    const booked = await loadOpenBookedByStaff(this.db);
    const cal = businessCalendar('marketing');
    const map = new Map<number, string>();
    for (const [staffId, intervals] of booked) {
      map.set(staffId, earliestFreeWorkingInstant(now, intervals, cal).toISOString());
    }
    return map;
  }
}

function taskThresholds(cfg: {
  workload_free_max_tasks: number;
  workload_medium_max_tasks: number;
  workload_busy_max_tasks: number;
}): WorkloadTaskThresholds {
  return {
    free_max_tasks: cfg.workload_free_max_tasks,
    medium_max_tasks: cfg.workload_medium_max_tasks,
    busy_max_tasks: cfg.workload_busy_max_tasks,
  };
}
