import { addBusinessHours, addBusinessMinutes, acceptDueAt, businessCalendar, type BusinessCalendar } from '../leads-funnel/business-hours.util';

export const IMPL_TASK_STATUSES = [
  'CHO_NHAN',
  'DANG_THUC_HIEN',
  'CHO_NGHIEM_THU',
  'CAN_SUA',
  'HOAN_THANH',
  'HUY',
] as const;

export type ImplTaskStatus = (typeof IMPL_TASK_STATUSES)[number];

export const IMPL_TASK_ACCEPT_MINUTES = 15;
export const IMPL_TASK_ACTIVATION_SLA_HOURS = 1;
export const IMPL_TASK_REVIEW_SLA_HOURS = 2;

const SAIGON_OFFSET_MS = 7 * 60 * 60 * 1000;

export function implTaskSourceKey(groupCode: string | null, itemCode: string | null, sortOrder: number): string {
  const g = String(groupCode ?? '').trim();
  const i = String(itemCode ?? '').trim();
  const s = Number(sortOrder) || 0;
  if (i) return `${g}|${i}|${s}`;
  return `${g}|__custom__|${s}`;
}

export function taskAcceptDueAt(from: Date, cal: BusinessCalendar = businessCalendar('marketing')): Date {
  return acceptDueAt(from, IMPL_TASK_ACCEPT_MINUTES, cal);
}

export function taskActivationDueAt(from: Date, cal: BusinessCalendar = businessCalendar('marketing')): Date {
  return addBusinessHours(from, IMPL_TASK_ACTIVATION_SLA_HOURS, cal);
}

export function taskReviewDueAt(from: Date, cal: BusinessCalendar = businessCalendar('marketing')): Date {
  return addBusinessHours(from, IMPL_TASK_REVIEW_SLA_HOURS, cal);
}

export function endOfDeadlineDaySaigon(deadlineYmd: string | null): Date | null {
  if (!deadlineYmd) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(deadlineYmd).trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  return new Date(Date.UTC(y, mo, d, 23, 59, 59, 999) - SAIGON_OFFSET_MS);
}

/** Prefer the scheduled instant when it is present; otherwise the end of the deadline date. */
export function isOnTimeVsDeadline(
  submittedAt: Date,
  deadlineYmd: string | null,
  scheduledDueAt?: string | Date | null,
): boolean | null {
  if (scheduledDueAt instanceof Date && !Number.isNaN(scheduledDueAt.getTime())) {
    return submittedAt.getTime() <= scheduledDueAt.getTime();
  }
  if (typeof scheduledDueAt === 'string' && scheduledDueAt.trim()) {
    const due = new Date(scheduledDueAt);
    if (!Number.isNaN(due.getTime())) return submittedAt.getTime() <= due.getTime();
  }
  const end = endOfDeadlineDaySaigon(deadlineYmd);
  if (!end) return null;
  return submittedAt.getTime() <= end.getTime();
}

export function mayAcceptTask(status: string): boolean {
  return status === 'CHO_NHAN';
}

export function mayLogProgress(status: string): boolean {
  return status === 'DANG_THUC_HIEN' || status === 'CAN_SUA';
}

export function maySubmitDeliverable(status: string): boolean {
  return status === 'DANG_THUC_HIEN' || status === 'CAN_SUA';
}

export function mayReviewTask(status: string): boolean {
  return status === 'CHO_NGHIEM_THU';
}

export function resolveActivationDueIso(
  storedDue: string | null,
  approvalReviewedAt: string | null,
  cal: BusinessCalendar = businessCalendar('marketing'),
): string | null {
  if (storedDue) return storedDue;
  if (!approvalReviewedAt) return null;
  const anchor = new Date(approvalReviewedAt);
  if (Number.isNaN(anchor.getTime())) return null;
  return taskActivationDueAt(anchor, cal).toISOString();
}

export function activationSlaApprovalAnchor(
  firstBaselineApprovedReviewedAt: string | null,
  effectiveApprovedReviewedAt: string | null,
): string | null {
  return firstBaselineApprovedReviewedAt ?? effectiveApprovedReviewedAt;
}

export function slaActivationIndicator(
  now: Date,
  dueAt: string | null,
  activatedAt: string | null,
): { state: 'n/a' | 'on_time' | 'late' | 'pending' | 'overdue'; due_at: string | null } {
  if (!dueAt) return { state: 'n/a', due_at: null };
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return { state: 'n/a', due_at: dueAt };
  if (activatedAt) {
    const act = new Date(activatedAt);
    if (Number.isNaN(act.getTime())) return { state: 'n/a', due_at: dueAt };
    return { state: act.getTime() <= due.getTime() ? 'on_time' : 'late', due_at: dueAt };
  }
  return { state: now.getTime() > due.getTime() ? 'overdue' : 'pending', due_at: dueAt };
}

export function acceptOverdue(now: Date, status: string, acceptDueAtIso: string | null, acceptedAt: string | null): boolean {
  if (status === 'HUY' || status === 'HOAN_THANH') return false;
  if (acceptedAt) {
    const due = acceptDueAtIso ? new Date(acceptDueAtIso) : null;
    const acc = new Date(acceptedAt);
    if (!due || Number.isNaN(due.getTime()) || Number.isNaN(acc.getTime())) return false;
    return acc.getTime() > due.getTime();
  }
  if (status !== 'CHO_NHAN' || !acceptDueAtIso) return false;
  const due = new Date(acceptDueAtIso);
  return !Number.isNaN(due.getTime()) && now.getTime() > due.getTime();
}

export function reviewOverdue(now: Date, reviewStatus: string, reviewDueAt: string | null): boolean {
  if (reviewStatus !== 'pending' || !reviewDueAt) return false;
  const due = new Date(reviewDueAt);
  return !Number.isNaN(due.getTime()) && now.getTime() > due.getTime();
}

/** Recompute accept_due when assignee changes during CR sync. */
export function newAcceptDueOnReassign(from: Date, cal?: BusinessCalendar): Date {
  return taskAcceptDueAt(from, cal);
}

export function addBusinessMinutesForTests(from: Date, minutes: number, cal?: BusinessCalendar): Date {
  return addBusinessMinutes(from, minutes, cal ?? businessCalendar('marketing'));
}

export class ImplTaskHoursError extends Error {
  constructor(message = 'Vui lòng nhập số giờ đã làm.') {
    super(message);
    this.name = 'ImplTaskHoursError';
  }
}

/** Nộp requires a positive number of hours worked. */
export function requireWorkedHours(raw: unknown): number {
  const hours = typeof raw === 'string' && raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new ImplTaskHoursError('Vui lòng nhập số giờ đã làm.');
  }
  return hours;
}

/** Hour logs are stored against the task assignee, then the actor. */
export function hoursLogStaffId(
  assigneeStaffId: number | null | undefined,
  actorStaffId: number | null | undefined,
): number | null {
  if (assigneeStaffId != null && Number(assigneeStaffId) > 0) return Number(assigneeStaffId);
  if (actorStaffId != null && Number(actorStaffId) > 0) return Number(actorStaffId);
  return null;
}