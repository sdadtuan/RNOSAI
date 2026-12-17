/**
 * Plan/task predecessor links and nộp evidence checks.
 * Scheduling still uses placeTaskQueue; this module only supplies the earliest-start pin.
 * Waiting is a display flag. The stored status stays CHO_NHAN, so t497 open-task counts include it.
 */
import { businessCalendar, startOfBusinessWindow, type BusinessCalendar } from '../leads-funnel/business-hours.util';
import {
  placeTaskQueue,
  resolveHan,
  type BookedInterval,
  type QueueTask,
  type ScheduledPlacement,
} from './impl-task-schedule.util';

const HTTP_URL = /^https?:\/\/\S+$/i;

export class ImplSubmitEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImplSubmitEvidenceError';
  }
}

export function parseIdList(value: unknown): number[] {
  if (Array.isArray(value)) {
    return value.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0);
  }
  if (typeof value === 'string') {
    const inner = value.trim().replace(/^\{/, '').replace(/\}$/, '');
    if (!inner) return [];
    return inner
      .split(',')
      .map((item) => Number(item.trim()))
      .filter((item) => Number.isInteger(item) && item > 0);
  }
  return [];
}

export function assertSubmitEvidence(input: {
  evidence_note?: unknown;
  evidence_links?: unknown;
  attachments?: Array<{ data_base64?: string | null; url?: string | null }> | null;
}): { note: string; links: string[] } {
  const note = String(input.evidence_note ?? '').trim();
  if (!note) throw new ImplSubmitEvidenceError('Vui lòng nhập mô tả.');
  const fromList = Array.isArray(input.evidence_links) ? input.evidence_links : [];
  const links = new Set<string>();
  for (const value of fromList) {
    const link = String(value ?? '').trim();
    if (HTTP_URL.test(link)) links.add(link.slice(0, 2000));
  }
  const files = (input.attachments ?? []).filter((item) => String(item?.data_base64 ?? '').trim().length > 0);
  for (const item of input.attachments ?? []) {
    const link = String(item?.url ?? '').trim();
    if (HTTP_URL.test(link)) links.add(link.slice(0, 2000));
  }
  if (files.length < 1 && links.size < 1) {
    throw new ImplSubmitEvidenceError('Cần ít nhất 1 file hoặc 1 link.');
  }
  return { note: note.slice(0, 4000), links: [...links] };
}

/** True when any node depends on itself or a cycle exists. Unknown ids are ignored. */
export function hasDependencyCycle(nodes: Array<{ id: string; preds: string[] }>): boolean {
  const ids = new Set(nodes.map((node) => node.id));
  const adj = new Map<string, string[]>();
  for (const node of nodes) {
    for (const pred of node.preds) {
      if (pred === node.id) return true;
    }
    adj.set(
      node.id,
      [...new Set(node.preds.filter((pred) => ids.has(pred) && pred !== node.id))],
    );
  }
  const color = new Map<string, number>();
  const visit = (id: string): boolean => {
    const state = color.get(id) ?? 0;
    if (state === 1) return true;
    if (state === 2) return false;
    color.set(id, 1);
    for (const pred of adj.get(id) ?? []) {
      if (visit(pred)) return true;
    }
    color.set(id, 2);
    return false;
  };
  for (const id of ids) {
    if (visit(id)) return true;
  }
  return false;
}

export function planRowsHaveDependencyCycle(rows: Array<{ predecessor_indexes?: number[] | null }>): boolean {
  return hasDependencyCycle(
    rows.map((row, index) => ({
      id: String(index),
      preds: (Array.isArray(row.predecessor_indexes) ? row.predecessor_indexes : []).map((value) => String(value)),
    })),
  );
}

/** Predecessors first. Leftover cyclic ids are appended by sort order. */
export function dependencyTopoIds(nodes: Array<{ id: string; preds: string[]; sortOrder?: number }>): string[] {
  const ids = new Set(nodes.map((node) => node.id));
  const remaining = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();
  const rank = new Map<string, number>();
  for (const node of nodes) {
    rank.set(node.id, node.sortOrder ?? 0);
    const preds = new Set(node.preds.filter((pred) => ids.has(pred) && pred !== node.id));
    remaining.set(node.id, preds);
    for (const pred of preds) {
      const list = dependents.get(pred) ?? [];
      list.push(node.id);
      dependents.set(pred, list);
    }
  }
  const compare = (a: string, b: string) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0) || a.localeCompare(b);
  const ready = nodes
    .filter((node) => (remaining.get(node.id)?.size ?? 0) === 0)
    .map((node) => node.id);
  const queued = new Set(ready);
  const out: string[] = [];
  while (ready.length) {
    ready.sort(compare);
    const id = ready.shift() as string;
    out.push(id);
    for (const child of dependents.get(id) ?? []) {
      remaining.get(child)?.delete(id);
      if ((remaining.get(child)?.size ?? 1) === 0 && !queued.has(child)) {
        queued.add(child);
        ready.push(child);
      }
    }
  }
  if (out.length < nodes.length) {
    out.push(...nodes.map((node) => node.id).filter((id) => !out.includes(id)).sort(compare));
  }
  return out;
}

/** CHO_NHAN with a predecessor that is not HOAN_THANH. Stored status is unchanged. */
export function taskIsWaiting(status: string, predecessorStatuses: string[]): boolean {
  if (status !== 'CHO_NHAN' || predecessorStatuses.length === 0) return false;
  return predecessorStatuses.some((item) => item !== 'HOAN_THANH');
}

export type PredRiskInput = {
  status: string;
  dueAt: Date | null;
  completedAt: Date | null;
};

/** Overdue predecessor, or a predecessor finish/due later than this task's scheduled start. */
export function taskHasLateRisk(now: Date, dependentStart: Date | null, preds: PredRiskInput[]): boolean {
  for (const pred of preds) {
    const open = pred.status !== 'HOAN_THANH' && pred.status !== 'HUY';
    if (open && pred.dueAt && now.getTime() > pred.dueAt.getTime()) return true;
    const finish = pred.status === 'HOAN_THANH' && pred.completedAt ? pred.completedAt : pred.dueAt;
    if (dependentStart && finish && finish.getTime() > dependentStart.getTime()) return true;
  }
  return false;
}

/**
 * New start when a predecessor finishes and this task is not accepted yet.
 * Null means leave scheduled_start_at alone. Callers must not change the due.
 */
export function shiftedStartAfterPredecessor(
  currentStart: Date | null,
  predecessorFinish: Date,
  cal?: BusinessCalendar,
): Date | null {
  if (Number.isNaN(predecessorFinish.getTime())) return null;
  if (currentStart && !Number.isNaN(currentStart.getTime()) && currentStart.getTime() >= predecessorFinish.getTime()) {
    return null;
  }
  return startOfBusinessWindow(predecessorFinish, cal ?? businessCalendar('marketing'));
}

export type DependentQueueTask = QueueTask & { predecessorIds?: string[] };

/**
 * Earliest start is the later of the assignee queue and the latest predecessor finish.
 * In-batch predecessors contribute their placed due. Already-finished work is passed as notBefore.
 */
export function placeTasksRespectingPredecessors(
  floor: Date,
  existingByAssignee: Map<number, BookedInterval[]>,
  tasks: DependentQueueTask[],
  cal?: BusinessCalendar,
): ScheduledPlacement[] {
  const calendar = cal ?? businessCalendar('marketing');
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const order = dependencyTopoIds(
    tasks.map((task) => ({
      id: task.id,
      preds: task.predecessorIds ?? [],
      sortOrder: task.sortOrder,
    })),
  );
  const queues = new Map<number, BookedInterval[]>();
  for (const [staffId, list] of existingByAssignee) {
    queues.set(
      staffId,
      list.map((interval) => ({ start: interval.start, end: interval.end })),
    );
  }
  const placedDue = new Map<string, Date>();
  const out: ScheduledPlacement[] = [];
  for (const id of order) {
    const task = byId.get(id);
    if (!task) continue;
    let pin = task.notBefore ?? null;
    for (const predId of task.predecessorIds ?? []) {
      const due = placedDue.get(predId);
      if (due && (!pin || due.getTime() > pin.getTime())) pin = due;
    }
    const [slot] = placeTaskQueue(floor, queues, [{ ...task, notBefore: pin, sortOrder: 0 }], calendar);
    if (!slot) continue;
    if (task.assigneeId != null && slot.due.getTime() > slot.start.getTime()) {
      const list = queues.get(task.assigneeId) ?? [];
      list.push({ start: slot.start, end: slot.due });
      queues.set(task.assigneeId, list);
    }
    placedDue.set(id, slot.due);
    out.push(slot);
  }
  return out;
}

export function predecessorTaskIdsForRow(
  rowId: number,
  predecessorRowIds: number[],
  rowIdToTaskId: Map<number, number>,
): number[] {
  const self = rowIdToTaskId.get(rowId) ?? null;
  const out: number[] = [];
  for (const predRowId of predecessorRowIds) {
    const taskId = rowIdToTaskId.get(predRowId);
    if (taskId == null || taskId === self || out.includes(taskId)) continue;
    out.push(taskId);
  }
  return out;
}

export function dependencyView(
  now: Date,
  task: {
    status: string;
    scheduled_start_at: string | null;
    scheduled_due_at?: string | null;
    deadline: string | null;
    predecessor_task_ids: number[];
  },
  byId: Map<
    number,
    {
      status: string;
      scheduled_due_at: string | null;
      deadline: string | null;
      completed_at: string | null;
    }
  >,
): { waiting: boolean; late_risk: boolean } {
  const ids = task.predecessor_task_ids ?? [];
  const statuses = ids.map((id) => byId.get(id)?.status ?? 'MISSING');
  const start = task.scheduled_start_at ? new Date(task.scheduled_start_at) : null;
  const preds = ids.map((id) => {
    const pred = byId.get(id);
    const completed = pred?.completed_at ? new Date(pred.completed_at) : null;
    return {
      status: pred?.status ?? 'MISSING',
      dueAt: pred ? resolveHan(pred.scheduled_due_at, pred.deadline) : null,
      completedAt: completed && !Number.isNaN(completed.getTime()) ? completed : null,
    };
  });
  return {
    waiting: taskIsWaiting(task.status, statuses),
    late_risk: taskHasLateRisk(now, start && !Number.isNaN(start.getTime()) ? start : null, preds),
  };
}
