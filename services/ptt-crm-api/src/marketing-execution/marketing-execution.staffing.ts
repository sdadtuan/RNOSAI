import { workPlanTaskSourceKey } from '../marketing-plans/marketing-plan-impl-tasks.util';
import type { MxItemKind } from './marketing-execution.util';

export const MP_STAFF_LABEL = 'Từ Marketing Plan';

export const ITEM_ASSIGNEE_PATCH_ERROR =
  'Giao nhân sự trong Marketing Plan hoặc gửi đề xuất thay đổi.';

export const ITEM_DUE_PATCH_ERROR =
  'Hạn lấy từ Marketing Plan. Gửi đề xuất thay đổi nếu cần điều chỉnh.';

export const TASK_PLAN_PATCH_ERROR =
  'Nhân sự và hạn lấy từ Marketing Plan. Gửi đề xuất thay đổi nếu cần điều chỉnh.';

const TASK_LOCKED_KEYS = ['assignee_staff_id', 'assignee_name', 'deadline', 'due_at', 'scheduled_due_at'];

export type StaffSourceKind = 'task' | 'item_code' | 'title' | 'group' | 'none';

export type StaffTaskRef = {
  id: number;
  item_code?: string | null;
  title?: string | null;
  group_code?: string | null;
  group_name?: string | null;
  assignee_staff_id?: number | null;
  assignee_name?: string | null;
  deadline?: string | null;
};

export type StaffItemRef = {
  kind: MxItemKind | string;
  code?: string | null;
  title?: string | null;
  group_code?: string | null;
  task_id?: number | null;
};

export type GroupPerson = { staff_id: number; name: string };

export type ItemStaffing = {
  assignee_staff_id: number | null;
  assignee_name: string;
  source_kind: StaffSourceKind;
  source_label: string;
  fallback: boolean;
  task_id: number | null;
  deadline: string | null;
  due_locked: boolean;
  /** More than one person on the service group. Empty when a single assignee is known or nobody is assigned. */
  group_people: GroupPerson[];
};

function clean(value: unknown): string {
  return String(value ?? '').trim();
}

function none(): ItemStaffing {
  return {
    assignee_staff_id: null,
    assignee_name: '',
    source_kind: 'none',
    source_label: '',
    fallback: true,
    task_id: null,
    deadline: null,
    due_locked: false,
    group_people: [],
  };
}

function fromTask(task: StaffTaskRef, source_kind: StaffSourceKind): ItemStaffing {
  const id = task.assignee_staff_id != null && Number(task.assignee_staff_id) > 0 ? Number(task.assignee_staff_id) : null;
  return {
    assignee_staff_id: id,
    assignee_name: id ? clean(task.assignee_name) : '',
    source_kind,
    source_label: id ? MP_STAFF_LABEL : '',
    fallback: !id,
    task_id: task.id,
    deadline: clean(task.deadline) || null,
    due_locked: true,
    group_people: [],
  };
}

/** Distinct assignees, stable by staff id. Unassigned tasks are skipped. */
function assignedPeople(tasks: StaffTaskRef[]): GroupPerson[] {
  const byId = new Map<number, string>();
  for (const task of tasks) {
    const id = task.assignee_staff_id != null && Number(task.assignee_staff_id) > 0 ? Number(task.assignee_staff_id) : 0;
    if (!id) continue;
    const name = clean(task.assignee_name);
    const prev = byId.get(id);
    if (prev == null || (!prev && name)) byId.set(id, name);
  }
  return [...byId.entries()]
    .map(([staff_id, name]) => ({ staff_id, name }))
    .sort((a, b) => a.staff_id - b.staff_id || a.name.localeCompare(b.name, 'vi'));
}

/** Several people share the group. No single assignee is chosen. */
function fromGroupPeople(people: GroupPerson[]): ItemStaffing {
  const names = people.map((p) => p.name).filter(Boolean).join(', ');
  return {
    assignee_staff_id: null,
    assignee_name: '',
    source_kind: 'group',
    source_label: names ? `Nhóm phụ trách: ${names} — ${MP_STAFF_LABEL}` : MP_STAFF_LABEL,
    fallback: true,
    task_id: null,
    deadline: null,
    due_locked: false,
    group_people: people,
  };
}

function sharedPerson(tasks: StaffTaskRef[]): { id: number; name: string } | null {
  if (!tasks.length) return null;
  let id: number | null = null;
  let name = '';
  for (const task of tasks) {
    const next = task.assignee_staff_id != null && Number(task.assignee_staff_id) > 0 ? Number(task.assignee_staff_id) : null;
    if (!next) return null;
    if (id == null) {
      id = next;
      name = clean(task.assignee_name);
    } else if (id !== next) return null;
    else if (!name) name = clean(task.assignee_name);
  }
  return id == null ? null : { id, name };
}

/** A non-unique pool may still share one person. Different people are not guessed (null = unresolved). */
function fromPool(pool: StaffTaskRef[], source_kind: StaffSourceKind): ItemStaffing | null {
  if (!pool.length) return null;
  if (pool.length === 1) return fromTask(pool[0], source_kind);
  const shared = sharedPerson(pool);
  if (!shared) return null;
  return {
    assignee_staff_id: shared.id,
    assignee_name: shared.name,
    source_kind,
    source_label: MP_STAFF_LABEL,
    fallback: false,
    task_id: null,
    deadline: null,
    due_locked: true,
    group_people: [],
  };
}

function inServiceGroup(kind: string, task: StaffTaskRef): boolean {
  const code = clean(task.group_code).toUpperCase();
  const name = clean(task.group_name).toLowerCase();
  if (kind === 'content') return code === 'CS';
  if (kind === 'ads') return code === 'ADS';
  if (kind === 'crm') return code === 'CRM';
  if (kind === 'media') {
    return code === 'VID' || code === 'MEDIA' || name.includes('video') || name.includes('sản xuất media');
  }
  return false;
}

function codePool(item: StaffItemRef, tasks: StaffTaskRef[]): StaffTaskRef[] {
  const code = clean(item.code);
  if (!code) return [];
  const exact = tasks.filter((t) => clean(t.item_code) === code);
  if (exact.length) return exact;
  const folded = code.toLowerCase();
  return tasks.filter((t) => clean(t.item_code).toLowerCase() === folded);
}

function titlePool(item: StaffItemRef, tasks: StaffTaskRef[]): StaffTaskRef[] {
  const title = clean(item.title);
  if (!title) return [];
  const exact = tasks.filter((t) => clean(t.title) === title);
  if (exact.length) return exact;
  const folded = title.toLowerCase();
  return tasks.filter((t) => clean(t.title).toLowerCase() === folded);
}

/**
 * Read-time assignee for a content / media / ads / CRM row.
 * Stored item assignees are not an input and must not be used.
 */
export function resolveItemStaffing(item: StaffItemRef, tasks: StaffTaskRef[]): ItemStaffing {
  const taskId = item.task_id != null && Number(item.task_id) > 0 ? Number(item.task_id) : null;
  if (taskId) {
    const hit = tasks.find((t) => t.id === taskId);
    if (hit) return fromTask(hit, 'task');
  }
  const codes = codePool(item, tasks);
  let unresolvedPool = false;
  if (codes.length) {
    const byCode = fromPool(codes, 'item_code');
    if (byCode) return byCode;
    unresolvedPool = true;
  } else {
    const titles = titlePool(item, tasks);
    if (titles.length) {
      const byTitle = fromPool(titles, 'title');
      if (byTitle) return byTitle;
      unresolvedPool = true;
    }
  }
  const group = tasks.filter((t) => inServiceGroup(String(item.kind), t));
  if (!group.length) return none();
  const people = assignedPeople(group);
  if (people.length > 1) return fromGroupPeople(people);
  if (unresolvedPool) return none();
  const shared = sharedPerson(group);
  if (!shared) return none();
  if (group.length === 1) return fromTask(group[0], 'group');
  return {
    assignee_staff_id: shared.id,
    assignee_name: shared.name,
    source_kind: 'group',
    source_label: MP_STAFF_LABEL,
    fallback: false,
    task_id: null,
    deadline: null,
    due_locked: true,
    group_people: [],
  };
}

export function applyItemStaffing<T extends StaffItemRef>(
  item: T,
  tasks: StaffTaskRef[],
): T & { staffing: ItemStaffing; assignee_staff_id: number | null; assignee_name: string } {
  const staffing = resolveItemStaffing(item, tasks);
  return {
    ...item,
    staffing,
    assignee_staff_id: staffing.fallback ? null : staffing.assignee_staff_id,
    assignee_name: staffing.fallback ? '' : staffing.assignee_name,
  };
}

export function teamStaffIds(
  tasks: Array<{ assignee_staff_id?: number | null }>,
  items: Array<{ staffing?: ItemStaffing | null; assignee_staff_id?: number | null }>,
): number[] {
  const ids = new Set<number>();
  for (const task of tasks) {
    const id = Number(task.assignee_staff_id);
    if (id > 0) ids.add(id);
  }
  for (const item of items) {
    const staffing = item.staffing;
    const id = staffing && !staffing.fallback ? Number(staffing.assignee_staff_id) : 0;
    if (id > 0) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

export function itemAssigneePatchError(body: Record<string, unknown>): string | null {
  if ('assignee_staff_id' in body || 'assignee_name' in body) return ITEM_ASSIGNEE_PATCH_ERROR;
  return null;
}

export function itemDuePatchError(tiedToPlan: boolean): string | null {
  return tiedToPlan ? ITEM_DUE_PATCH_ERROR : null;
}

export function taskPlanPatchError(body: Record<string, unknown>): string | null {
  if (TASK_LOCKED_KEYS.some((key) => key in body)) return TASK_PLAN_PATCH_ERROR;
  return null;
}

/** New execution rows do not accept a client-picked person. Inheritance happens on read. */
export function assigneeForNewItem(_body: Record<string, unknown>): null {
  return null;
}

export function workPlanSeedIsPending(
  planId: number,
  item: { uid?: unknown; id?: unknown },
  existing: ReadonlySet<string> | readonly string[],
): boolean {
  const uid = String(item.uid ?? item.id ?? '').trim();
  if (!uid) return true;
  const key = workPlanTaskSourceKey(planId, uid);
  if (existing instanceof Set) return !existing.has(key);
  return !Array.isArray(existing) || !existing.includes(key);
}
