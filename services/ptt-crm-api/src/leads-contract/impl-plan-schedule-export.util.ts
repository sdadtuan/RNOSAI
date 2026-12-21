import {
  businessCalendar,
  businessDayHours,
  businessDaysLabel,
  formatClockMinutes,
  ictDate,
  ictParts,
  isWorkingDay,
  type BusinessCalendar,
} from '../leads-funnel/business-hours.util';
import {
  runPlanProposalScheduling,
  type PlanProposalBuildInput,
  type PlanProposalSummary,
} from './impl-plan-proposal.util';

const VN_WEEKDAY = ['Chủ nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function clockLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

export function formatScheduleDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return '';
  const at = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const p = ictParts(at);
  return `${pad2(p.day)}/${pad2(p.month + 1)}/${p.year} ${clockLabel(p.minutes)}`;
}

export function formatWorkingDayLabel(ymd: string, cal?: BusinessCalendar): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return ymd;
  const at = ictDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0);
  const wd = ictParts(at).weekday;
  const [y, m, d] = [match[1], match[2], match[3]];
  return `${VN_WEEKDAY[wd] ?? ''}, ${d}/${m}/${y}`;
}

export function formatWorkingHoursRange(cal?: BusinessCalendar): string {
  const calendar = cal ?? businessCalendar('marketing');
  return `${businessDaysLabel(calendar.days)} ${formatClockMinutes(calendar.startMin)}–${formatClockMinutes(calendar.endMin)}`;
}

export function formatImplServiceGroup(code: string | null | undefined, name?: string | null): string {
  const raw = (code ?? '').trim();
  const named = (name ?? '').trim();
  const key = raw.toUpperCase();
  if (key === 'BI' || key === 'CS' || key === 'SEO' || key === 'DSH') return key;
  if (!raw && !named) return 'Khác';
  if (key === 'OTHER' || key === 'KHAC' || key === 'KHÁC' || named.toUpperCase() === 'KHÁC') return 'Khác';
  if (named && !/^[A-Z0-9_]+$/.test(named)) return named;
  if (raw && !raw.includes('_') && raw.length <= 12) return key;
  return named || 'Khác';
}

export type ScheduleExportRowMeta = {
  key: string;
  item_code: string | null;
  title: string;
  group_code: string | null;
  group_name: string | null;
  planned_hours: number;
  assignee_staff_id: number | null;
  predecessor_codes: string[];
};

export type ScheduleWorkPlacement = {
  placementId: string;
  rowKey: string;
  itemCode: string;
  taskTitle: string;
  serviceLabel: string;
  assigneeName: string;
  assigneeSuggested: boolean;
  plannedHours: number;
  start: Date;
  due: Date;
};

export type WorkDaySlice = {
  ymd: string;
  dayLabel: string;
  fromTime: string;
  toTime: string;
  hours: number;
  cumulativeTaskPct: number;
};

export type DailyScheduleBlock = {
  ymd: string;
  dayLabel: string;
  lines: Array<{
    person: string;
    taskCode: string;
    taskTitle: string;
    fromTime: string;
    toTime: string;
    hours: number;
    cumulativeTaskPct: number;
    taskFinishesToday: boolean;
  }>;
  dayHours: number;
  cumulativeProjectPct: number;
};

function addCalendarDay(parts: { year: number; month: number; day: number }): {
  year: number;
  month: number;
  day: number;
} {
  const next = new Date(Date.UTC(parts.year, parts.month, parts.day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth(), day: next.getUTCDate() };
}

function ymdOf(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${String(parts.month + 1).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** Split a scheduled work interval into per-working-day segments (aligned with business-hours.util). */
export function sliceWorkAcrossWorkingDays(
  start: Date,
  end: Date,
  totalHours: number,
  cal?: BusinessCalendar,
): WorkDaySlice[] {
  const calendar = cal ?? businessCalendar('marketing');
  if (end.getTime() <= start.getTime() || totalHours <= 0) return [];
  const totalPlannedMin = Math.round(totalHours * 60);
  if (totalPlannedMin <= 0) return [];

  const segments: Array<{
    ymd: string;
    fromTime: string;
    toTime: string;
    availMin: number;
  }> = [];
  const ymds = collectWorkingDaysForGantt(start, end, calendar);
  for (const ymd of ymds) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    if (!match) continue;
    const dayStart = ictDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]), calendar.startMin);
    const dayEnd = ictDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]), calendar.endMin);
    const fromMs = Math.max(start.getTime(), dayStart.getTime());
    const toMs = Math.min(end.getTime(), dayEnd.getTime());
    if (toMs <= fromMs) continue;
    const fromP = ictParts(new Date(fromMs));
    const toP = ictParts(new Date(toMs));
    const availMin = Math.floor((toMs - fromMs) / 60000);
    if (availMin <= 0) continue;
    segments.push({
      ymd,
      fromTime: clockLabel(fromP.minutes),
      toTime: clockLabel(toP.minutes),
      availMin,
    });
  }
  if (!segments.length) return [];

  const totalAvail = segments.reduce((sum, seg) => sum + seg.availMin, 0);
  const slices: WorkDaySlice[] = [];
  let allocatedMin = 0;
  let remainingMin = totalPlannedMin;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    let minutes: number;
    if (i === segments.length - 1) {
      minutes = remainingMin;
    } else if (totalAvail > 0) {
      minutes = Math.floor((totalPlannedMin * seg.availMin) / totalAvail);
      remainingMin -= minutes;
    } else {
      minutes = 0;
    }
    allocatedMin += minutes;
    const isLast = i === segments.length - 1;
    const cumulativeTaskPct = isLast ? 100 : Math.round((allocatedMin / totalPlannedMin) * 100);
    slices.push({
      ymd: seg.ymd,
      dayLabel: formatWorkingDayLabel(seg.ymd, calendar),
      fromTime: seg.fromTime,
      toTime: seg.toTime,
      hours: minutes / 60,
      cumulativeTaskPct,
    });
  }
  return slices;
}

export function buildScheduleWorkPlacements(
  scheduling: ReturnType<typeof runPlanProposalScheduling>,
  rowMetaByKey: Map<string, ScheduleExportRowMeta>,
  nameByStaffId: Map<number, string>,
): ScheduleWorkPlacement[] {
  const queueById = new Map(scheduling.queueTasks.map((task) => [task.id, task]));
  const out: ScheduleWorkPlacement[] = [];
  for (const slot of scheduling.placed) {
    const task = queueById.get(slot.id);
    const rowKey = slot.id.includes('#') ? slot.id.split('#')[0]! : slot.id;
    const meta = rowMetaByKey.get(rowKey);
    const suggestion = scheduling.suggestionByKey.get(rowKey);
    const rowSource = scheduling.ordered.find((row) => row.key === rowKey);
    if (!meta || !rowSource) continue;
    const slotIdx = slot.id.includes('#') ? Number(slot.id.split('#')[1]) : 0;
    const assigneeId = task?.assigneeId ?? null;
    const confirmed = rowSource.assignee_staff_id;
    let assigneeName = 'Chưa có người';
    let suggested = false;
    if (confirmed != null) {
      assigneeName = nameByStaffId.get(confirmed) ?? 'Chưa có người';
    } else if (assigneeId != null) {
      const fromSlot = suggestion?.slots[slotIdx];
      assigneeName = fromSlot?.name ?? nameByStaffId.get(assigneeId) ?? 'Chưa có người';
      suggested = true;
    }
    const hours = Number(task?.plannedHours ?? rowSource.planned_hours) || 0;
    out.push({
      placementId: slot.id,
      rowKey,
      itemCode: meta.item_code?.trim() || '—',
      taskTitle: meta.title,
      serviceLabel: formatImplServiceGroup(meta.group_code, meta.group_name),
      assigneeName,
      assigneeSuggested: suggested,
      plannedHours: hours,
      start: slot.start,
      due: slot.due,
    });
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime() || a.placementId.localeCompare(b.placementId));
}

export function buildDailyScheduleBlocks(
  placements: ScheduleWorkPlacement[],
  projectStart: Date | null,
  projectEnd: Date | null,
  totalProjectHours: number,
  cal?: BusinessCalendar,
): DailyScheduleBlock[] {
  const calendar = cal ?? businessCalendar('marketing');
  if (!projectStart || !projectEnd) return [];
  const byDay = new Map<string, DailyScheduleBlock['lines']>();
  for (const item of placements) {
    const slices = sliceWorkAcrossWorkingDays(item.start, item.due, item.plannedHours, calendar);
    for (let si = 0; si < slices.length; si += 1) {
      const slice = slices[si]!;
      const list = byDay.get(slice.ymd) ?? [];
      list.push({
        person: item.assigneeName,
        taskCode: item.itemCode,
        taskTitle: item.taskTitle,
        fromTime: slice.fromTime,
        toTime: slice.toTime,
        hours: slice.hours,
        cumulativeTaskPct: slice.cumulativeTaskPct,
        taskFinishesToday: si === slices.length - 1,
      });
      byDay.set(slice.ymd, list);
    }
  }
  const ymds = collectWorkingDaysForGantt(projectStart, projectEnd, calendar);
  let minutesDone = 0;
  const totalProjectMin = Math.round(totalProjectHours * 60);
  const blocks: DailyScheduleBlock[] = [];
  for (let di = 0; di < ymds.length; di += 1) {
    const ymd = ymds[di]!;
    const lines = byDay.get(ymd) ?? [];
    const dayMinutes = Math.round(lines.reduce((sum, line) => sum + line.hours * 60, 0));
    minutesDone += dayMinutes;
    const isLast = di === ymds.length - 1;
    let cumulativeProjectPct =
      totalProjectMin > 0 ? Math.round((minutesDone / totalProjectMin) * 100) : 0;
    if (isLast && totalProjectMin > 0) cumulativeProjectPct = 100;
    blocks.push({
      ymd,
      dayLabel: formatWorkingDayLabel(ymd, calendar),
      lines,
      dayHours: dayMinutes / 60,
      cumulativeProjectPct,
    });
  }
  return blocks;
}

export function collectWorkingDaysForGantt(
  projectStart: Date,
  projectEnd: Date,
  cal?: BusinessCalendar,
): string[] {
  const calendar = cal ?? businessCalendar('marketing');
  const ymds: string[] = [];
  let cursor = ictParts(projectStart);
  const end = ictParts(projectEnd);
  for (let i = 0; i < 500; i += 1) {
    if (isWorkingDay(cursor, calendar)) ymds.push(ymdOf(cursor));
    if (cursor.year === end.year && cursor.month === end.month && cursor.day >= end.day) {
      break;
    }
    const next = addCalendarDay(cursor);
    cursor = ictParts(ictDate(next.year, next.month, next.day, calendar.startMin));
  }
  return ymds;
}

export function ganttHoursByDay(
  placement: ScheduleWorkPlacement,
  cal?: BusinessCalendar,
): Map<string, number> {
  const slices = sliceWorkAcrossWorkingDays(placement.start, placement.due, placement.plannedHours, cal);
  const map = new Map<string, number>();
  for (const slice of slices) {
    map.set(slice.ymd, (map.get(slice.ymd) ?? 0) + slice.hours);
  }
  return map;
}

export type ScheduleExportBundle = {
  summary: PlanProposalSummary;
  rowMetaByKey: Map<string, ScheduleExportRowMeta>;
  placements: ScheduleWorkPlacement[];
  dailyBlocks: DailyScheduleBlock[];
  ganttDays: string[];
  totalHours: number;
  workingHoursLabel: string;
  cal: BusinessCalendar;
};

export function assembleScheduleExportBundle(input: {
  proposalInput: PlanProposalBuildInput;
  rowMetaByKey: Map<string, ScheduleExportRowMeta>;
  nameByStaffId: Map<number, string>;
  summary: PlanProposalSummary;
}): ScheduleExportBundle {
  const scheduling = runPlanProposalScheduling(input.proposalInput);
  const placements = buildScheduleWorkPlacements(scheduling, input.rowMetaByKey, input.nameByStaffId);
  const totalHours = Math.round(
    [...input.rowMetaByKey.values()].reduce((sum, row) => sum + (Number(row.planned_hours) || 0), 0) * 100,
  ) / 100;
  const projectStart = input.summary.planned_start_at ? new Date(input.summary.planned_start_at) : null;
  const projectEnd = input.summary.planned_end_at ? new Date(input.summary.planned_end_at) : null;
  const dailyBlocks = buildDailyScheduleBlocks(placements, projectStart, projectEnd, totalHours, scheduling.cal);
  const ganttDays =
    projectStart && projectEnd ? collectWorkingDaysForGantt(projectStart, projectEnd, scheduling.cal) : [];
  return {
    summary: input.summary,
    rowMetaByKey: input.rowMetaByKey,
    placements,
    dailyBlocks,
    ganttDays,
    totalHours,
    workingHoursLabel: formatWorkingHoursRange(scheduling.cal),
    cal: scheduling.cal,
  };
}

export function scheduleFileVersionToken(versionLabel: string): string {
  return String(versionLabel ?? '1')
    .trim()
    .replace(/\./g, '_')
    .replace(/[^\w.-]+/g, '_');
}

export function businessDayCapacityHours(cal?: BusinessCalendar): number {
  return businessDayHours(cal ?? businessCalendar('marketing'));
}