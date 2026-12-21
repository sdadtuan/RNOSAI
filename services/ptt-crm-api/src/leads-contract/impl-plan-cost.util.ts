export type ImplPlanCostRow = {
  row_id?: number;
  planned_hours: number | null;
  assignee_staff_id: number | null;
  monthly_salary_vnd?: number | null;
  role_applied_hourly?: number | null;
  real_cost_vnd?: number;
};

export type ImplPlanCostSummary = {
  total_cost_vnd: number;
  quote_sell_total_vnd: number;
  expected_margin_vnd: number;
  expected_margin_pct: number;
  rows?: Array<ImplPlanCostRow & { real_cost_vnd: number }>;
};

export function realCostVndForRow(
  plannedHours: number,
  monthlySalaryVnd: number | null | undefined,
  standardMonthlyHours: number,
  roleAppliedHourly: number | null | undefined,
): number {
  const hours = Number(plannedHours);
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  const salary = Number(monthlySalaryVnd ?? 0);
  if (Number.isFinite(salary) && salary > 0 && standardMonthlyHours > 0) {
    const hourly = salary / standardMonthlyHours;
    return Math.round(hours * hourly);
  }
  const applied = Number(roleAppliedHourly ?? 0);
  if (Number.isFinite(applied) && applied > 0) {
    return Math.round(hours * applied);
  }
  return 0;
}

export function calcImplPlanCostSummary(
  rows: ImplPlanCostRow[],
  quoteSellTotalVnd: number,
  standardMonthlyHours: number,
): ImplPlanCostSummary {
  const detailed = rows.map((row) => {
    const real_cost_vnd = realCostVndForRow(
      Number(row.planned_hours ?? 0),
      row.monthly_salary_vnd,
      standardMonthlyHours,
      row.role_applied_hourly,
    );
    return { ...row, real_cost_vnd };
  });
  const total_cost_vnd = detailed.reduce((sum, r) => sum + r.real_cost_vnd, 0);
  const sell = Math.round(quoteSellTotalVnd);
  const expected_margin_vnd = sell - total_cost_vnd;
  const expected_margin_pct = sell > 0 ? Math.round((expected_margin_vnd / sell) * 1_000_000) / 1_000_000 : 0;
  return {
    total_cost_vnd,
    quote_sell_total_vnd: sell,
    expected_margin_vnd,
    expected_margin_pct,
    rows: detailed,
  };
}

export { assigneeCapacityFreeHours as freeHoursRemaining } from '../crm-staff/staff-workload.util';

export function stripCostFromPlanPayload<T extends Record<string, unknown>>(payload: T): T {
  const { cost, cost_summary, ...rest } = payload as T & {
    cost?: unknown;
    cost_summary?: unknown;
  };
  void cost;
  void cost_summary;
  const stripped = rest as T & { rows?: unknown[] };
  if (Array.isArray(stripped.rows)) {
    stripped.rows = stripped.rows.map((row) => {
      if (!row || typeof row !== 'object') return row;
      const { real_cost_vnd, monthly_salary_vnd, role_applied_hourly, hourly_vnd, ...r } = row as Record<
        string,
        unknown
      >;
      void real_cost_vnd;
      void monthly_salary_vnd;
      void role_applied_hourly;
      void hourly_vnd;
      return r;
    });
  }
  return stripped as T;
}