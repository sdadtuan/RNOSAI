/**
 * Default staffing proposal + plan schedule preview (t502).
 * Suggestions are not persisted; scheduling reuses impl-task-schedule + t499 deps.
 *
 * Multi-person rows: planned hours split evenly across N slots (see splitHoursAcrossSlots).
 * One assignee per DB row; extra slots are proposal-only until Leader applies (first slot).
 */
import { businessCalendar, startOfBusinessWindow, type BusinessCalendar } from '../leads-funnel/business-hours.util';
import { placeTasksRespectingPredecessors, type DependentQueueTask } from './impl-task-deps.util';
import { type BookedInterval } from './impl-task-schedule.util';

export type PlanProposalStaff = {
  staff_id: number;
  name: string;
  open_task_count: number;
  workload_status: string;
  ranh_tu: string;
};

export type PlanProposalRowSource = {
  key: string;
  row_id?: number | null;
  sort_order: number;
  title: string;
  role_id: string | null;
  item_code?: string | null;
  qty: number;
  planned_hours: number;
  assignee_staff_id: number | null;
  due_locked?: boolean;
  deadline_at?: string | null;
  predecessor_keys?: string[];
};

export type PlanProposalSlot = {
  slot_index: number;
  staff_id: number;
  name: string;
  open_task_count: number;
  workload_status: string;
  ranh_tu: string;
  slot_hours: number;
};

export type PlanProposalComputedRow = {
  key: string;
  row_id?: number | null;
  role_id: string | null;
  people_count: number;
  planned_hours: number;
  suggested_slots: PlanProposalSlot[];
  scheduled_start_at: string | null;
  scheduled_due_at: string | null;
  schedule_warning: string | null;
  capacity_warning: boolean;
};

export type PlanProposalRolePeople = {
  role_id: string;
  role_label: string;
  /** Distinct confirmed or suggested staff for this role. */
  count: number;
  /** Slots with no candidate (each counts as one needed person). */
  unassigned_count: number;
};

export type PlanProposalSummary = {
  task_count: number;
  /** Distinct staff across roles plus empty slots without candidates. */
  people_total: number;
  people_by_role: PlanProposalRolePeople[];
  planned_start_at: string | null;
  planned_end_at: string | null;
};

/** People count from quote/library qty; cap 8; default 1. */
export function planRowPeopleCount(qty: number, libraryDefaultQty?: number | null): number {
  const lib =
    libraryDefaultQty != null && Number.isFinite(Number(libraryDefaultQty)) && Number(libraryDefaultQty) > 0
      ? Math.round(Number(libraryDefaultQty))
      : null;
  if (lib != null && lib > 1) return Math.min(8, lib);
  const q = Number(qty);
  if (Number.isFinite(q) && q >= 1 && q <= 5 && Math.abs(q - Math.round(q)) < 0.01) {
    return Math.min(8, Math.max(1, Math.round(q)));
  }
  return 1;
}

/** Split total planned hours evenly across N parallel slots. */
export function splitHoursAcrossSlots(totalHours: number, slotCount: number): number[] {
  const n = Math.max(1, slotCount);
  const total = Math.max(0, Number(totalHours) || 0);
  if (total <= 0) return Array.from({ length: n }, () => 0);
  const each = total / n;
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const part = Math.round(each * 100) / 100;
    out.push(part);
    sum += part;
  }
  out.push(Math.round((total - sum) * 100) / 100);
  return out;
}

export function rankProposalStaff(list: PlanProposalStaff[]): PlanProposalStaff[] {
  return [...list].sort((a, b) => {
    if (a.open_task_count !== b.open_task_count) return a.open_task_count - b.open_task_count;
    const ar = new Date(a.ranh_tu).getTime();
    const br = new Date(b.ranh_tu).getTime();
    if (ar !== br) return ar - br;
    return a.name.localeCompare(b.name, 'vi');
  });
}

export function suggestSlotsForRow(
  peopleCount: number,
  candidates: PlanProposalStaff[],
  simulatedRanh: Map<number, Date>,
): PlanProposalStaff[] {
  const withRanh = candidates.map((c) => ({
    ...c,
    ranh_tu: (simulatedRanh.get(c.staff_id) ?? new Date(c.ranh_tu)).toISOString(),
  }));
  const ranked = rankProposalStaff(withRanh);
  const used = new Set<number>();
  const picks: PlanProposalStaff[] = [];
  for (let i = 0; i < peopleCount; i++) {
    const pick = ranked.find((c) => !used.has(c.staff_id));
    if (!pick) break;
    used.add(pick.staff_id);
    picks.push(pick);
  }
  return picks;
}

function mergeBooked(
  target: Map<number, BookedInterval[]>,
  staffId: number,
  start: Date,
  end: Date,
): void {
  if (end.getTime() <= start.getTime()) return;
  const list = target.get(staffId) ?? [];
  list.push({ start, end });
  target.set(staffId, list);
}

function resolveRole(row: PlanProposalRowSource, libraryRoleByCode?: Map<string, string>): string | null {
  if (row.role_id) return row.role_id;
  if (row.item_code && libraryRoleByCode?.get(row.item_code)) return libraryRoleByCode.get(row.item_code) ?? null;
  return null;
}

export type PlanProposalBuildInput = {
  rows: PlanProposalRowSource[];
  candidatesByRole: Map<string, PlanProposalStaff[]>;
  baseRanhByStaff: Map<number, Date>;
  existingByAssignee: Map<number, BookedInterval[]>;
  roleLabels: Map<string, string>;
  libraryStaffQtyByCode?: Map<string, number>;
  libraryRoleByCode?: Map<string, string>;
  floor?: Date;
  cal?: BusinessCalendar;
};

export type PlanProposalScheduling = {
  cal: BusinessCalendar;
  floor: Date;
  ordered: PlanProposalRowSource[];
  suggestionByKey: Map<string, { peopleCount: number; role: string | null; slots: PlanProposalSlot[] }>;
  queueTasks: DependentQueueTask[];
  placed: ReturnType<typeof placeTasksRespectingPredecessors>;
  placedByKey: Map<string, ReturnType<typeof placeTasksRespectingPredecessors>>;
};

/** Shared scheduling core used by the plan screen and schedule export. */
export function runPlanProposalScheduling(input: PlanProposalBuildInput): PlanProposalScheduling {
  const cal = input.cal ?? businessCalendar('marketing');
  const floor = input.floor ?? startOfBusinessWindow(new Date(), cal);
  const simulatedRanh = new Map<number, Date>(input.baseRanhByStaff);

  const ordered = [...input.rows].sort((a, b) => a.sort_order - b.sort_order || a.key.localeCompare(b.key));
  const suggestionByKey = new Map<string, { peopleCount: number; role: string | null; slots: PlanProposalSlot[] }>();

  for (const row of ordered) {
    const libQty = row.item_code ? input.libraryStaffQtyByCode?.get(row.item_code) : undefined;
    const peopleCount = planRowPeopleCount(row.qty, libQty);
    const role = resolveRole(row, input.libraryRoleByCode);
    const candidates = role ? input.candidatesByRole.get(role) ?? [] : [];
    const picks = suggestSlotsForRow(peopleCount, candidates, simulatedRanh);
    const hourParts = splitHoursAcrossSlots(row.planned_hours, Math.max(peopleCount, picks.length));
    const slots: PlanProposalSlot[] = picks.map((staff, idx) => ({
      slot_index: idx,
      staff_id: staff.staff_id,
      name: staff.name,
      open_task_count: staff.open_task_count,
      workload_status: staff.workload_status,
      ranh_tu: (simulatedRanh.get(staff.staff_id) ?? new Date(staff.ranh_tu)).toISOString(),
      slot_hours: hourParts[idx] ?? hourParts[0] ?? row.planned_hours,
    }));
    suggestionByKey.set(row.key, { peopleCount, role, slots });
  }

  const mergedExisting = new Map<number, BookedInterval[]>();
  for (const [staffId, list] of input.existingByAssignee) mergedExisting.set(staffId, [...list]);

  const queueTasks: DependentQueueTask[] = [];
  for (const row of ordered) {
    const meta = suggestionByKey.get(row.key);
    const assignee = row.assignee_staff_id ?? meta?.slots[0]?.staff_id ?? null;
    if (assignee == null && !(meta?.slots.length ?? 0)) {
      queueTasks.push({
        id: row.key,
        assigneeId: null,
        plannedHours: row.planned_hours,
        sortOrder: row.sort_order,
        predecessorIds: row.predecessor_keys ?? [],
      });
      continue;
    }
    let overrideDue: Date | null = null;
    if (row.due_locked && row.deadline_at) {
      const d = new Date(row.deadline_at);
      if (!Number.isNaN(d.getTime())) overrideDue = d;
    }
    const staffIds =
      row.assignee_staff_id != null
        ? [row.assignee_staff_id]
        : (meta?.slots ?? []).map((s) => s.staff_id);
    const hours =
      staffIds.length > 1 ? splitHoursAcrossSlots(row.planned_hours, staffIds.length) : [row.planned_hours];
    if (staffIds.length <= 1) {
      queueTasks.push({
        id: row.key,
        assigneeId: staffIds[0] ?? assignee,
        plannedHours: row.planned_hours,
        sortOrder: row.sort_order,
        overrideDue,
        predecessorIds: row.predecessor_keys ?? [],
      });
    } else {
      staffIds.forEach((staffId, idx) => {
        queueTasks.push({
          id: `${row.key}#${idx}`,
          assigneeId: staffId,
          plannedHours: hours[idx] ?? hours[0],
          sortOrder: row.sort_order,
          overrideDue: idx === 0 ? overrideDue : undefined,
          predecessorIds: row.predecessor_keys ?? [],
        });
      });
    }
  }

  const placed = placeTasksRespectingPredecessors(floor, mergedExisting, queueTasks, cal);
  const placedByKey = new Map<string, typeof placed>();
  for (const slot of placed) {
    const base = slot.id.includes('#') ? slot.id.split('#')[0]! : slot.id;
    const list = placedByKey.get(base) ?? [];
    list.push(slot);
    placedByKey.set(base, list);
  }

  return { cal, floor, ordered, suggestionByKey, queueTasks, placed, placedByKey };
}

export function buildPlanProposal(input: PlanProposalBuildInput): { rows: PlanProposalComputedRow[]; summary: PlanProposalSummary } {
  const { cal, ordered, suggestionByKey, placed, placedByKey } = runPlanProposalScheduling(input);
  const mergedExisting = new Map<number, BookedInterval[]>();
  for (const [staffId, list] of input.existingByAssignee) mergedExisting.set(staffId, [...list]);
  const simulatedRanh = new Map<number, Date>(input.baseRanhByStaff);

  const outRows: PlanProposalComputedRow[] = [];
  for (const row of ordered) {
    const meta = suggestionByKey.get(row.key);
    const parts = placedByKey.get(row.key) ?? [];
    if (!parts.length) {
      outRows.push({
        key: row.key,
        row_id: row.row_id,
        role_id: meta?.role ?? null,
        people_count: meta?.peopleCount ?? 1,
        planned_hours: row.planned_hours,
        suggested_slots: meta?.slots ?? [],
        scheduled_start_at: null,
        scheduled_due_at: null,
        schedule_warning: null,
        capacity_warning: false,
      });
      continue;
    }
    const start = parts.reduce((min, p) => (p.start.getTime() < min.getTime() ? p.start : min), parts[0].start);
    const due = parts.reduce((max, p) => (p.due.getTime() > max.getTime() ? p.due : max), parts[0].due);
    const warning = parts.find((p) => p.warning)?.warning ?? null;
    for (const slot of meta?.slots ?? []) {
      mergeBooked(mergedExisting, slot.staff_id, start, due);
      const prev = simulatedRanh.get(slot.staff_id);
      if (!prev || due.getTime() > prev.getTime()) simulatedRanh.set(slot.staff_id, due);
    }
    outRows.push({
      key: row.key,
      row_id: row.row_id,
      role_id: meta?.role ?? null,
      people_count: meta?.peopleCount ?? 1,
      planned_hours: row.planned_hours,
      suggested_slots: meta?.slots ?? [],
      scheduled_start_at: start.toISOString(),
      scheduled_due_at: due.toISOString(),
      schedule_warning: warning,
      capacity_warning: Boolean(warning),
    });
  }

  let projectStart: Date | null = null;
  let projectEnd: Date | null = null;
  for (const row of outRows) {
    if (row.scheduled_start_at) {
      const s = new Date(row.scheduled_start_at);
      if (!projectStart || s.getTime() < projectStart.getTime()) projectStart = s;
    }
    if (row.scheduled_due_at) {
      const d = new Date(row.scheduled_due_at);
      if (!projectEnd || d.getTime() > projectEnd.getTime()) projectEnd = d;
    }
  }

  const staffByRole = new Map<string, Set<number>>();
  const unassignedByRole = new Map<string, number>();
  const allStaff = new Set<number>();
  let unassignedTotal = 0;

  for (const row of ordered) {
    const meta = suggestionByKey.get(row.key);
    const role = meta?.role;
    if (!role) continue;

    if (row.assignee_staff_id != null) {
      const set = staffByRole.get(role) ?? new Set<number>();
      set.add(row.assignee_staff_id);
      staffByRole.set(role, set);
      allStaff.add(row.assignee_staff_id);
      continue;
    }

    const peopleCount = meta?.peopleCount ?? 1;
    const slots = meta?.slots ?? [];
    const set = staffByRole.get(role) ?? new Set<number>();
    for (const slot of slots) {
      set.add(slot.staff_id);
      allStaff.add(slot.staff_id);
    }
    staffByRole.set(role, set);

    const empty = Math.max(0, peopleCount - slots.length);
    if (empty > 0) {
      unassignedByRole.set(role, (unassignedByRole.get(role) ?? 0) + empty);
      unassignedTotal += empty;
    }
  }

  const people_by_role: PlanProposalRolePeople[] = [...staffByRole.entries()]
    .map(([role_id, staffIds]) => ({
      role_id,
      role_label: input.roleLabels.get(role_id) ?? role_id,
      count: staffIds.size,
      unassigned_count: unassignedByRole.get(role_id) ?? 0,
    }))
    .sort((a, b) => a.role_label.localeCompare(b.role_label, 'vi'));

  return {
    rows: outRows,
    summary: {
      task_count: ordered.length,
      people_total: allStaff.size + unassignedTotal,
      people_by_role,
      planned_start_at: projectStart?.toISOString() ?? null,
      planned_end_at: projectEnd?.toISOString() ?? null,
    },
  };
}

export function planHasUnassigned(rows: Array<{ assignee_staff_id?: number | null }>): boolean {
  return rows.some((r) => !r.assignee_staff_id);
}