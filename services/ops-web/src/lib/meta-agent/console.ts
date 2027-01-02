/**
 * API client cho các trang GĐ2 C20 (Cài đặt agent, Pre-flight, Luật AUD đầy đủ).
 * Trình duyệt chỉ gửi Bearer token. Quyền, tenant và phạm vi khách do máy chủ quyết định từ phiên đăng nhập;
 * không có header quyền, không có mã tenant, không có người thực hiện trong body.
 * Không có hàm nào ghi lên Meta.
 */
import { META_API_BASE } from '@/lib/meta/api';
import { NOT_SET, type Labelled } from '@/lib/meta-agent/recommendations';

export type ConsoleFailureKind = 'flag_off' | 'forbidden' | 'tenant' | 'auth' | 'validation' | 'conflict' | 'error';

export class ConsoleApiError extends Error {
  constructor(
    readonly kind: ConsoleFailureKind,
    readonly code: string,
    readonly status: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'ConsoleApiError';
  }
}

const BASE = '/api/v1/meta-agent';
/** GĐ3 D13: máy chủ trả 404 với các mã này khi cờ nhóm route tắt, trước khi đọc DB. */
export const GD3_FLAG_OFF_CODES = [
  'gd3_cr_disabled',
  'gd3_approval_disabled',
  'gd3_executor_disabled',
  'gd3_rollback_disabled',
  'gd3_kill_switch_disabled',
  'gd3_breakers_disabled',
  'gd3_policy_disabled',
  'gd3_l2_disabled',
  'gd3_l3_disabled',
  'gd3_token_disabled',
  'portal_summary_disabled',
] as const;

const FLAG_OFF_CODES = new Set<string>([
  ...GD3_FLAG_OFF_CODES,
  'content_planning_disabled',
  'content_generation_disabled',
  'content_claim_verifier_disabled',
  'content_compliance_disabled',
  'asset_generation_disabled',
  'settings_disabled',
  'llm_disabled',
  'preflight_disabled',
  'audit_full_disabled',
  'trust_disabled',
  'shadow_disabled',
  'backtest_disabled',
  'agent_health_disabled',
  'chat_disabled',
  'memory_disabled',
  'client_report_disabled',
  'gd2_dashboard_disabled',
  'content_channel_connect_disabled',
  'content_insights_disabled',
]);

type Envelope = Record<string, unknown> & { ok?: boolean; error?: string; message?: string };

function classify(status: number, code: string): ConsoleFailureKind {
  if (FLAG_OFF_CODES.has(code)) return 'flag_off';
  if (status === 401) return 'auth';
  if (code === 'tenant_scope_denied' || code === 'tenant_ambiguous') return 'tenant';
  if (status === 403) return 'forbidden';
  if (status === 400) return 'validation';
  if (status === 409) return 'conflict';
  return 'error';
}

const call = <T = Envelope,>(token: string, path: string, init: RequestInit = {}) => consoleCall<T>(token, path, init);

/** Gọi API meta-agent với Bearer. Dùng chung cho C20 và C21. */
export async function consoleCall<T = Envelope>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${META_API_BASE}${BASE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  let body: Envelope = {};
  try {
    body = (await res.json()) as Envelope;
  } catch {
    body = {};
  }
  if (!res.ok) {
    const code = String(body.error ?? body.message ?? `http_${res.status}`);
    throw new ConsoleApiError(classify(res.status, code), code, res.status, body);
  }
  if (body.ok === false) {
    const code = String(body.error ?? 'error');
    throw new ConsoleApiError(classify(res.status, code), code, res.status, body);
  }
  return body as T;
}

/* ---------- Kiểu dữ liệu ---------- */

export type ClientOption = { id: string; name: string };

export type SettingsAccess = {
  scope: string;
  can_manage_autonomy: boolean;
  can_lower_autonomy: boolean;
  can_edit_playbooks: boolean;
  can_write_pins: boolean;
  can_view_roles: boolean;
  can_view_llm: boolean;
  audit_log_enabled: boolean;
  /** null = `autonomy.max_level` chưa có trong policy_params ("Chưa chốt"); khi đó chỉ ghi được L0. */
  max_level: string | null;
};
export type SettingsOverview = { access: SettingsAccess; llm_flag_enabled: boolean };
export type AutonomyRow = { id: string; client_id: string; client_name: string | null; ad_account_id: string; level: string; created_at: string | null };
export type PlaybookRow = { id: string; client_id: string; client_name: string | null; playbook_code: string; enabled: boolean; max_level: string };
export type PinRow = { id: string; client_id: string; client_name: string | null; object_id: string; until_at: string | null; created_at: string | null };
export type ParamRow = { key: string; value: unknown; source: string; status: string };
export type RoleTemplate = { role_code: string; caps: string[] };
export type RoleAssignment = { role_code: string; display_name: string };
export type LlmRoleRow = { role_name: string; usage_kind: string; calls: number; cost_usd: string; tokens: number };
export type LlmCap = { key: string; value: unknown; status: string };
export type LlmCapState = 'ok' | 'warn' | 'light_only' | 'stopped' | null;
export type LlmThresholds = { warn: number | null; light_only: number | null; stop: number | null };
export type LlmTenantUsage = { key: string; spent_usd: string; cap_usd: number | null; ratio: number | null; state: LlmCapState };
export type LlmRoleQuota = { role: string; cap_usd: number | null; top_user_usd: string; users: number; ratio: number | null; state: LlmCapState };
export type ListBody<T> = { rows: T[]; clients: ClientOption[]; access: SettingsAccess };

export type PreflightCheck = {
  id: string;
  client_id: string;
  client_name: string | null;
  object_ref: string;
  ruleset_version: string | null;
  verdict: string;
  results: unknown;
  checked_at: string | null;
};
export type PreflightConfig = {
  client_id: string;
  client_name: string | null;
  industry: string | null;
  status: string | null;
  domain_count: number | null;
  location_count: number | null;
};
export type PreflightBody = {
  checks: PreflightCheck[];
  summary: Record<string, number>;
  config: PreflightConfig[];
  dictionary: Array<{ client_id: string; severity: string; terms: number }>;
  clients: ClientOption[];
  access: { scope: string };
};

export type AuditFinding = { id: string; code: string; severity: string; object_id: string; evidence: string; unconfigured: boolean; created_at: string | null };
export type AuditFullBody = {
  findings: AuditFinding[];
  health: { score: string | null; by_group: unknown; rank_label: string | null; created_at: string | null } | null;
  truncated: boolean;
  access: { scope: string; can_export: boolean; audit_log_enabled: boolean };
};

/* ---------- Gọi API ---------- */

const arr = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

function listBody<T>(body: Envelope): ListBody<T> {
  return { rows: arr<T>(body.rows), clients: arr<ClientOption>(body.clients), access: body.access as SettingsAccess };
}

export const fetchSettingsOverview = (token: string) => call<Envelope>(token, '/settings').then((b) => b as unknown as SettingsOverview);
export const fetchAutonomy = (token: string) => call(token, '/settings/autonomy').then((b) => listBody<AutonomyRow>(b));
export const fetchPlaybooks = (token: string) => call(token, '/settings/playbooks').then((b) => listBody<PlaybookRow>(b));
export const fetchPins = (token: string) => call(token, '/settings/pins').then((b) => listBody<PinRow>(b));
export const fetchParams = (token: string) => call(token, '/settings/params').then((b) => arr<ParamRow>(b.rows));
export const fetchRoles = (token: string) =>
  call(token, '/settings/roles').then((b) => ({ templates: arr<RoleTemplate>(b.templates), assignments: arr<RoleAssignment>(b.assignments) }));
export const fetchLlm = (token: string) =>
  call(token, '/settings/llm').then((b) => ({
    month_total_usd: b.month_total_usd == null ? null : String(b.month_total_usd),
    by_role: arr<LlmRoleRow>(b.by_role),
    caps: arr<LlmCap>(b.caps),
    thresholds: (b.thresholds ?? { warn: null, light_only: null, stop: null }) as LlmThresholds,
    tenant: arr<LlmTenantUsage>(b.tenant),
    state: (b.state ?? null) as LlmCapState,
    role_quotas: Array.isArray(b.role_quotas) ? (b.role_quotas as LlmRoleQuota[]) : null,
    model_selectable: b.model_selectable === true,
  }));

export const saveAutonomy = (token: string, payload: { client_id: string; ad_account_id: string; level: string }) =>
  call(token, '/settings/autonomy', { method: 'POST', body: JSON.stringify(payload) });
export const savePlaybook = (token: string, payload: { client_id: string; playbook_code: string; enabled: boolean; max_level: string }) =>
  call(token, '/settings/playbooks', { method: 'PUT', body: JSON.stringify(payload) });
export const addPin = (token: string, payload: { client_id: string; object_id: string; until_at: string | null }) =>
  call(token, '/settings/pins', { method: 'POST', body: JSON.stringify(payload) });
export const endPin = (token: string, id: string) =>
  call(token, `/settings/pins/${encodeURIComponent(id)}`, { method: 'DELETE' });

export function fetchPreflight(token: string, filter: { client_id?: string; verdict?: string } = {}): Promise<PreflightBody> {
  const query = new URLSearchParams();
  if (filter.client_id) query.set('client_id', filter.client_id);
  if (filter.verdict) query.set('verdict', filter.verdict);
  const suffix = query.toString();
  return call(token, `/preflight${suffix ? `?${suffix}` : ''}`).then((b) => ({
    checks: arr<PreflightCheck>(b.checks),
    summary: (b.summary ?? {}) as Record<string, number>,
    config: arr<PreflightConfig>(b.config),
    dictionary: arr<PreflightBody['dictionary'][number]>(b.dictionary),
    clients: arr<ClientOption>(b.clients),
    access: (b.access ?? { scope: 'assigned' }) as { scope: string },
  }));
}

export function fetchAuditFull(token: string, filter: { severity?: string; code?: string } = {}): Promise<AuditFullBody> {
  const query = new URLSearchParams();
  if (filter.severity) query.set('severity', filter.severity);
  if (filter.code) query.set('code', filter.code);
  const suffix = query.toString();
  return call(token, `/audit-full${suffix ? `?${suffix}` : ''}`).then((b) => ({
    findings: arr<AuditFinding>(b.findings),
    health: (b.health ?? null) as AuditFullBody['health'],
    truncated: b.truncated === true,
    access: {
      scope: String((b.access as { scope?: string } | undefined)?.scope ?? 'tenant'),
      can_export: (b.access as { can_export?: boolean } | undefined)?.can_export === true,
      audit_log_enabled: (b.access as { audit_log_enabled?: boolean } | undefined)?.audit_log_enabled !== false,
    },
  }));
}

/** Tải PDF bằng Bearer (không đặt token vào URL). Trả Blob; lỗi trả mã như các API khác. */
export async function fetchAuditPdf(token: string, filter: { severity?: string; code?: string } = {}): Promise<Blob> {
  const query = new URLSearchParams();
  if (filter.severity) query.set('severity', filter.severity);
  if (filter.code) query.set('code', filter.code);
  const suffix = query.toString();
  const res = await fetch(`${META_API_BASE}${BASE}/audit-full/pdf${suffix ? `?${suffix}` : ''}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || type.includes('application/json')) {
    let body: Envelope = {};
    try {
      body = (await res.json()) as Envelope;
    } catch {
      body = {};
    }
    const code = String(body.error ?? body.message ?? `http_${res.status}`);
    throw new ConsoleApiError(classify(res.status, code), code, res.status, body);
  }
  return res.blob();
}

/* ---------- Hiển thị ---------- */

/** Null, rỗng hoặc không có thì "Chưa chốt". Không bịa số, không hiện 0 thay cho chưa có. */
export function showValue(value: unknown): string {
  if (value === null || value === undefined) return NOT_SET;
  if (typeof value === 'string') return value.trim() === '' ? NOT_SET : value;
  if (typeof value === 'boolean') return value ? 'Bật' : 'Tắt';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : NOT_SET;
  try {
    return JSON.stringify(value);
  } catch {
    return NOT_SET;
  }
}

export function levelView(level: string | null | undefined): Labelled {
  const key = String(level ?? '').trim();
  if (key === 'L0') return { label: 'L0 · chỉ đề xuất', tone: 'muted' };
  if (key === 'L1') return { label: 'L1 · cần người duyệt', tone: 'info' };
  return { label: NOT_SET, tone: 'muted' };
}

export function verdictView(verdict: string | null | undefined): Labelled {
  const key = String(verdict ?? '').trim().toUpperCase();
  if (key === 'PASS') return { label: 'PASS', tone: 'ok' };
  if (key === 'WARN') return { label: 'WARN', tone: 'warn' };
  if (key === 'BLOCK') return { label: 'BLOCK', tone: 'error' };
  return { label: NOT_SET, tone: 'muted' };
}

export function severityView(severity: string | null | undefined): Labelled {
  const key = String(severity ?? '').trim().toLowerCase();
  if (key === 'critical') return { label: 'Nghiêm trọng', tone: 'error' };
  if (key === 'high') return { label: 'Cao', tone: 'error' };
  if (key === 'medium') return { label: 'Trung bình', tone: 'warn' };
  if (key === 'low') return { label: 'Thấp', tone: 'info' };
  if (key === 'info') return { label: 'Thông tin', tone: 'muted' };
  return { label: NOT_SET, tone: 'muted' };
}

/** Trạng thái tham số như ptt_meta/policy_params.py ghi: "đã chốt", "null" (chưa chốt), đề xuất chờ duyệt, nguồn bên thứ ba. */
export function paramStatusView(status: string | null | undefined): Labelled {
  const key = String(status ?? '').trim();
  if (key === 'đã chốt') return { label: 'Đã chốt', tone: 'ok' };
  if (key === '' || key === 'null') return { label: NOT_SET, tone: 'muted' };
  if (key.startsWith('mặc định đề xuất')) return { label: 'Đề xuất, chờ duyệt', tone: 'info' };
  if (key === 'nguồn bên thứ ba') return { label: 'Nguồn bên thứ ba', tone: 'iris' };
  return { label: key, tone: 'muted' };
}

/** Các kết quả luật pre-flight: chỉ lấy mã luật và verdict, che email/số điện thoại nếu lẫn vào. */
export function ruleResults(results: unknown): Array<{ rule: string; verdict: string }> {
  if (!Array.isArray(results)) return [];
  return results
    .map((item) => {
      const row = (item ?? {}) as { rule_id?: unknown; verdict?: unknown };
      return { rule: String(row.rule_id ?? '').trim(), verdict: String(row.verdict ?? '').trim().toUpperCase() };
    })
    .filter((row) => row.rule !== '');
}

export function dictionarySummary(
  clientId: string,
  rows: Array<{ client_id: string; severity: string; terms: number }>,
): string {
  const mine = rows.filter((row) => row.client_id === clientId);
  if (mine.length === 0) return NOT_SET;
  return mine.map((row) => `${row.severity}: ${row.terms}`).join(' · ');
}

const ERROR_TEXT: Record<string, string> = {
  missing_cap: 'Bạn không có quyền thực hiện thao tác này.',
  role_forbidden: 'Vai trò của bạn không được xem mục này.',
  lower_only: 'Bạn chỉ được hạ mức tự chủ, không được nâng.',
  level_unchanged: 'Mức này đang được áp dụng, không có gì để đổi.',
  level_not_allowed: 'Mức tự chủ này chưa có ở GĐ2 (chỉ L0 và L1).',
  audit_log_disabled: 'Nhật ký audit đang tắt nên chưa ghi được thay đổi.',
  client_scope_denied: 'Khách này nằm ngoài phạm vi bạn được phân công.',
  ad_account_scope_denied: 'Ad account này không gắn với khách đã chọn trong tenant của bạn.',
  object_scope_denied: 'Đối tượng này không thuộc khách đã chọn (chưa thấy trong dữ liệu đồng bộ của khách).',
  ad_account_mapping_unavailable: 'Chưa kiểm được Ad account thuộc khách nào nên chưa ghi được.',
  object_mapping_unavailable: 'Chưa kiểm được đối tượng thuộc khách nào nên chưa ghi được.',
  audit_scope_tenant_only: 'Chỉ vai trò toàn tenant xem được luật AUD đầy đủ, vì bảng phát hiện chưa gắn với từng khách.',
  client_id_invalid: 'Hãy chọn một khách.',
  ad_account_id_invalid: 'Ad account chỉ gồm chữ, số và dấu gạch dưới.',
  playbook_code_invalid: 'Mã playbook có dạng PB-01.',
  enabled_required: 'Hãy chọn bật hoặc tắt.',
  object_id_invalid: 'Mã đối tượng không hợp lệ.',
  until_at_invalid: 'Ngày hết hạn ghim phải ở tương lai.',
  not_found: 'Không tìm thấy mục trong phạm vi của bạn.',
  tenant_scope_denied: 'Tài khoản chưa được gắn một tenant duy nhất. Liên hệ quản trị.',
  tenant_ambiguous: 'Tài khoản chưa được gắn một tenant duy nhất. Liên hệ quản trị.',
  verdict_unknown: 'Kết quả lọc không hợp lệ.',
  severity_unknown: 'Mức độ lọc không hợp lệ.',
  code_invalid: 'Mã AUD có dạng AUD-01.',
};

export function consoleErrorText(error: unknown, fallback = 'Không tải được dữ liệu. Kiểm tra kết nối rồi thử lại.'): string {
  if (error instanceof ConsoleApiError) {
    if (error.kind === 'flag_off') return 'Tính năng đang tắt.';
    if (error.kind === 'auth') return 'Phiên đăng nhập đã hết. Đăng nhập lại.';
    if (ERROR_TEXT[error.code]) return ERROR_TEXT[error.code];
    if (error.kind === 'forbidden') return 'Bạn không có quyền xem mục này.';
    return fallback;
  }
  return fallback;
}

export type ConsoleFailure = { kind: ConsoleFailureKind; code: string; text: string };

export function toFailure(error: unknown, fallback?: string): ConsoleFailure {
  if (error instanceof ConsoleApiError) return { kind: error.kind, code: error.code, text: consoleErrorText(error, fallback) };
  return { kind: 'error', code: 'network', text: consoleErrorText(error, fallback) };
}

/* ---------- Tham số: tìm và nhóm theo tiền tố ---------- */

/** Tiền tố trước dấu chấm đầu tiên: `llm.`, `autonomy.`, `utm.`… Khoá không có dấu chấm thuộc nhóm của chính nó. */
export function paramGroup(key: string): string {
  const at = key.indexOf('.');
  return at > 0 ? key.slice(0, at) : key;
}

/** Tìm trong tên, giá trị và nguồn (không phân biệt hoa thường), rồi gom theo tiền tố, giữ thứ tự gốc. */
export function groupParams(rows: ParamRow[], needle: string, group = ''): Array<{ group: string; rows: ParamRow[] }> {
  const q = needle.trim().toLowerCase();
  const out = new Map<string, ParamRow[]>();
  for (const row of rows) {
    const name = paramGroup(row.key);
    if (group && name !== group) continue;
    if (q && ![row.key, showValue(row.value), row.source ?? ''].some((text) => String(text).toLowerCase().includes(q))) continue;
    out.set(name, [...(out.get(name) ?? []), row]);
  }
  return [...out.entries()].map(([name, items]) => ({ group: name, rows: items }));
}

/* ---------- LLM: trạng thái hạn mức ---------- */

/** Chữ cho trạng thái do máy chủ tính từ ngưỡng `llm.cap_*_ratio`. null là chưa đủ tham số: "Chưa chốt". */
export function llmStateView(state: LlmCapState): Labelled {
  if (state === 'ok') return { label: 'Trong hạn mức', tone: 'ok' };
  if (state === 'warn') return { label: 'Cảnh báo', tone: 'warn' };
  if (state === 'light_only') return { label: 'Chỉ dùng mô hình nhẹ', tone: 'warn' };
  if (state === 'stopped') return { label: 'Đã dừng', tone: 'error' };
  return { label: NOT_SET, tone: 'muted' };
}

export function percent(ratio: number | null | undefined): string {
  return ratio == null || !Number.isFinite(ratio) ? NOT_SET : `${Math.round(ratio * 100)}%`;
}

/* ---------- Kiểm tra form (hiện lỗi dưới ô nhập) ---------- */

export const AD_ACCOUNT_RE = /^[A-Za-z0-9_]{1,64}$/;
export const PLAYBOOK_RE = /^PB-\d{2}$/;
export const OBJECT_ID_RE = /^[A-Za-z0-9_.:\-]{1,64}$/;

export function validateAdAccount(value: string): string {
  const v = value.trim();
  if (!v) return 'Cần nhập Ad account.';
  return AD_ACCOUNT_RE.test(v) ? '' : ERROR_TEXT.ad_account_id_invalid;
}
export function validatePlaybookCode(value: string): string {
  const v = value.trim().toUpperCase();
  if (!v) return 'Cần nhập mã playbook.';
  return PLAYBOOK_RE.test(v) ? '' : ERROR_TEXT.playbook_code_invalid;
}
export function validateObjectId(value: string): string {
  const v = value.trim();
  if (!v) return 'Cần nhập mã đối tượng.';
  return OBJECT_ID_RE.test(v) ? '' : ERROR_TEXT.object_id_invalid;
}
export function validateClient(value: string): string {
  return value ? '' : 'Cần chọn khách.';
}
/** Ô ngày hết hạn ghim có thể để trống (ghim không thời hạn). Có giá trị thì phải ở tương lai. */
export function validateUntil(value: string, now: Date = new Date()): string {
  if (!value.trim()) return '';
  const at = new Date(value).getTime();
  if (Number.isNaN(at)) return 'Ngày giờ không hợp lệ.';
  return at > now.getTime() ? '' : ERROR_TEXT.until_at_invalid;
}

/**
 * Mức tự chủ được chọn: người chỉ có quyền "hạ" chỉ thấy L0. Máy chủ vẫn kiểm tra; đây chỉ là gợi ý để
 * không hiện nút không dùng được. L2 trở lên không tồn tại ở GĐ2.
 */
/** Mức cao nhất được ghi. Chưa chốt `autonomy.max_level` thì chỉ L0 (giống máy chủ). */
export function writableLevels(maxLevel: string | null | undefined): string[] {
  const max = maxLevel === 'L1' ? 'L1' : 'L0';
  return ['L0', 'L1'].filter((level) => level <= max);
}

export function selectableLevels(access: Pick<SettingsAccess, 'can_manage_autonomy' | 'can_lower_autonomy' | 'max_level'>): string[] {
  const all = writableLevels(access.max_level);
  if (access.can_manage_autonomy) return all;
  return access.can_lower_autonomy ? ['L0'] : [];
}

/** Nút đổi nhanh trên từng dòng: chỉ hiện khi quyền cho phép và mức đích khác mức hiện tại. */
export function levelChangeOptions(
  current: string,
  access: Pick<SettingsAccess, 'can_manage_autonomy' | 'can_lower_autonomy' | 'max_level' | 'audit_log_enabled'>,
): string[] {
  if (!access.audit_log_enabled) return [];
  return selectableLevels(access).filter((level) => level !== current);
}
