/** Pure helpers for the Marketing Execution Workspace (no DB). */

export const MX_SERVICE_GROUPS: Array<{ code: string; name: string; lane: MxLane }> = [
  { code: 'CS', name: 'Content Strategy', lane: 'content' },
  { code: 'BI', name: 'Brand Identity', lane: 'content' },
  { code: 'VID', name: 'Media / Video', lane: 'media' },
  { code: 'ADS', name: 'Quảng cáo / Performance Ads', lane: 'ads' },
  { code: 'CRM', name: 'CRM', lane: 'crm' },
  { code: 'EM', name: 'Email Marketing', lane: 'crm' },
  { code: 'ZOA', name: 'Zalo OA', lane: 'crm' },
  { code: 'MAU', name: 'Marketing Automation', lane: 'crm' },
  { code: 'BOT', name: 'AI Chatbot', lane: 'crm' },
  { code: 'SEO', name: 'SEO & AEO', lane: 'other' },
  { code: 'WEB', name: 'Website & LP', lane: 'other' },
  { code: 'TM', name: 'Trade Marketing', lane: 'other' },
  { code: 'DSH', name: 'AI Dashboard', lane: 'other' },
];

export type MxLane = 'content' | 'media' | 'ads' | 'crm' | 'other';

export const MX_ITEM_KINDS = ['content', 'media', 'ads', 'crm'] as const;
export type MxItemKind = (typeof MX_ITEM_KINDS)[number];

export const MX_ITEM_PREFIX: Record<MxItemKind, string> = {
  content: 'CNT',
  media: 'VID',
  ads: 'ADS',
  crm: 'CRM',
};

export const MX_ITEM_STATUS_LABELS: Record<string, string> = {
  planned: 'Kế hoạch',
  in_progress: 'Đang làm',
  submitted: 'Chờ duyệt',
  approved: 'Đã duyệt',
  returned: 'Cần sửa',
  published: 'Đã đăng',
  running: 'Đang chạy',
  paused: 'Tạm dừng',
  done: 'Hoàn thành',
};

export const IMPL_TASK_STATUS_LABELS: Record<string, string> = {
  CHO_NHAN: 'Chờ nhận',
  DANG_THUC_HIEN: 'Đang làm',
  CHO_NGHIEM_THU: 'Chờ duyệt',
  CAN_SUA: 'Cần sửa',
  HOAN_THANH: 'Hoàn thành',
  HUY: 'Đã hủy',
};

export type MxSlaCode = 'dung_han' | 'sap_tre' | 'canh_bao' | 'qua_han' | 'cho_duyet' | 'hoan_thanh' | 'chua_han' | 'huy';

export const MX_SLA_LABELS: Record<MxSlaCode, string> = {
  dung_han: 'Đúng hạn',
  sap_tre: 'Sắp trễ 70%',
  canh_bao: 'Cảnh báo 90%',
  qua_han: 'Quá hạn',
  cho_duyet: 'Chờ duyệt',
  hoan_thanh: 'Hoàn thành',
  chua_han: 'Chưa có hạn',
  huy: 'Đã hủy',
};

const SAIGON_OFFSET_MS = 7 * 60 * 60 * 1000;

export function endOfDaySaigon(ymd: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd ?? '').trim());
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999) - SAIGON_OFFSET_MS);
}

/**
 * Live SLA: elapsed share of the window start → due.
 * < 70% Đúng hạn · 70–90% Sắp trễ · 90–100% Cảnh báo · ≥ 100% Quá hạn.
 */
export function computeTaskSla(input: {
  status: string;
  start: Date | string | null;
  due: Date | string | null;
  now?: Date;
}): { code: MxSlaCode; label: string; pct: number | null } {
  const status = String(input.status ?? '').toUpperCase();
  if (status === 'HUY') return { code: 'huy', label: MX_SLA_LABELS.huy, pct: null };
  if (status === 'HOAN_THANH') return { code: 'hoan_thanh', label: MX_SLA_LABELS.hoan_thanh, pct: 100 };
  const now = input.now ?? new Date();
  const due = input.due ? new Date(input.due) : null;
  const start = input.start ? new Date(input.start) : null;
  let pct: number | null = null;
  if (due && !Number.isNaN(due.getTime())) {
    const s = start && !Number.isNaN(start.getTime()) ? start.getTime() : due.getTime() - 7 * 86400000;
    const span = Math.max(1, due.getTime() - s);
    pct = Math.round(((now.getTime() - s) / span) * 1000) / 10;
  }
  if (status === 'CHO_NGHIEM_THU') return { code: 'cho_duyet', label: MX_SLA_LABELS.cho_duyet, pct };
  if (pct == null) return { code: 'chua_han', label: MX_SLA_LABELS.chua_han, pct: null };
  if (pct >= 100) return { code: 'qua_han', label: MX_SLA_LABELS.qua_han, pct };
  if (pct >= 90) return { code: 'canh_bao', label: MX_SLA_LABELS.canh_bao, pct };
  if (pct >= 70) return { code: 'sap_tre', label: MX_SLA_LABELS.sap_tre, pct };
  return { code: 'dung_han', label: MX_SLA_LABELS.dung_han, pct };
}

export function groupCodeOf(groupCode: unknown, itemCode: unknown): string {
  const g = String(groupCode ?? '').trim().toUpperCase();
  if (MX_SERVICE_GROUPS.some((x) => x.code === g)) return g;
  const prefix = String(itemCode ?? '').trim().toUpperCase().split(/[-_.\s]/)[0] ?? '';
  if (MX_SERVICE_GROUPS.some((x) => x.code === prefix)) return prefix;
  return g || 'KHAC';
}

export function laneOfGroup(code: string): MxLane {
  return MX_SERVICE_GROUPS.find((g) => g.code === code)?.lane ?? 'other';
}

/** Parse "15", "15.000.000", "15tr", "15 triệu" → number (raw units, no scaling). */
export function parseLooseNumber(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim().toLowerCase();
  if (!text) return null;
  const cleaned = text.replace(/[^0-9,.\-]/g, '');
  if (!cleaned) return null;
  let normalized = cleaned;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(cleaned)) normalized = cleaned.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(cleaned)) normalized = cleaned.replace(/,/g, '');
  else normalized = cleaned.replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

/** MP 05 budget rows are entered in triệu đồng. */
export function millionToVnd(value: unknown): number {
  const n = parseLooseNumber(value);
  if (n == null) return 0;
  return Math.round(n * 1_000_000);
}

export function pct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

export function nextItemCode(kind: MxItemKind, existing: string[]): string {
  const prefix = MX_ITEM_PREFIX[kind];
  let max = 0;
  for (const code of existing) {
    const m = new RegExp(`^${prefix}-(\\d+)$`).exec(String(code ?? '').toUpperCase());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map((v) => asRecord(v)) : [];
}

export function str(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function ymd(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(value.getTime() + SAIGON_OFFSET_MS).toISOString().slice(0, 10);
  }
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  return m ? m[1] : null;
}

export function iso(value: unknown): string | null {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export type WorkloadCode = 'ranh' | 'vua' | 'ban' | 'qua_tai';
export const WORKLOAD_LABELS: Record<WorkloadCode, string> = {
  ranh: 'Rảnh',
  vua: 'Vừa',
  ban: 'Bận',
  qua_tai: 'Quá tải',
};

export const TASK_STATUS_REVIEW_ERROR =
  'Chỉ Marketing Leader duyệt hoàn thành / trả sửa; hãy nộp sản phẩm để Leader duyệt.';

export const TASK_STATUS_LOCKED_ERROR =
  'Chỉ Marketing Leader được đổi trạng thái việc đã hoàn thành hoặc đã hủy.';

export const EXCEPTION_CLOSED_ERROR = 'Việc đã hoàn thành hoặc đã hủy, không thể điều chỉnh.';

export const EXCEPTION_PENDING_ERROR = 'Đã có đề xuất đang chờ CEO duyệt cho việc này';

const REVIEW_ONLY_STATUSES = new Set(['HOAN_THANH', 'CAN_SUA']);
const CLOSED_TASK_STATUSES = new Set(['HOAN_THANH', 'HUY']);

/** Hoàn thành / Cần sửa, and any change on a closed task, are Leader review. */
export function taskStatusPatchError(currentStatus: string, nextStatus: string, canReview: boolean): string | null {
  if (canReview) return null;
  if (CLOSED_TASK_STATUSES.has(currentStatus)) return TASK_STATUS_LOCKED_ERROR;
  if (REVIEW_ONLY_STATUSES.has(nextStatus)) return TASK_STATUS_REVIEW_ERROR;
  return null;
}

export function isClosedTaskStatus(status: string): boolean {
  return CLOSED_TASK_STATUSES.has(status);
}

/** Calendar date, not merely a YYYY-MM-DD prefix (rejects 2026-02-31). */
export function isRealCalendarDate(value: string | null | undefined): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map((part) => Number(part));
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function exceptionStaffError(input: {
  requestedId: number | null;
  currentId: number | null;
  exists: boolean;
  active: boolean;
}): string | null {
  if (input.requestedId == null || !(input.requestedId > 0)) return 'Chọn nhân sự mới';
  if (!input.exists) return 'Không tìm thấy nhân sự được chọn.';
  if (!input.active) return 'Nhân sự đã nghỉ việc. Hãy chọn người đang làm.';
  if (input.currentId != null && input.currentId > 0 && input.requestedId === input.currentId) {
    return 'Nhân sự mới phải khác người đang phụ trách.';
  }
  return null;
}

export function staffIsActive(value: unknown): boolean {
  return value === true || value === 1 || value === 't' || value === 'true';
}

export type TaskAdjustment = { adjusted: boolean; adjusted_note: string };

/** Approved exception on this task. Pending and rejected rows do not mark the task. */
export function adjustmentForTask(
  taskId: number,
  exceptions: Array<{ task_id?: number | null; kind?: string | null; status?: string | null }>,
): TaskAdjustment {
  const notes: string[] = [];
  let staff = false;
  let deadline = false;
  for (const row of exceptions) {
    if (Number(row.task_id) !== taskId || row.status !== 'approved') continue;
    if (row.kind === 'staff' && !staff) {
      staff = true;
      notes.push('CEO đã duyệt đổi nhân sự');
    } else if (row.kind === 'deadline' && !deadline) {
      deadline = true;
      notes.push('CEO đã duyệt đổi hạn');
    }
  }
  return { adjusted: notes.length > 0, adjusted_note: notes.join(' · ') };
}

/** Seed MP tasks only for the plan frozen on the workspace, never a later official plan. */
export function shouldSeedMissingTasks(snapshotPlanId: unknown, planId: unknown): boolean {
  const frozen = Number(snapshotPlanId);
  const plan = Number(planId);
  return Number.isFinite(frozen) && frozen > 0 && Number.isFinite(plan) && frozen === plan;
}

/**
 * Sum task planned hours unified with Marketing Plan 07: unit planned_hours × qty (min 1).
 */
export function sumPlannedHours(rows: Array<{ planned_hours?: number | null; qty?: number | null }>): number {
  const total = rows.reduce((sum, row) => {
    const unit = Number(row.planned_hours) || 0;
    const qty = Math.max(1, Number(row.qty) || 1);
    return sum + unit * qty;
  }, 0);
  return Math.round(total * 10) / 10;
}

/**
 * Auto-derive Execution item status from linked task & latest submission status.
 * Keeps published / running / paused states when already approved.
 */
export function deriveItemStatus(input: {
  currentStatus?: string | null;
  taskStatus?: string | null;
  reviewStatus?: string | null;
}): string {
  const cur = String(input.currentStatus ?? '').trim() || 'planned';
  const task = String(input.taskStatus ?? '').trim().toUpperCase();
  const rev = String(input.reviewStatus ?? '').trim().toLowerCase();
  if (rev === 'returned' || task === 'CAN_SUA') return 'returned';
  if (rev === 'pending' || task === 'CHO_NGHIEM_THU') return 'submitted';
  if (rev === 'approved' || task === 'HOAN_THANH') {
    if (cur === 'published' || cur === 'running' || cur === 'paused' || cur === 'done') return cur;
    return 'approved';
  }
  if (task === 'DANG_THUC_HIEN') {
    return cur === 'planned' || cur === 'returned' ? 'in_progress' : cur;
  }
  return cur;
}
