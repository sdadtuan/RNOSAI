import { API_BASE, ApiError, parseJson } from '@/lib/api';

/* ------------------------------------------------------------------ */
/* Types — mirror services/ptt-crm-api/src/marketing-execution          */
/* ------------------------------------------------------------------ */

export type MxState = 'legacy' | 'no_plan' | 'not_ready' | 'ready' | 'active';

export type MxViewer = {
  is_leader: boolean;
  is_ceo: boolean;
  is_super_admin: boolean;
  can_activate: boolean;
  can_edit: boolean;
  can_review: boolean;
  can_decide_exception: boolean;
};

export type MxPlanMeta = {
  id: number;
  code: string;
  name: string;
  workflow_status: string;
  workflow_label: string;
  version: number;
  version_label: string;
  submitted_at: string | null;
  approved_at: string | null;
  approved_by: string;
  gate_required: boolean;
  href: string;
  owner_name: string;
} | null;

export type MxContractMeta = {
  id: number;
  code: string;
  title: string;
  status: string;
  amount_vnd: number | null;
  starts_on: string | null;
  ends_on: string | null;
  signed_on: string | null;
  approved_at: string | null;
} | null;

export type MxActivation = {
  activated_at: string | null;
  activated_by: string;
  cycle_start: string | null;
  cycle_end: string | null;
  project_id: number | null;
  project_code: string;
  leader_name: string;
  mp_version: number;
} | null;

export type MxTimelineStep = {
  key: string;
  label: string;
  at: string | null;
  detail?: string | null;
  done: boolean;
  current: boolean;
};

export type MxCards = {
  progress: { total: number; done: number; pct: number; in_progress: number; overdue: number; warning: number; waiting_review: number };
  staff: { count: number; unassigned: number };
  budget: { planned_vnd: number; spent_vnd: number; cap_vnd: number | null; burn_pct: number | null; spend_label?: string | null; spend_fallback?: boolean };
  kpi: { total: number; measured: number; achieved: number; avg_pct: number | null };
} | null;

export type MxActual = {
  value: number | string | null;
  source_kind: string;
  source_label: string;
  synced_at: string | null;
  fallback: boolean;
};

export type MxSourcedFile = {
  file_name: string;
  status: string;
  status_label: string;
  submitted_at: string | null;
  source_kind: 'submission';
  source_label: string;
};

export type MxSummary = {
  lead_id: number;
  state: MxState;
  gate_required: boolean;
  plan: MxPlanMeta;
  contract: MxContractMeta;
  viewer: MxViewer;
  execution_href: string;
  activation: MxActivation;
  timeline: MxTimelineStep[];
  cards: MxCards;
};

export type MxTask = {
  id: number;
  code: string;
  source_key: string;
  from_marketing_plan: boolean;
  group_code: string;
  group_name: string;
  lane: string;
  item_code: string;
  title: string;
  qty: number;
  planned_hours: number | null;
  actual_hours: number | null;
  assignee_staff_id: number | null;
  assignee_name: string;
  assignee_position: string;
  /** True when the assignee is an AI staff member (crm_staff.is_ai_agent). */
  assignee_is_ai?: boolean;
  deadline: string | null;
  due_at: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  status: string;
  status_label: string;
  sla_code: string;
  sla_label: string;
  sla_pct: number | null;
  acceptance: string;
  notes: string;
  blocker: string;
  adjusted?: boolean;
  adjusted_note?: string;
  hours?: MxActual;
  files?: MxSourcedFile[];
};

export type MxItemKind = 'content' | 'media' | 'ads' | 'crm';

export type MxItemStaffing = {
  assignee_staff_id: number | null;
  assignee_name: string;
  source_kind: 'task' | 'item_code' | 'title' | 'group' | 'none';
  source_label: string;
  fallback: boolean;
  task_id: number | null;
  deadline: string | null;
  due_locked: boolean;
  group_people?: Array<{ staff_id: number; name: string }>;
};

export type MxItem = {
  id: number;
  kind: MxItemKind;
  code: string;
  title: string;
  group_code: string | null;
  task_id: number | null;
  assignee_staff_id: number | null;
  assignee_name: string;
  channel: string;
  format: string;
  status: string;
  status_label: string;
  due_date: string | null;
  handoff_date: string | null;
  publish_at: string | null;
  cost_vnd: number;
  notes: string;
  data: Record<string, unknown>;
  brief: Record<string, Record<string, string>>;
  updated_at: string | null;
  staffing?: MxItemStaffing;
  actuals?: {
    spend?: MxActual;
    leads?: MxActual;
    conversions?: MxActual;
    publish_at?: MxActual;
    actual?: MxActual;
    converted?: MxActual;
  };
  files?: MxSourcedFile[];
  review_status: 'pending' | 'approved' | 'returned' | null;
  review_label: string;
  latest_version: number;
};

export type MxSubmission = {
  id: number;
  item_id: number | null;
  task_id: number | null;
  item_kind: string | null;
  item_title: string;
  deliverable_code: string;
  version: number;
  file_name: string;
  file_url: string;
  has_file: boolean;
  byte_size: number;
  note: string;
  status: 'pending' | 'approved' | 'returned';
  status_label: string;
  submitted_by: string;
  submitted_at: string | null;
  reviewed_by: string;
  reviewed_at: string | null;
  review_note: string;
};

export type MxException = {
  id: number;
  task_id: number | null;
  task_code: string;
  task_title: string;
  kind: 'deadline' | 'staff';
  kind_label: string;
  current_value: string;
  requested_value: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  status_label: string;
  requested_by: string;
  requested_at: string | null;
  decided_by: string;
  decided_at: string | null;
  decision_note: string;
};

export type MxBudget = {
  contract_cap_vnd: number | null;
  ads_planned_vnd: number;
  production_planned_vnd: number;
  total_planned_vnd: number;
  ads_spent_vnd: number;
  production_spent_vnd: number;
  total_spent_vnd: number;
  remaining_vnd: number | null;
  burn_pct: number | null;
  over_cap: boolean;
  over_plan?: boolean;
  over_spend_cap?: boolean;
  ads_spend_source?: 'campaign_spend_vnd';
  ads_actual?: MxActual | null;
  by_channel: Array<{ channel: string; planned_vnd: number; allocated_vnd: number; spent_vnd: number; remaining_vnd: number; burn_pct: number | null }>;
  production_lines: Array<{ code: string; title: string; kind: string; planned_vnd: number }>;
  entries: Array<{ id: number; category: string; category_label: string; channel: string; amount_vnd: number; spent_on: string | null; note: string; created_by: string }>;
  mp_budget: Record<string, unknown>;
};

export type MxKpi = {
  id: number;
  source: 'mp' | 'extra' | 'estimate';
  locked: boolean;
  group_name: string;
  name: string;
  unit: string;
  target: string;
  target_num: number | null;
  actual_num: number | null;
  achieved_pct: number | null;
  period: string;
  note: string;
  updated_by: string;
  updated_at: string | null;
  actual?: MxActual;
};

export type MxTeamMember = {
  staff_id: number;
  name: string;
  position_code: string;
  position_name: string;
  open_tasks: number;
  open_hours: number;
  overdue_tasks: number;
  project_count: number;
  reserved_items: number;
  reserved_hours: number;
  status: 'ranh' | 'vua' | 'ban' | 'qua_tai';
  status_label: string;
  project_tasks: number;
  project_open: number;
  project_hours: number;
  project_items: number;
  is_leader: boolean;
  inactive?: boolean;
};

export type MxScopeGroup = {
  group_code: string;
  group_name: string;
  items: Array<{ uid: string; item_code: string; title: string; qty: number; planned_hours: number; assignee_name: string; deadline: string | null; acceptance: string; notes: string }>;
};

export type MxReportRow = {
  key: string;
  label: string;
  plan: number;
  actual: number;
  unit: string;
  source: string;
  status: string;
  pct: number | null;
};

export type MxBundle = {
  lead: { id: number; name: string; contact_name: string; company_name: string; phone: string; email: string; am_name: string; created_at: string | null; href: string };
  contract: MxContractMeta;
  plan: MxPlanMeta;
  state: MxState;
  gate_required: boolean;
  activation: MxActivation;
  viewer: MxViewer;
  timeline: MxTimelineStep[];
  cards: MxCards;
  sections: Record<string, { content?: Record<string, unknown>; owner_name?: string; status?: string }> | null;
  section_meta: Record<string, unknown>;
  section_keys: string[];
  groups: Array<{ code: string; name: string; lane: string; task_count: number; scope_count: number }>;
  scope: MxScopeGroup[];
  tasks: MxTask[];
  task_stats: { total: number; cho_nhan: number; dang_lam: number; cho_duyet: number; can_sua: number; hoan_thanh: number; qua_han: number; canh_bao: number; sap_tre: number };
  team: MxTeamMember[];
  modules?: { content: boolean; media: boolean; calendar: boolean; ads: boolean; crm: boolean };
  plan_channels?: string[];
  crm_info?: { sla: string; cpl: number | null; sources: string };
  client_ads?: { spend: MxActual; leads: MxActual; conversions: MxActual } | null;
  items: Record<MxItemKind, MxItem[]>;
  calendar: Array<{ item_id: number; deliverable_code: string; kind: string; title: string; channel: string; format: string; publish_at: string | null; assignee_name: string; ready: boolean; review_label: string; status_label: string }>;
  submissions: MxSubmission[];
  exceptions: MxException[];
  budget: MxBudget;
  kpis: MxKpi[];
  report: { rows: MxReportRow[]; generated_at: string };
  staff_options: Array<{ id: number; name: string; position_code: string; status: string; status_label: string; open_tasks: number }>;
  item_status_labels: Record<string, string>;
};

export type StaffWorkloadRow = {
  staff_id: number;
  name: string;
  position_code: string;
  position_name: string;
  open_tasks: number;
  open_hours: number;
  overdue_tasks: number;
  project_count: number;
  reserved_items: number;
  reserved_hours: number;
  status: 'ranh' | 'vua' | 'ban' | 'qua_tai';
  status_label: string;
};

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

async function mxFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init?.body && typeof init.body === 'string') headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API_BASE}${path}`, { ...init, cache: 'no-store', headers: { ...headers, ...((init?.headers as Record<string, string>) ?? {}) } });
  const body = await parseJson<T & { error?: string; message?: string | string[]; code?: string }>(res);
  if (!res.ok) {
    const msg = body.error ?? (Array.isArray(body.message) ? body.message.join(', ') : body.message) ?? 'Yêu cầu thất bại';
    throw new ApiError(String(msg), res.status, body.code);
  }
  return body;
}

const base = '/api/crm/execution';
const json = (v: unknown) => JSON.stringify(v ?? {});

export const fetchExecutionSummary = (t: string, leadId: number) => mxFetch<MxSummary>(t, `${base}/lead/${leadId}/summary`);
export const fetchExecutionBundle = (t: string, leadId: number) => mxFetch<MxBundle>(t, `${base}/lead/${leadId}`);
export const activateExecution = (t: string, leadId: number) =>
  mxFetch<{ already?: boolean; execution_href: string; summary: MxSummary }>(t, `${base}/lead/${leadId}/activate`, { method: 'POST', body: '{}' });

export const syncExecutionFromPlan = (t: string, leadId: number) =>
  mxFetch<{
    added_count: number;
    removed_from_plan: Array<{ task_id: number; title: string; status: string }>;
    bundle: MxBundle;
  }>(t, `${base}/lead/${leadId}/sync-from-plan`, { method: 'POST', body: '{}' });

export const createExecutionItem = (t: string, leadId: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/lead/${leadId}/items`, { method: 'POST', body: json(body) });
export const patchExecutionItem = (t: string, id: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/items/${id}`, { method: 'PATCH', body: json(body) });
export const deleteExecutionItem = (t: string, id: number) => mxFetch<MxBundle>(t, `${base}/items/${id}`, { method: 'DELETE' });

export const patchExecutionTask = (t: string, id: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/tasks/${id}`, { method: 'PATCH', body: json(body) });

export function createExecutionSubmission(
  t: string,
  leadId: number,
  input: { item_id?: number | null; task_id?: number | null; deliverable_code?: string; note?: string; file_url?: string; file?: File | null },
) {
  const fd = new FormData();
  if (input.item_id) fd.set('item_id', String(input.item_id));
  if (input.task_id) fd.set('task_id', String(input.task_id));
  if (input.deliverable_code) fd.set('deliverable_code', input.deliverable_code);
  if (input.note) fd.set('note', input.note);
  if (input.file_url) fd.set('file_url', input.file_url);
  if (input.file) fd.set('file', input.file);
  return mxFetch<MxBundle>(t, `${base}/lead/${leadId}/submissions`, { method: 'POST', body: fd });
}
export const reviewExecutionSubmission = (t: string, id: number, decision: 'approve' | 'return', note: string) =>
  mxFetch<MxBundle>(t, `${base}/submissions/${id}/review`, { method: 'POST', body: json({ decision, note }) });

export const createExecutionException = (t: string, leadId: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/lead/${leadId}/exceptions`, { method: 'POST', body: json(body) });
export const decideExecutionException = (t: string, id: number, decision: 'approve' | 'reject', note: string) =>
  mxFetch<MxBundle>(t, `${base}/exceptions/${id}/decide`, { method: 'POST', body: json({ decision, note }) });

export const addExecutionBudgetEntry = (t: string, leadId: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/lead/${leadId}/budget-entries`, { method: 'POST', body: json(body) });
export const deleteExecutionBudgetEntry = (t: string, id: number) =>
  mxFetch<MxBundle>(t, `${base}/budget-entries/${id}`, { method: 'DELETE' });

export const addExecutionKpi = (t: string, leadId: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/lead/${leadId}/kpis`, { method: 'POST', body: json(body) });
export const patchExecutionKpi = (t: string, id: number, body: Record<string, unknown>) =>
  mxFetch<MxBundle>(t, `${base}/kpis/${id}`, { method: 'PATCH', body: json(body) });
export const deleteExecutionKpi = (t: string, id: number) => mxFetch<MxBundle>(t, `${base}/kpis/${id}`, { method: 'DELETE' });

export async function fetchStaffWorkload(t: string, excludePlanId?: number | null): Promise<StaffWorkloadRow[]> {
  const qs = excludePlanId ? `?exclude_plan_id=${excludePlanId}` : '';
  const out = await mxFetch<{ staff: StaffWorkloadRow[] }>(t, `/api/crm/marketing-plans/staff-workload${qs}`);
  return out.staff ?? [];
}

async function downloadBlob(t: string, path: string, fallbackName: string) {
  const res = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${t}` }, cache: 'no-store' });
  if (!res.ok) throw new ApiError('Tải file thất bại', res.status);
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') ?? '';
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
  const name = m ? decodeURIComponent(m[1]) : fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const downloadExecutionReportCsv = (t: string, leadId: number) =>
  downloadBlob(t, `${base}/lead/${leadId}/report.csv`, `bao-cao-trien-khai-lead-${leadId}.csv`);
export const downloadExecutionSubmissionFile = (t: string, id: number, name: string) =>
  downloadBlob(t, `${base}/submissions/${id}/file`, name || `submission-${id}`);

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */

/** "20.000.000", "20000000", "12,5" → number. Same rules as the API parser. */
export function parseViAmount(value: unknown): number | null {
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

export function formatViInput(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '';
  return Math.round(n).toLocaleString('vi-VN');
}

export function fmtVnd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `${Math.round(n).toLocaleString('vi-VN')} đ`;
}

export function fmtShortVnd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n === 0) return '0 đ';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toLocaleString('vi-VN', { maximumFractionDigits: 2 })} tỷ`;
  if (abs >= 1e6) return `${(n / 1e6).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} tr`;
  return `${Math.round(n).toLocaleString('vi-VN')} đ`;
}

export function fmtDate(v: string | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v.length === 10 ? `${v}T00:00:00+07:00` : v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function fmtDateTime(v: string | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** datetime-local value in Saigon time */
export function toLocalInput(v: string | null | undefined): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const s = new Date(d.getTime() + 7 * 3600 * 1000).toISOString();
  return s.slice(0, 16);
}

export function slaTone(code: string): 'ok' | 'warn' | 'alert' | 'late' | 'review' | 'done' | 'muted' {
  switch (code) {
    case 'dung_han':
      return 'ok';
    case 'sap_tre':
      return 'warn';
    case 'canh_bao':
      return 'alert';
    case 'qua_han':
      return 'late';
    case 'cho_duyet':
      return 'review';
    case 'hoan_thanh':
      return 'done';
    default:
      return 'muted';
  }
}

export function workloadTone(status: string): 'ok' | 'warn' | 'alert' | 'late' {
  if (status === 'ranh') return 'ok';
  if (status === 'vua') return 'warn';
  if (status === 'ban') return 'alert';
  return 'late';
}
