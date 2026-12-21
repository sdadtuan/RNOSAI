import type { ImplPlanRowRow } from './impl-plan-pg.repository';
import { endOfBusinessOnYmd } from './impl-task-schedule.util';
import { implTaskSourceKey, newAcceptDueOnReassign, type ImplTaskStatus } from './impl-task.util';

export type TaskSyncExisting = {
  id: number;
  status: ImplTaskStatus;
  source_key: string;
  assignee_staff_id: number | null;
  deadline: string | null;
  planned_hours: number | null;
  acceptance_criteria: string | null;
  notes: string | null;
  title: string;
  qty: number;
  role_id: string | null;
  group_code: string | null;
  item_code: string | null;
  plan_row_id: number | null;
  scheduled_due_at?: string | null;
  completed_at?: string | null;
  due_overridden?: boolean;
  predecessor_task_ids?: number[];
};

function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const left = new Date(a).getTime();
  const right = new Date(b).getTime();
  if (Number.isNaN(left) || Number.isNaN(right)) return a === b;
  return left === right;
}

export function planRowToSourceKey(row: ImplPlanRowRow): string {
  return implTaskSourceKey(row.group_code, row.item_code, row.sort_order);
}

export function taskNeedsFieldUpdate(task: TaskSyncExisting, row: ImplPlanRowRow): boolean {
  const deadline = row.deadline ?? null;
  const ph = row.planned_hours ?? null;
  return (
    (task.assignee_staff_id ?? null) !== (row.assignee_staff_id ?? null) ||
    (task.deadline ?? null) !== deadline ||
    Number(task.planned_hours ?? 0) !== Number(ph ?? 0) ||
    String(task.acceptance_criteria ?? '') !== String(row.acceptance_criteria ?? '') ||
    String(task.notes ?? '') !== String(row.notes ?? '') ||
    String(task.title ?? '') !== String(row.title ?? '') ||
    Number(task.qty ?? 0) !== Number(row.qty ?? 0) ||
    String(task.role_id ?? '') !== String(row.role_id ?? '') ||
    (Boolean(row.due_locked) && !sameInstant(task.scheduled_due_at, row.deadline_at))
  );
}

export function shouldRescheduleTask(task: TaskSyncExisting, row: ImplPlanRowRow): boolean {
  if ((task.assignee_staff_id ?? null) !== (row.assignee_staff_id ?? null)) return true;
  if (Number(task.planned_hours ?? 0) !== Number(row.planned_hours ?? 0)) return true;
  if ((task.deadline ?? null) !== (row.deadline ?? null)) return true;
  if (Boolean(row.due_locked) && !sameInstant(task.scheduled_due_at, row.deadline_at)) return true;
  return false;
}

/**
 * null = compute start and due from planned hours.
 * A Date keeps that hạn (explicit lock, a changed plan date, or an existing override).
 */
export function overrideDueForSync(task: TaskSyncExisting, row: ImplPlanRowRow): Date | null {
  if (row.due_locked && row.deadline_at) {
    const due = new Date(row.deadline_at);
    if (!Number.isNaN(due.getTime())) return due;
  }
  const deadlineChanged = (task.deadline ?? null) !== (row.deadline ?? null);
  if (deadlineChanged && row.deadline) return endOfBusinessOnYmd(row.deadline);
  if (task.due_overridden && task.scheduled_due_at && !deadlineChanged) {
    const due = new Date(task.scheduled_due_at);
    if (!Number.isNaN(due.getTime())) return due;
  }
  return null;
}

export function assigneeChanged(task: TaskSyncExisting, row: ImplPlanRowRow): boolean {
  return (task.assignee_staff_id ?? null) !== (row.assignee_staff_id ?? null);
}

export function statusAfterAssigneeChange(now: Date): { status: ImplTaskStatus; accept_due_at: Date } {
  return { status: 'CHO_NHAN', accept_due_at: newAcceptDueOnReassign(now) };
}

export function removedSourceKeys(activeKeys: Set<string>, existing: TaskSyncExisting[]): TaskSyncExisting[] {
  return existing.filter((t) => t.status !== 'HUY' && t.status !== 'HOAN_THANH' && !activeKeys.has(t.source_key));
}

export function newRowsForInsert(
  existing: TaskSyncExisting[],
  approvedRows: ImplPlanRowRow[],
): ImplPlanRowRow[] {
  const have = new Set(existing.map((t) => t.source_key));
  return approvedRows.filter((r) => !have.has(planRowToSourceKey(r)));
}