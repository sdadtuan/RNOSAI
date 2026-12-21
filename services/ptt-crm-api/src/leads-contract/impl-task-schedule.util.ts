/**
 * Task scheduling composed only from the existing business-hours calendar
 * (businessCalendar('marketing'): Asia/Saigon, default 08:30–18:30, Mon–Fri, 10h).
 *
 * Planned hours of 0 or null occupy a zero-duration slot: scheduled_due_at equals
 * scheduled_start_at and the slot does not block the next task.
 * A later job can pin the earliest start with QueueTask.notBefore (predecessor finish).
 * This module does not implement dependencies.
 */
import { endOfDeadlineDaySaigon } from './impl-task.util';
import {
  addBusinessHours,
  businessCalendar,
  businessDayHours,
  ictDate,
  ictParts,
  isWorkingDay,
  startOfBusinessWindow,
  type BusinessCalendar,
} from '../leads-funnel/business-hours.util';

export const SCHEDULE_OPEN_STATUSES = ['CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA'] as const;

export const DUE_EARLY_WARNING = 'Hạn sớm hơn năng lực lịch';

export type BookedInterval = { start: Date; end: Date };

export type QueueTask = {
  id: string;
  assigneeId: number | null;
  plannedHours: number | null;
  sortOrder: number;
  /** Leader hạn. When set, scheduled_due_at is this instant and is not replaced. */
  overrideDue?: Date | null;
  /**
   * Earliest start pin. Activation leaves this empty.
   * Backfill passes activated_at. A later dependency can pass the predecessor finish.
   */
  notBefore?: Date | null;
};

export type ScheduledPlacement = {
  id: string;
  start: Date;
  due: Date;
  deadlineYmd: string;
  overridden: boolean;
  warning: string | null;
};

function marketingCal(cal?: BusinessCalendar): BusinessCalendar {
  return cal ?? businessCalendar('marketing');
}

function finiteHours(plannedHours: number | null | undefined): number {
  const hours = Number(plannedHours);
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  return hours;
}

function laterDate(floor: Date, pin: Date | null | undefined): Date {
  if (!pin || Number.isNaN(pin.getTime())) return floor;
  return pin.getTime() > floor.getTime() ? pin : floor;
}

export function saigonYmd(at: Date): string {
  const parts = ictParts(at);
  return `${parts.year}-${String(parts.month + 1).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** Shift end on a Saigon calendar date. Date-only leader hạn uses this instant. */
export function endOfBusinessOnYmd(ymd: string | null | undefined, cal?: BusinessCalendar): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd ?? '').trim());
  if (!match) return null;
  const calendar = marketingCal(cal);
  return ictDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]), calendar.endMin);
}

/**
 * Snap `start` onto the working window and add planned hours.
 * 0 or null hours: due equals the snapped start.
 */
export function scheduleFromStart(
  start: Date,
  plannedHours: number | null | undefined,
  cal?: BusinessCalendar,
): { start: Date; due: Date } {
  const calendar = marketingCal(cal);
  const snapped = startOfBusinessWindow(start, calendar);
  const hours = finiteHours(plannedHours);
  if (hours <= 0) return { start: snapped, due: snapped };
  return { start: snapped, due: addBusinessHours(snapped, hours, calendar) };
}

/** Earliest working instant at or after `notBefore` that is outside booked [start, end) intervals. */
export function earliestFreeWorkingInstant(notBefore: Date, booked: BookedInterval[], cal?: BusinessCalendar): Date {
  const calendar = marketingCal(cal);
  let cursor = startOfBusinessWindow(notBefore, calendar);
  const blocks = booked
    .filter((interval) => interval.end.getTime() > interval.start.getTime())
    .map((interval) => ({ start: interval.start.getTime(), end: interval.end.getTime() }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const block of blocks) {
    const last = merged[merged.length - 1];
    if (!last || block.start > last.end) merged.push({ start: block.start, end: block.end });
    else last.end = Math.max(last.end, block.end);
  }
  for (const block of merged) {
    if (block.end <= cursor.getTime()) continue;
    if (block.start > cursor.getTime()) break;
    cursor = startOfBusinessWindow(new Date(block.end), calendar);
  }
  return cursor;
}

/**
 * Place tasks in sort order. Same assignee: each starts when the previous scheduled due ends.
 * An override keeps that due. The next task starts at the override when it is earlier than the
 * hour-based finish (the editor warns; it does not block). A later override holds the slot.
 */
export function placeTaskQueue(
  floor: Date,
  existingByAssignee: Map<number, BookedInterval[]>,
  tasks: QueueTask[],
  cal?: BusinessCalendar,
): ScheduledPlacement[] {
  const calendar = marketingCal(cal);
  const queues = new Map<number, BookedInterval[]>();
  for (const [staffId, list] of existingByAssignee) queues.set(staffId, [...list]);
  const ordered = [...tasks].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const out: ScheduledPlacement[] = [];
  for (const task of ordered) {
    const booked = task.assigneeId != null ? (queues.get(task.assigneeId) ?? []) : [];
    const taskFloor = laterDate(floor, task.notBefore);
    const natural = scheduleFromStart(earliestFreeWorkingInstant(taskFloor, booked, calendar), task.plannedHours, calendar);
    let due = natural.due;
    let overridden = false;
    let warning: string | null = null;
    const override = task.overrideDue;
    if (override && !Number.isNaN(override.getTime())) {
      overridden = true;
      due = override;
      if (due.getTime() < natural.due.getTime()) warning = DUE_EARLY_WARNING;
    }
    if (task.assigneeId != null && due.getTime() > natural.start.getTime()) {
      const list = queues.get(task.assigneeId) ?? [];
      list.push({ start: natural.start, end: due });
      queues.set(task.assigneeId, list);
    }
    out.push({
      id: task.id,
      start: natural.start,
      due,
      deadlineYmd: saigonYmd(due),
      overridden,
      warning,
    });
  }
  return out;
}

export function resolveHan(scheduledDue: string | Date | null | undefined, deadlineYmd: string | null | undefined): Date | null {
  if (scheduledDue instanceof Date && !Number.isNaN(scheduledDue.getTime())) return scheduledDue;
  if (typeof scheduledDue === 'string' && scheduledDue.trim()) {
    const parsed = new Date(scheduledDue);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return endOfDeadlineDaySaigon(deadlineYmd ?? null);
}

export function isScheduleOverdue(
  now: Date,
  status: string,
  scheduledDue: string | Date | null | undefined,
  deadlineYmd: string | null | undefined,
): boolean {
  if (status === 'HOAN_THANH' || status === 'HUY') return false;
  const han = resolveHan(scheduledDue, deadlineYmd);
  if (!han) return false;
  return now.getTime() > han.getTime();
}

function addOneDay(parts: { year: number; month: number; day: number }): { year: number; month: number; day: number } {
  const next = new Date(Date.UTC(parts.year, parts.month, parts.day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth(), day: next.getUTCDate() };
}

function ymdOf(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${String(parts.month + 1).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** Next working dates starting from the business window that contains `from` (default 10). */
export function upcomingWorkingYmds(from: Date, count = 10, cal?: BusinessCalendar): string[] {
  const calendar = marketingCal(cal);
  const snapped = startOfBusinessWindow(from, calendar);
  const first = ictParts(snapped);
  const out: string[] = [];
  let cursor = { year: first.year, month: first.month, day: first.day };
  for (let i = 0; i < count + 400 && out.length < count; i += 1) {
    if (isWorkingDay(cursor, calendar)) out.push(ymdOf(cursor));
    cursor = addOneDay(cursor);
  }
  return out;
}

/** Hours of booked intervals that fall inside each coming working day, versus that day's shift length. */
export function bookedHoursOnWorkingDays(
  from: Date,
  intervals: BookedInterval[],
  dayCount = 10,
  cal?: BusinessCalendar,
): Array<{ date: string; booked_hours: number; capacity_hours: number }> {
  const calendar = marketingCal(cal);
  const capacity = businessDayHours(calendar);
  return upcomingWorkingYmds(from, dayCount, calendar).map((ymd) => {
    const [year, month, day] = ymd.split('-').map(Number);
    const dayStart = ictDate(year, month - 1, day, calendar.startMin);
    const dayEnd = ictDate(year, month - 1, day, calendar.endMin);
    let minutes = 0;
    for (const interval of intervals) {
      const fromMs = Math.max(interval.start.getTime(), dayStart.getTime());
      const toMs = Math.min(interval.end.getTime(), dayEnd.getTime());
      if (toMs > fromMs) minutes += (toMs - fromMs) / 60000;
    }
    return {
      date: ymd,
      booked_hours: Math.round((minutes / 60) * 100) / 100,
      capacity_hours: capacity,
    };
  });
}
