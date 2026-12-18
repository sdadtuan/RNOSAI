/**
 * API client cho các trang GĐ2 C21 (Trust Score, Shadow, Backtest, Sức khoẻ agent, Chat, Bộ nhớ khách,
 * Báo cáo khách, thẻ GĐ2 trên Trung tâm agent). Chỉ gửi Bearer token; tenant, quyền và phạm vi khách do
 * máy chủ quyết định. Chỉ đọc: không có hàm nào ghi dữ liệu hay gửi lên Meta. Chat dùng mô hình giả.
 */
import { consoleCall, type ClientOption } from '@/lib/meta-agent/console';
import { NOT_SET, type Labelled } from '@/lib/meta-agent/recommendations';

export type Access = { scope: string };
export type Setting = { key: string; value: unknown };
export type Rate = { value: number | null; n: number };

export type TrustRow = {
  id: string;
  client_id: string;
  client_name: string | null;
  ad_account_id: string;
  action_type: string;
  score_date: string;
  acceptance_rate: string | null;
  improve_72h_rate: string | null;
  rollback_rate: string | null;
  shadow_agreement_rate: string | null;
  n_acceptance: number;
  n_improvement: number;
  n_rollback: number;
  n_decisions: number;
  n_shadow: number;
  n_shadow_no_action: number;
  score: string | null;
  weak_indicator: boolean;
  eligible: boolean;
  reason: string;
  cb11_marked: boolean;
  cb11_reason: string;
};
export type TrustBody = { rows: TrustRow[]; thresholds: Setting[]; max_level: unknown; clients: ClientOption[]; access: Access };

export type ShadowRow = {
  id: string;
  client_id: string;
  client_name: string | null;
  object_ref: string;
  action: string;
  proposed_at: string | null;
  matched: boolean;
  agreement: boolean | null;
};
export type ShadowBody = {
  rows: ShadowRow[];
  summary: { total: number; matched: number; agreed: number; days: number; agreement: Rate };
  thresholds: Setting[];
  clients: ClientOption[];
  access: Access;
};

export type BacktestRow = {
  id: string;
  client_id: string;
  client_name: string | null;
  ad_account_id: string;
  rule_or_playbook: string;
  code_version: string;
  period_start: string | null;
  period_end: string | null;
  metrics: unknown;
  passed: boolean | null;
  reason: string;
  l2_ready: boolean;
  run_at: string | null;
};
export type BacktestBody = { rows: BacktestRow[]; thresholds: Setting[]; max_level: unknown; clients: ClientOption[]; access: Access };

export type HealthBody = {
  runs: Array<{ status: string; n: number }>;
  recent: Array<{ id: string; playbook_code: string; status: string; decision: string | null; started_at: string | null; finished_at: string | null; failed: boolean }>;
  roles: Array<{ role_name: string; verdict: string; n: number }>;
  verifier: Array<{ report_kind: string; total: number; blocked: number }>;
  llm: { by_role: Array<{ role_name: string; usage_kind: string; calls: number; cost_usd: string }>; tenant_month_usd: string; tenant_month_cap_usd: number | null };
  access: Access;
};

export type ChatQuotaState = 'ok' | 'warn' | 'light_only' | 'stopped' | null;
export type ChatQuota = { role: string; cap_usd: number | null; spent_usd: string; ratio: number | null; state: ChatQuotaState };
export type ChatInfo = {
  quota: ChatQuota[];
  state: ChatQuotaState;
  thresholds: { warn: number | null; light_only: number | null; stop: number | null };
  clients: ClientOption[];
  mode: string;
  model_selectable: false;
  writes: false;
  access: Access;
};
export type ChatAnswer = { answer: string; facts: Array<{ label: string; value: number }>; mode: string; writes: false; saved: false; state: ChatQuotaState };

export type MemoryRow = {
  id: string;
  client_id: string;
  client_name: string | null;
  kind: string;
  source: string;
  source_ref: string;
  version: number;
  retention_until: string | null;
  created_at: string | null;
  summary: string | null;
};
export type MemoryBody = { rows: MemoryRow[]; kinds: string[]; settings: Setting[]; clients: ClientOption[]; access: Access };

export type Effectiveness = { total: number; accepted: number; rejected: number; postponed: number; pending: number; expired: number; acceptance: Rate };
export type TrustSummary = { rows: number; scored: number; eligible: number; weak: number };
export type ReportMetric = { key: string; current: string | number | null; previous: string | number | null; kind: 'money' | 'count' };
export type ReportChange = {
  type: string;
  object_id: string;
  old: string | number | null;
  new: string | number | null;
  reason: string | null;
  playbook_code: string | null;
  decision: string;
  roles: string[];
  weak_label: string | null;
};
export type ClientReport = {
  client_id: string;
  client_name: string | null;
  period: string;
  week: { from: string; to: string; previous_from: string; previous_to: string };
  timezone: unknown;
  brand: { name: string | null; color: string | null };
  summary: { currency: string | null; mixed_currency: boolean; rows: ReportMetric[] };
  changes: ReportChange[];
  why: string[] | null;
  result: { text: string | null; weak: boolean };
  next_steps: Array<{ type: string; object_id: string; reason: string | null }>;
  verifier: { status: string };
  sections: Array<{ key: string; text: string | null }>;
  effectiveness: Effectiveness;
  trust: TrustSummary;
  source: string;
  sent: false;
};
export type ClientReportBody = { report: ClientReport | null; clients: ClientOption[]; access: Access };

export type DashboardCard = {
  proposals: { total: number; pending: number; acceptance: Rate };
  trust: TrustSummary;
  llm_month_usd: string | null;
  access: Access & { can_view_llm: boolean };
};

const qs = (filter: Record<string, string | undefined>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
  const text = params.toString();
  return text ? `?${text}` : '';
};

export const fetchTrust = (token: string, filter: { client_id?: string } = {}) => consoleCall<TrustBody>(token, `/trust${qs(filter)}`);
export const fetchShadow = (token: string, filter: { client_id?: string } = {}) => consoleCall<ShadowBody>(token, `/shadow${qs(filter)}`);
export const fetchBacktest = (token: string, filter: { client_id?: string } = {}) => consoleCall<BacktestBody>(token, `/backtest${qs(filter)}`);
export const fetchAgentHealth = (token: string) => consoleCall<HealthBody>(token, '/agent-health');
export const fetchChatInfo = (token: string) => consoleCall<ChatInfo>(token, '/chat');
export const askChat = (token: string, payload: { question: string; client_id?: string }) =>
  consoleCall<ChatAnswer>(token, '/chat', { method: 'POST', body: JSON.stringify(payload) });
export const fetchMemory = (token: string, filter: { client_id?: string; kind?: string } = {}) => consoleCall<MemoryBody>(token, `/memory${qs(filter)}`);
export const fetchClientReport = (token: string, filter: { client_id?: string } = {}) =>
  consoleCall<ClientReportBody>(token, `/reports/client${qs(filter)}`);
export const fetchDashboardCard = (token: string) => consoleCall<DashboardCard>(token, '/dashboard-card');

/* ---------- Hiển thị ---------- */

export const NOT_ENOUGH = 'Chưa đủ dữ liệu';

/** Tỷ lệ dạng chuỗi số từ máy chủ ("0.5") thành "50%". Null là chưa có mẫu, không phải 0%. */
export function ratioText(value: string | number | null | undefined, empty = NOT_ENOUGH): string {
  if (value === null || value === undefined || value === '') return empty;
  const n = Number(value);
  if (!Number.isFinite(n)) return empty;
  return `${Math.round(n * 1000) / 10}%`;
}

/** Tỷ lệ kèm cỡ mẫu: "50% (n = 2)". Không có mẫu thì "Chưa đủ dữ liệu (n = 0)". */
export function rateText(rate: Rate | null | undefined): string {
  if (!rate) return NOT_ENOUGH;
  return `${ratioText(rate.value)} (n = ${rate.n})`;
}

/** Ngưỡng từ policy_params: null thì "Chưa chốt". Tỷ lệ (0..1) hiện dạng %. */
export function settingText(setting: Setting | undefined, kind: 'ratio' | 'number' = 'number', unit = ''): string {
  if (!setting || setting.value === null || setting.value === undefined || setting.value === '') return NOT_SET;
  if (typeof setting.value === 'string' || typeof setting.value === 'number') {
    if (kind === 'ratio') return ratioText(setting.value, NOT_SET);
    return `${setting.value}${unit}`;
  }
  if (typeof setting.value === 'boolean') return setting.value ? 'Có' : 'Không';
  return JSON.stringify(setting.value);
}

export function findSetting(list: Setting[] | undefined, key: string): Setting | undefined {
  return (list ?? []).find((item) => item.key === key);
}

export function scoreView(score: string | null): Labelled {
  if (score === null || score === undefined || score === '') return { label: NOT_SET, tone: 'muted' };
  return { label: ratioText(score, NOT_SET), tone: 'info' };
}

export function agreementView(row: Pick<ShadowRow, 'matched' | 'agreement'>): Labelled {
  if (!row.matched || row.agreement === null) return { label: 'Chưa có quyết định thật', tone: 'muted' };
  return row.agreement ? { label: 'Trùng quyết định', tone: 'ok' } : { label: 'Khác quyết định', tone: 'warn' };
}

export function passedView(passed: boolean | null): Labelled {
  if (passed === null || passed === undefined) return { label: NOT_SET, tone: 'muted' };
  return passed ? { label: 'Đạt', tone: 'ok' } : { label: 'Không đạt', tone: 'error' };
}

const MEMORY_KIND: Record<string, string> = {
  goal: 'Mục tiêu',
  banned_term_ref: 'Từ cấm (tham chiếu)',
  seasonality_ref: 'Mùa vụ (tham chiếu)',
  experiment_ref: 'Thử nghiệm (tham chiếu)',
  decision: 'Quyết định đã có',
};
export const memoryKindLabel = (kind: string) => MEMORY_KIND[kind] ?? kind;

const SECTION_LABEL: Record<string, string> = {
  what_changed: 'Đã đổi gì',
  why: 'Vì sao',
  result: 'Kết quả',
  next_step: 'Bước tiếp',
};
export const sectionLabel = (key: string) => SECTION_LABEL[key] ?? key;

const RUN_STATUS: Record<string, string> = { running: 'Đang chạy', completed: 'Hoàn tất', cancelled: 'Đã huỷ', failed: 'Lỗi' };
export const runStatusLabel = (status: string) => RUN_STATUS[status] ?? status;

export function chatStateView(state: ChatQuotaState): Labelled {
  if (state === 'ok') return { label: 'Trong hạn mức', tone: 'ok' };
  if (state === 'warn') return { label: 'Cảnh báo', tone: 'warn' };
  if (state === 'light_only') return { label: 'Chỉ dùng mô hình nhẹ', tone: 'warn' };
  if (state === 'stopped') return { label: 'Đã hết hạn mức', tone: 'error' };
  return { label: NOT_SET, tone: 'muted' };
}

/**
 * Số tiền kiểu Việt Nam theo tiền tệ của ad account: VND là "130.000 ₫", tiền khác dùng ký hiệu của nó
 * ("1.234,50 US$"). Thiếu số hoặc thiếu tiền tệ thì "Chưa đủ dữ liệu", không đoán tiền tệ.
 */
export function money(value: string | number | null | undefined, currency: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return NOT_ENOUGH;
  const n = Number(value);
  const code = (currency ?? '').trim().toUpperCase();
  if (!Number.isFinite(n) || !/^[A-Z]{3}$/.test(code)) return NOT_ENOUGH;
  if (code === 'VND') return `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 }).format(Math.round(n))} ₫`;
  return new Intl.NumberFormat('vi-VN', { style: 'currency', currency: code }).format(n);
}

export function countText(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return NOT_ENOUGH;
  const n = Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat('vi-VN').format(n) : NOT_ENOUGH;
}

const METRIC_LABEL: Record<string, string> = {
  spend: 'Chi tiêu',
  leads: 'Lead (CRM)',
  cpl: 'CPL',
  cpql: 'CPQL (lead đạt ngưỡng điểm)',
  revenue: 'Doanh thu deal',
};
export const metricLabel = (key: string) => METRIC_LABEL[key] ?? key;

/** Một ô của bảng Tóm tắt. CPQL cần ngưỡng điểm lead chưa chốt nên luôn "Chưa chốt". */
export function metricText(metric: ReportMetric, which: 'current' | 'previous', currency: string | null): string {
  if (metric.key === 'cpql') return NOT_SET;
  const value = metric[which];
  return metric.kind === 'money' ? money(value, currency) : countText(value);
}

function dayMonth(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${d}/${m}`;
}

/** "Báo cáo tuần 08/12 – 14/12/2026". */
export function weekLabel(week: { from: string; to: string } | null | undefined): string {
  if (!week?.from || !week?.to) return NOT_SET;
  return `${dayMonth(week.from)} – ${dayMonth(week.to)}/${week.to.slice(0, 4)}`;
}

const OBJECT_STATE: Record<string, string> = { active: 'Đang chạy', pause: 'Tạm dừng', paused: 'Tạm dừng' };

/** "5.000.000 ₫ → 4.600.000 ₫" hoặc "Đang chạy → Tạm dừng". Thiếu một đầu thì "Chưa chốt". */
export function changeText(change: Pick<ReportChange, 'old' | 'new'>, currency: string | null): string {
  const show = (value: string | number | null) => {
    if (value === null || value === '') return null;
    if (typeof value === 'number') return currency ? money(value, currency) : countText(value);
    return OBJECT_STATE[value.toLowerCase()] ?? value;
  };
  const from = show(change.old);
  const to = show(change.new);
  return from && to ? `${from} → ${to}` : NOT_SET;
}

const ROLE_LABEL: Record<string, string> = {
  admin_tenant: 'Admin',
  approver: 'Approver',
  media_buyer: 'Media buyer',
  account_manager: 'Account manager',
};

/** "Agent (PB-04) đề xuất · Approver duyệt, làm thủ công". Chỉ vai trò, không tên hay mã người. */
export function whoText(change: Pick<ReportChange, 'playbook_code' | 'roles'>): string {
  const agent = change.playbook_code ? `Agent (${change.playbook_code}) đề xuất` : 'Agent đề xuất';
  const roles = change.roles.map((role) => ROLE_LABEL[role] ?? role);
  return `${agent} · ${roles.length ? roles.join(', ') : 'Người duyệt'} duyệt, làm thủ công`;
}

/** Huy hiệu Verifier của báo cáo. Chưa có lần kiểm theo khách thì không bao giờ hiện "số khớp". */
export function verifierView(status: string | null | undefined): Labelled {
  if (status === 'ok') return { label: 'Verifier: số khớp DB ✓', tone: 'ok' };
  if (status === 'mismatch') return { label: 'Verifier: số không khớp', tone: 'error' };
  return { label: 'Verifier: chưa kiểm báo cáo này', tone: 'muted' };
}

/** Chữ viết tắt của tên white-label cho ô logo. Không tải ảnh logo từ ngoài. */
export function brandInitials(name: string | null | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '—';
  return words
    .slice(0, 2)
    .map((word) => word.charAt(0).toLocaleUpperCase('vi-VN'))
    .join('');
}

/** Viết hoa chữ đầu để hiển thị; dữ liệu gốc giữ nguyên. */
export function upperFirst(text: string | null | undefined): string {
  const value = (text ?? '').trim();
  return value ? value.charAt(0).toLocaleUpperCase('vi-VN') + value.slice(1) : '';
}

export function usd(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return NOT_SET;
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : NOT_SET;
}
