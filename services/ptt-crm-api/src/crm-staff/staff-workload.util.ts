export type WorkloadStatusCode = 'ranh' | 'vua' | 'ban' | 'qua_tai';

/** Live open tasks. HOAN_THANH and HUY are closed and do not count. */
export const OPEN_IMPL_TASK_STATUSES = ['CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA'] as const;

export const OPEN_IMPL_TASK_STATUS_SQL = `('${OPEN_IMPL_TASK_STATUSES.join("', '")}')`;

export type WorkloadTaskThresholds = {
  free_max_tasks: number;
  medium_max_tasks: number;
  busy_max_tasks: number;
};

export const DEFAULT_WORKLOAD_TASK_THRESHOLDS: WorkloadTaskThresholds = {
  free_max_tasks: 2,
  medium_max_tasks: 4,
  busy_max_tasks: 6,
};

export class WorkloadThresholdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkloadThresholdError';
  }
}

export function isOpenImplTaskStatus(status: string): boolean {
  return (OPEN_IMPL_TASK_STATUSES as readonly string[]).includes(status);
}

/** Sum of the four open statuses. Completed and cancelled counts are ignored. */
export function openTaskCountFromParts(counts: {
  cho_nhan?: number;
  dang_lam?: number;
  cho_nghiem_thu?: number;
  can_sua?: number;
  hoan_thanh?: number;
  huy?: number;
}): number {
  return (
    (Number(counts.cho_nhan) || 0) +
    (Number(counts.dang_lam) || 0) +
    (Number(counts.cho_nghiem_thu) || 0) +
    (Number(counts.can_sua) || 0)
  );
}

/**
 * Inclusive bands. Defaults: 0–2 Rảnh, 3–4 Vừa, 5–6 Bận, ≥7 Quá tải.
 * Hours never enter this function.
 */
export function workloadStatusFromOpenTasks(count: number, thresholds: WorkloadTaskThresholds): WorkloadStatusCode {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const freeMax = Number(thresholds.free_max_tasks);
  const mediumMax = Number(thresholds.medium_max_tasks);
  const busyMax = Number(thresholds.busy_max_tasks);
  if (n <= freeMax) return 'ranh';
  if (n <= mediumMax) return 'vua';
  if (n <= busyMax) return 'ban';
  return 'qua_tai';
}

function readTaskMax(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new WorkloadThresholdError('Ngưỡng việc phải là số nguyên ≥ 0.');
  }
  return n;
}

/** 0 ≤ free_max ≤ medium_max ≤ busy_max, integers. */
export function resolveWorkloadTaskThresholds(
  patch: {
    free_max_tasks?: number;
    medium_max_tasks?: number;
    busy_max_tasks?: number;
  },
  current: WorkloadTaskThresholds,
): WorkloadTaskThresholds {
  const free_max_tasks = readTaskMax(patch.free_max_tasks, current.free_max_tasks);
  const medium_max_tasks = readTaskMax(patch.medium_max_tasks, current.medium_max_tasks);
  const busy_max_tasks = readTaskMax(patch.busy_max_tasks, current.busy_max_tasks);
  if (free_max_tasks > medium_max_tasks || medium_max_tasks > busy_max_tasks) {
    throw new WorkloadThresholdError('Ngưỡng việc không hợp lệ: cần 0 ≤ Rảnh ≤ Vừa ≤ Bận.');
  }
  return { free_max_tasks, medium_max_tasks, busy_max_tasks };
}

export function monthlyFreeHours(standardMonthlyHours: number, plannedHours: number, actualHours: number): number {
  const std = Number(standardMonthlyHours);
  const committed = Math.max(Number(plannedHours) || 0, Number(actualHours) || 0);
  const free = std - committed;
  return Math.round(Math.max(0, free) * 100) / 100;
}

export function loadPctFromPlanned(plannedHours: number, standardMonthlyHours: number): number {
  const std = Number(standardMonthlyHours);
  if (!Number.isFinite(std) || std <= 0) return 0;
  const planned = Number(plannedHours) || 0;
  return Math.round((planned / std) * 10_000) / 100;
}

export function assigneeCapacityFreeHours(
  standardMonthlyHours: number,
  committedElsewhere: number,
  hoursThisPlan: number,
): { free_hours: number; overload: boolean } {
  const std = Number(standardMonthlyHours);
  const committed = Number(committedElsewhere) || 0;
  const thisPlan = Number(hoursThisPlan) || 0;
  const raw = std - committed - thisPlan;
  const free_hours = Math.round(Math.max(0, raw) * 100) / 100;
  return { free_hours, overload: raw < 0 };
}

/**
 * Board and assignee picker share this result.
 * workload_status is the current open-task count only.
 * planned/actual hours and load_pct stay for time tracking and do not set the badge.
 * Month scope belongs to the hour arguments, not to openTaskCount.
 */
export function computeStaffWorkloadMetrics(
  standardMonthlyHours: number,
  monthlyPlannedHours: number,
  monthlyActualHours: number,
  thresholds: WorkloadTaskThresholds,
  openTaskCount: number,
): {
  open_task_count: number;
  workload_status: WorkloadStatusCode;
  load_pct: number;
  free_hours: number;
  overload: boolean;
} {
  const planned = Number(monthlyPlannedHours) || 0;
  const actual = Number(monthlyActualHours) || 0;
  const std = Number(standardMonthlyHours);
  const open_task_count = Math.max(0, Math.floor(Number(openTaskCount) || 0));
  const workload_status = workloadStatusFromOpenTasks(open_task_count, thresholds);
  const load_pct = loadPctFromPlanned(planned, std);
  const free_hours = monthlyFreeHours(std, planned, actual);
  return {
    open_task_count,
    workload_status,
    load_pct,
    free_hours,
    overload: workload_status === 'qua_tai',
  };
}

export function pctOrNull(numerator: number, denominator: number): number | null {
  const d = Number(denominator);
  if (!Number.isFinite(d) || d <= 0) return null;
  const n = Number(numerator) || 0;
  return Math.round((n / d) * 10_000) / 100;
}

export function parseWorkloadMonth(raw?: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(String(raw ?? '').trim());
  if (m) return `${m[1]}-${m[2]}`;
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
  });
  const parts = fmt.formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value ?? String(now.getFullYear());
  const mo = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${y}-${mo}`;
}
