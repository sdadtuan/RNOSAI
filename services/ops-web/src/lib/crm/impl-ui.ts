import { addBusinessHours, businessCalendar, businessDayHours, ictDate, ictParts, isWorkingDay, startOfBusinessWindow } from '@/lib/crm/business-hours';

export const IMPL_PROJECT_STATUS: Record<string, string> = {
  CHO_TRIEN_KHAI: 'Chờ nhận',
  CHO_CEO_PHAN_CONG: 'Chờ phân công',
  DA_NHAN_LEADER: 'Đã nhận',
  DANG_LAP_KE_HOACH: 'Đang lập kế hoạch',
  CHO_CEO_DUYET_KE_HOACH: 'Chờ duyệt',
  DA_DUYET_KE_HOACH: 'Đã duyệt',
  DANG_TRIEN_KHAI: 'Đang triển khai',
};

export const IMPL_TASK_STATUS: Record<string, string> = {
  CHO_NHAN: 'Chờ nhận',
  DANG_THUC_HIEN: 'Đang làm',
  CHO_NGHIEM_THU: 'Chờ nghiệm thu',
  CAN_SUA: 'Cần sửa',
  HOAN_THANH: 'Hoàn thành',
  HUY: 'Đã hủy',
};

export const IMPL_VERSION_STATUS: Record<string, string> = {
  draft: 'Nháp',
  submitted: 'Đã trình',
  approved: 'Đã duyệt',
  returned: 'Trả sửa',
  superseded: 'Đã thay',
};

export const IMPL_WORKLOAD_STATUS: Record<string, string> = {
  ranh: 'Rảnh',
  vua: 'Vừa',
  ban: 'Bận',
  qua_tai: 'Quá tải',
};

export const IMPL_REVIEW_STATUS: Record<string, string> = {
  pending: 'Chờ duyệt',
  accept: 'Đã nghiệm thu',
  accepted: 'Đã nghiệm thu',
  return: 'Trả sửa',
  returned: 'Trả sửa',
};

export const IMPL_INVITE_STATUS: Record<string, string> = {
  pending: 'Đang mời',
  accepted: 'Đã nhận',
  expired: 'Hết hạn',
  declined: 'Từ chối',
  cancelled: 'Đã hủy',
  skipped: 'Bỏ qua',
};

export const IMPL_STEPS = [
  { id: 1 as const, label: 'Nhận dự án' },
  { id: 2 as const, label: 'Lập kế hoạch' },
  { id: 3 as const, label: 'CEO duyệt' },
  { id: 4 as const, label: 'Thực hiện' },
  { id: 5 as const, label: 'Nghiệm thu' },
];

export type ImplStepId = (typeof IMPL_STEPS)[number]['id'];
export type ImplTabId = 'tasks' | 'plan' | 'history';
export type ImplTone = 'green' | 'blue' | 'amber' | 'red' | 'muted';

const GROUP_ORDER = ['BI', 'CS', 'SEO', 'DSH', 'Khác'];

export function implLabel(map: Record<string, string>, code: string | null | undefined, fallback = 'Đang xử lý'): string {
  if (!code) return fallback;
  return map[code] ?? fallback;
}

export function implProjectStatusLabel(status: string | null | undefined): string {
  return implLabel(IMPL_PROJECT_STATUS, status);
}

export function implTaskStatusLabel(status: string | null | undefined): string {
  return implLabel(IMPL_TASK_STATUS, status);
}

export function implVersionStatusLabel(status: string | null | undefined): string {
  return implLabel(IMPL_VERSION_STATUS, status);
}

export function implWorkloadLabel(status: string | null | undefined): string {
  return implLabel(IMPL_WORKLOAD_STATUS, status, '—');
}

export function implReviewLabel(status: string | null | undefined): string {
  return implLabel(IMPL_REVIEW_STATUS, status);
}

export function implInviteLabel(status: string | null | undefined): string {
  return implLabel(IMPL_INVITE_STATUS, status);
}

export function implProjectTone(status: string | null | undefined): ImplTone {
  if (status === 'DA_DUYET_KE_HOACH' || status === 'DA_NHAN_LEADER') return 'green';
  if (status === 'DANG_LAP_KE_HOACH' || status === 'DANG_TRIEN_KHAI') return 'blue';
  if (status === 'CHO_CEO_DUYET_KE_HOACH' || status === 'CHO_CEO_PHAN_CONG' || status === 'CHO_TRIEN_KHAI') return 'amber';
  return 'muted';
}

export function implTaskTone(status: string | null | undefined): ImplTone {
  if (status === 'HOAN_THANH') return 'green';
  if (status === 'DANG_THUC_HIEN') return 'blue';
  if (status === 'CAN_SUA' || status === 'HUY') return 'red';
  if (status === 'CHO_NHAN' || status === 'CHO_NGHIEM_THU') return 'amber';
  return 'muted';
}

export function implWorkloadTone(status: string | null | undefined): ImplTone {
  if (status === 'ranh') return 'green';
  if (status === 'vua') return 'blue';
  if (status === 'ban') return 'amber';
  if (status === 'qua_tai') return 'red';
  return 'muted';
}

export function implGroupLabel(code: string | null | undefined, name?: string | null): string {
  const raw = (code ?? '').trim();
  const named = (name ?? '').trim();
  const key = raw.toUpperCase();
  if (key === 'BI' || key === 'CS' || key === 'SEO' || key === 'DSH') return key;
  if (!raw && !named) return 'Khác';
  if (key === 'OTHER' || key === 'KHAC' || key === 'KHÁC' || named.toUpperCase() === 'KHÁC') return 'Khác';
  if (named && !/^[A-Z0-9_]+$/.test(named)) return named;
  if (raw && !raw.includes('_') && raw.length <= 12) return key;
  return 'Khác';
}

export function implGroupRank(label: string): number {
  const idx = GROUP_ORDER.indexOf(label);
  return idx === -1 ? GROUP_ORDER.length : idx;
}

export function implLeaderAccepted(status: string | null | undefined): boolean {
  return (
    status === 'DA_NHAN_LEADER' ||
    status === 'DANG_LAP_KE_HOACH' ||
    status === 'CHO_CEO_DUYET_KE_HOACH' ||
    status === 'DA_DUYET_KE_HOACH' ||
    status === 'DANG_TRIEN_KHAI'
  );
}

export function implCurrentStep(
  status: string,
  opts: { tasksActivated: boolean; tasks: Array<{ status: string }> },
): { step: ImplStepId; allDone: boolean } {
  const active = opts.tasks.filter((task) => task.status !== 'HUY');
  const allDone = opts.tasksActivated && active.length > 0 && active.every((task) => task.status === 'HOAN_THANH');
  if (allDone) return { step: 5, allDone: true };
  if (status === 'CHO_TRIEN_KHAI' || status === 'CHO_CEO_PHAN_CONG') return { step: 1, allDone: false };
  if (status === 'DA_NHAN_LEADER' || status === 'DANG_LAP_KE_HOACH') return { step: 2, allDone: false };
  if (status === 'CHO_CEO_DUYET_KE_HOACH') return { step: 3, allDone: false };
  if (status === 'DA_DUYET_KE_HOACH' || status === 'DANG_TRIEN_KHAI') {
    if (!opts.tasksActivated) return { step: 4, allDone: false };
    const stillDoing = active.some(
      (task) => task.status === 'CHO_NHAN' || task.status === 'DANG_THUC_HIEN' || task.status === 'CAN_SUA',
    );
    const reviewing = active.some((task) => task.status === 'CHO_NGHIEM_THU');
    if (reviewing && !stillDoing) return { step: 5, allDone: false };
    return { step: 4, allDone: false };
  }
  return { step: 1, allDone: false };
}

export function implDefaultTab(input: { taskCount: number; leaderAccepted: boolean }): ImplTabId {
  if (input.taskCount > 0) return 'tasks';
  if (input.leaderAccepted) return 'plan';
  return 'history';
}

export function implVersionTag(label: string | null | undefined): string {
  const value = (label ?? '').trim();
  if (!value) return '';
  return /^v/i.test(value) ? value : `v${value}`;
}

export function implNowWhat(input: {
  status: string;
  canAccept: boolean;
  canCeoAssign: boolean;
  tasksActivated: boolean;
  versionLabel?: string | null;
}): string {
  if (input.canAccept) return 'Nhận Project';
  if (input.canCeoAssign || input.status === 'CHO_CEO_PHAN_CONG') return 'Phân công Marketing Leader';
  if (input.status === 'CHO_TRIEN_KHAI') return 'Nhận Project';
  if (input.status === 'DA_NHAN_LEADER' || input.status === 'DANG_LAP_KE_HOACH') return 'Lập & trình kế hoạch';
  if (input.status === 'CHO_CEO_DUYET_KE_HOACH') {
    const tag = implVersionTag(input.versionLabel);
    return tag ? `Duyệt kế hoạch ${tag}` : 'Duyệt kế hoạch';
  }
  if ((input.status === 'DA_DUYET_KE_HOACH' || input.status === 'DANG_TRIEN_KHAI') && !input.tasksActivated) {
    return 'Kích hoạt danh sách việc';
  }
  return 'Theo dõi & nghiệm thu việc';
}

export function implNowActor(input: {
  status: string;
  canAccept: boolean;
  canCeoAssign: boolean;
  tasksActivated: boolean;
  leaderName?: string | null;
  inviteName?: string | null;
  viewerIsAssignee?: boolean;
}): { role: string; name: string } {
  if (input.canAccept) return { role: 'Marketing Leader', name: input.inviteName || input.leaderName || '' };
  if (input.status === 'CHO_CEO_DUYET_KE_HOACH' || input.canCeoAssign || input.status === 'CHO_CEO_PHAN_CONG') {
    return { role: 'CEO', name: '' };
  }
  if (input.viewerIsAssignee && input.tasksActivated) return { role: 'Nhân sự thực hiện', name: '' };
  return { role: 'Marketing Leader', name: input.leaderName || '' };
}

export function implSlaPill(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return '';
  const exp = new Date(iso).getTime();
  if (!Number.isFinite(exp)) return '';
  const diff = exp - nowMs;
  if (diff < 0) return 'Quá hạn';
  const sec = Math.floor(diff / 1000);
  if (sec >= 48 * 3600) {
    return new Date(iso).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  }
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  if (hours > 0) return `Còn ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return `Còn ${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function implBannerSla(
  input: {
    status: string;
    tasksActivated: boolean;
    inviteExpiresAt?: string | null;
    planSlaDueAt?: string | null;
    activationDueAt?: string | null;
    tasks: Array<{ status: string; deadline?: string | null; accept_overdue?: boolean; review_overdue?: boolean }>;
  },
  nowMs: number,
): string {
  if (input.status === 'CHO_TRIEN_KHAI' || input.status === 'CHO_CEO_PHAN_CONG') {
    return implSlaPill(input.inviteExpiresAt, nowMs);
  }
  if (input.status === 'DA_NHAN_LEADER' || input.status === 'DANG_LAP_KE_HOACH' || input.status === 'CHO_CEO_DUYET_KE_HOACH') {
    return implSlaPill(input.planSlaDueAt, nowMs);
  }
  if (!input.tasksActivated) return implSlaPill(input.activationDueAt, nowMs);
  const open = input.tasks.filter((task) => task.status !== 'HUY' && task.status !== 'HOAN_THANH');
  if (open.some((task) => task.accept_overdue || task.review_overdue)) return 'Quá hạn';
  const upcoming = open
    .map((task) => task.deadline)
    .filter((value): value is string => Boolean(value))
    .sort();
  if (!upcoming.length) return '';
  const first = upcoming[0];
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(first) ? `${first}T23:59:59+07:00` : first;
  return implSlaPill(iso, nowMs);
}

export function implPctTone(value: number | null | undefined): ImplTone {
  if (value == null || !Number.isFinite(value)) return 'muted';
  if (value >= 80) return 'green';
  if (value >= 50) return 'amber';
  return 'red';
}

export function implInitials(name: string | null | undefined): string {
  const cleaned = (name ?? '').replace(/\s*\([^)]*\)/g, ' ').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function implHours(value: number | null | undefined): string {
  return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(Number(value) || 0);
}

export function implKhTt(planned: number | null | undefined, actual: number | null | undefined): string {
  return `KH ${implHours(planned)}h · TT ${implHours(actual)}h`;
}

export function implDayLabel(iso: string | null | undefined): string {
  if (!iso) return '—';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [year, month, day] = iso.split('-');
    return `${day}/${month}/${year}`;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

export function implDateLabel(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return implDayLabel(iso);
  return date.toLocaleString('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export function implVnd(value: number | null | undefined): string {
  return `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 }).format(Number(value) || 0)} đ`;
}

export function implAvg(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((value): value is number => value != null && Number.isFinite(value));
  if (!nums.length) return null;
  return Math.round((nums.reduce((sum, value) => sum + value, 0) / nums.length) * 10) / 10;
}

export const IMPL_EXEC_STATUS: Record<string, string> = {
  CHO_NHAN: 'Chờ nhận',
  DANG_THUC_HIEN: 'Đang làm',
  CHO_NGHIEM_THU: 'Chờ nghiệm thu',
  CAN_SUA: 'Trả sửa',
  HOAN_THANH: 'Xong',
  HUY: 'Đã hủy',
};

export const IMPL_DUE_EARLY_WARNING = 'Hạn sớm hơn năng lực lịch';

export function implExecStatusLabel(status: string | null | undefined): string {
  return implLabel(IMPL_EXEC_STATUS, status);
}

function saigonPart(iso: string, type: Intl.DateTimeFormatPartTypes): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return parts.find((part) => part.type === type)?.value ?? '';
}

/** dd/MM HH:mm in Asia/Saigon. */
export function implSlotLabel(iso: string | null | undefined): string {
  if (!iso) return '—';
  const day = saigonPart(iso, 'day');
  const month = saigonPart(iso, 'month');
  const hour = saigonPart(iso, 'hour');
  const minute = saigonPart(iso, 'minute');
  if (!day || !hour) return '—';
  return `${day}/${month} ${hour}:${minute}`;
}

export function implDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const year = saigonPart(iso, 'year');
  const month = saigonPart(iso, 'month');
  const day = saigonPart(iso, 'day');
  const hour = saigonPart(iso, 'hour');
  const minute = saigonPart(iso, 'minute');
  if (!year || !hour) return '';
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

export function implDatetimeLocalToIso(local: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local.trim());
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00+07:00`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function implHanIso(task: { scheduled_due_at?: string | null; deadline?: string | null }): string | null {
  if (task.scheduled_due_at) return task.scheduled_due_at;
  if (task.deadline && /^\d{4}-\d{2}-\d{2}$/.test(task.deadline)) return `${task.deadline}T23:59:59+07:00`;
  return task.deadline ?? null;
}

export function implTaskLate(
  task: { status: string; scheduled_due_at?: string | null; deadline?: string | null },
  nowMs: number,
): boolean {
  if (task.status === 'HOAN_THANH' || task.status === 'HUY') return false;
  const han = implHanIso(task);
  if (!han) return false;
  const due = new Date(han).getTime();
  return Number.isFinite(due) && nowMs > due;
}

export function implDueEarlyWarning(
  ranhTuIso: string | null | undefined,
  plannedHours: number | null | undefined,
  chosenIso: string | null | undefined,
): string | null {
  if (!chosenIso) return null;
  const chosen = new Date(chosenIso);
  if (Number.isNaN(chosen.getTime())) return null;
  const cal = businessCalendar('marketing');
  const floor = ranhTuIso ? new Date(ranhTuIso) : new Date();
  const start = startOfBusinessWindow(Number.isNaN(floor.getTime()) ? new Date() : floor, cal);
  const hours = Number(plannedHours);
  const natural = !Number.isFinite(hours) || hours <= 0 ? start : addBusinessHours(start, hours, cal);
  return chosen.getTime() < natural.getTime() ? IMPL_DUE_EARLY_WARNING : null;
}

const EXEC_COUNT_KEYS = ['CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA', 'HOAN_THANH'] as const;

export function implTaskRollup(
  tasks: Array<{ status: string; scheduled_due_at?: string | null; deadline?: string | null }>,
  nowMs: number,
): { total: number; counts: Array<{ key: string; label: string; count: number }>; late: number } {
  const visible = tasks.filter((task) => task.status !== 'HUY');
  const counts = EXEC_COUNT_KEYS.map((key) => ({
    key,
    label: IMPL_EXEC_STATUS[key],
    count: visible.filter((task) => task.status === key).length,
  }));
  return {
    total: visible.length,
    counts,
    late: visible.filter((task) => implTaskLate(task, nowMs)).length,
  };
}

export type ImplTimelineBar = {
  title: string;
  left: number;
  width: number;
  late: boolean;
  waiting: boolean;
  order: number;
};

export type ImplTimelineSequence = { order: number; title: string; after: string; waiting: boolean };

function implTopoTasks<T extends { id?: number; title: string; predecessor_task_ids?: number[] }>(tasks: T[]): T[] {
  const ids = new Set(tasks.map((task) => task.id).filter((id): id is number => id != null));
  if (!ids.size) return tasks;
  const remaining = new Map<number, Set<number>>();
  const dependents = new Map<number, number[]>();
  for (const task of tasks) {
    if (task.id == null) continue;
    const preds = new Set((task.predecessor_task_ids ?? []).filter((id) => ids.has(id) && id !== task.id));
    remaining.set(task.id, preds);
    for (const pred of preds) {
      const list = dependents.get(pred) ?? [];
      list.push(task.id);
      dependents.set(pred, list);
    }
  }
  const byId = new Map(tasks.filter((task) => task.id != null).map((task) => [task.id as number, task]));
  const ready = tasks.filter((task) => task.id != null && (remaining.get(task.id)?.size ?? 0) === 0);
  const out: T[] = [];
  const queued = new Set(ready.map((task) => task.id as number));
  const queue = [...ready];
  while (queue.length) {
    const task = queue.shift() as T;
    out.push(task);
    for (const child of dependents.get(task.id as number) ?? []) {
      remaining.get(child)?.delete(task.id as number);
      if ((remaining.get(child)?.size ?? 1) === 0 && !queued.has(child)) {
        queued.add(child);
        const next = byId.get(child);
        if (next) queue.push(next);
      }
    }
  }
  for (const task of tasks) {
    if (task.id == null || !out.includes(task)) out.push(task);
  }
  return out;
}

export function implTimeline(
  tasks: Array<{
    id?: number;
    title: string;
    assignee_name?: string;
    status: string;
    waiting?: boolean;
    predecessor_task_ids?: number[];
    scheduled_start_at?: string | null;
    scheduled_due_at?: string | null;
  }>,
  nowMs: number,
): {
  days: Array<{ ymd: string; label: string }>;
  rows: Array<{ name: string; cells: ImplTimelineBar[][] }>;
  sequence: ImplTimelineSequence[];
} {
  const cal = businessCalendar('marketing');
  const span = businessDayHours(cal) * 60;
  const scheduled = implTopoTasks(
    tasks.filter((task) => task.scheduled_start_at && task.scheduled_due_at && task.status !== 'HUY'),
  );
  if (!scheduled.length || span <= 0) return { days: [], rows: [], sequence: [] };
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const task of scheduled) {
    const start = new Date(task.scheduled_start_at as string).getTime();
    const due = new Date(task.scheduled_due_at as string).getTime();
    if (Number.isFinite(start)) min = Math.min(min, start);
    if (Number.isFinite(due)) max = Math.max(max, due);
  }
  if (!Number.isFinite(min)) return { days: [], rows: [], sequence: [] };
  const days: Array<{ ymd: string; label: string; start: Date; end: Date }> = [];
  const first = ictParts(startOfBusinessWindow(new Date(min), cal));
  let cursor = { year: first.year, month: first.month, day: first.day };
  for (let i = 0; i < 24 && days.length < 14; i += 1) {
    if (isWorkingDay(cursor, cal)) {
      const start = ictDate(cursor.year, cursor.month, cursor.day, cal.startMin);
      const end = ictDate(cursor.year, cursor.month, cursor.day, cal.endMin);
      if (end.getTime() >= min && start.getTime() <= max) {
        const ymd = `${cursor.year}-${String(cursor.month + 1).padStart(2, '0')}-${String(cursor.day).padStart(2, '0')}`;
        days.push({ ymd, label: `${String(cursor.day).padStart(2, '0')}/${String(cursor.month + 1).padStart(2, '0')}`, start, end });
      }
    }
    const next = new Date(Date.UTC(cursor.year, cursor.month, cursor.day + 1));
    cursor = { year: next.getUTCFullYear(), month: next.getUTCMonth(), day: next.getUTCDate() };
  }
  const orderById = new Map<number, number>();
  const titleOf = new Map<number, string>();
  scheduled.forEach((task, index) => {
    if (task.id == null) return;
    orderById.set(task.id, index + 1);
    titleOf.set(task.id, task.title);
  });
  const sequence: ImplTimelineSequence[] = scheduled.map((task, index) => ({
    order: index + 1,
    title: task.title,
    waiting: Boolean(task.waiting),
    after: (task.predecessor_task_ids ?? [])
      .map((id) => titleOf.get(id))
      .filter((title): title is string => Boolean(title))
      .join(', '),
  }));
  const byPerson = new Map<string, typeof scheduled>();
  for (const task of scheduled) {
    const name = (task.assignee_name || 'Chưa giao').trim() || 'Chưa giao';
    const list = byPerson.get(name) ?? [];
    list.push(task);
    byPerson.set(name, list);
  }
  const rows = [...byPerson.entries()].map(([name, personTasks]) => ({
    name,
    cells: days.map((day) => {
      const bars: ImplTimelineBar[] = [];
      for (const task of personTasks) {
        const startMs = new Date(task.scheduled_start_at as string).getTime();
        const dueMs = new Date(task.scheduled_due_at as string).getTime();
        const from = Math.max(startMs, day.start.getTime());
        const to = Math.min(dueMs, day.end.getTime());
        if (to <= from) continue;
        const left = ((from - day.start.getTime()) / 60000 / span) * 100;
        const width = Math.max(4, ((to - from) / 60000 / span) * 100);
        bars.push({
          title: task.title,
          left: Math.max(0, Math.min(100, left)),
          width: Math.min(100 - left, width),
          late: implTaskLate(task, nowMs),
          waiting: Boolean(task.waiting),
          order: task.id != null ? (orderById.get(task.id) ?? 0) : 0,
        });
      }
      return bars;
    }),
  }));
  return { days: days.map(({ ymd, label }) => ({ ymd, label })), rows, sequence };
}
