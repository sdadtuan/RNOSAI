import { ConsoleApiError, consoleCall } from './console';
import { formatDateTime, NOT_SET, type Labelled, type Tone } from './recommendations';

/* ---------- Vai trò (tenant_role_assignments.role_code) — khớp bảng route của máy chủ ---------- */

const VIEW = ['admin_tenant', 'approver', 'media_buyer', 'account_manager'];
const DECIDE = ['admin_tenant', 'approver', 'media_buyer'];
const PROMOTE = ['admin_tenant', 'approver'];
const ADMIN = ['admin_tenant'];

export type Gd3Action =
  | 'view'
  | 'approve'
  | 'edit_approve'
  | 'reject'
  | 'cancel'
  | 'rollback'
  | 'undo'
  | 'promotion_request'
  | 'promotion_confirm'
  | 'promote_l3'
  | 'fact'
  | 'demote'
  | 'lift_freeze'
  | 'breaker_reset'
  | 'audit'
  | 'tokens';

const ACTION_ROLES: Record<Gd3Action, string[]> = {
  view: VIEW,
  approve: DECIDE,
  edit_approve: DECIDE,
  reject: DECIDE,
  cancel: VIEW,
  rollback: DECIDE,
  undo: DECIDE,
  promotion_request: PROMOTE,
  promotion_confirm: PROMOTE,
  promote_l3: PROMOTE,
  fact: ADMIN,
  demote: DECIDE,
  lift_freeze: PROMOTE,
  breaker_reset: PROMOTE,
  audit: PROMOTE,
  tokens: PROMOTE,
};

export type KillLevel = 'K1' | 'K2' | 'K3' | 'K4' | 'K5';
export const KILL_LEVELS: KillLevel[] = ['K1', 'K2', 'K3', 'K4', 'K5'];
const KILL_ACTIVATE: Record<KillLevel, string[]> = { K1: PROMOTE, K2: DECIDE, K3: DECIDE, K4: DECIDE, K5: DECIDE };
const KILL_DEACTIVATE: Record<KillLevel, string[]> = { K1: ADMIN, K2: PROMOTE, K3: PROMOTE, K4: PROMOTE, K5: PROMOTE };

/** Chỉ để ẩn/hiện nút. Máy chủ vẫn kiểm vai trò và trả 403 nếu không đủ quyền. */
export function gd3Can(roles: readonly string[] | undefined, action: Gd3Action): boolean {
  const have = new Set(roles ?? []);
  return ACTION_ROLES[action].some((role) => have.has(role));
}

export function killCan(roles: readonly string[] | undefined, level: KillLevel, mode: 'activate' | 'deactivate'): boolean {
  const have = new Set(roles ?? []);
  const table = mode === 'activate' ? KILL_ACTIVATE : KILL_DEACTIVATE;
  return (table[level] ?? []).some((role) => have.has(role));
}

/* ---------- Kiểu dữ liệu ---------- */

export type Access = { roles: string[] };
type Ok = { ok: true; access?: Access };

export type CrRow = {
  id: string;
  client_id: string | null;
  status: string;
  risk_level: string | null;
  source: string | null;
  action: string | null;
  change_type: string | null;
  object_level: string | null;
  external_object_id: string | null;
  external_account_id: string | null;
  old_value: unknown;
  new_value: unknown;
  currency: string | null;
  execute_after: string | null;
  expires_at: string | null;
  undo_until: string | null;
  executed_at: string | null;
  verification_status: string | null;
  parent_cr_id: string | null;
  autonomy_level: string | null;
  submitted_by: string | null;
  created_at: string | null;
  updated_at: string | null;
};

export type CrSignature = { approver_id: string; role: string; decision: string; comment: string | null; decided_at: string | null };

export type CrDetail = CrRow & {
  diff: unknown;
  account_timezone: string | null;
  execution_error: string | null;
  policy_version: string | null;
  meta_response: Record<string, unknown> | null;
  items: Array<{ id: string; object_id: string | null; old_value: unknown; new_value: unknown; status: string | null }>;
  signatures: CrSignature[];
  missing_steps: string[][];
  approvers: Record<string, unknown> | null;
  undo_open: boolean;
  rollback_waits_for_person: boolean;
};

export type CrList = Ok & { rows: CrRow[]; next_cursor: string | null };
export type CrDetailReply = Ok & { change_request: CrDetail };
export type CrActionReply = Ok & Record<string, unknown>;

export type GateCondition = { name: string; status: string; reason: string | null; value: unknown; threshold: unknown };
export type GateReply = Ok & { passed: boolean; conditions: GateCondition[] };
export type LedgerRecord = Record<string, unknown> & { id?: string; kind?: string; at?: string; actor_id?: string };
export type LedgerReply = Ok & { records: LedgerRecord[] };
export type PolicyReply = Ok & {
  values: Record<string, unknown>;
  sources: Record<string, unknown>;
  policy_version: string | null;
  cap_violations: unknown[];
  editable: false;
};

export type KillRow = { level: string; scope_id: string | null; reason: string | null; actor: string | null; activated_at: string | null };
export type KillReply = Ok & { k0: { engaged: boolean }; switches: KillRow[]; levels: string[] };
export type BreakerRow = {
  code: string;
  scope: string;
  scope_id: string | null;
  state: string;
  opened_at: string | null;
  reason: string | null;
  updated_at: string | null;
};
export type BreakerCatalog = { code: string; name: string; scopes: string[]; admin_only: boolean; close_rule: string };
export type BreakerReply = Ok & { breakers: BreakerRow[]; catalog: BreakerCatalog[] };

export type AuditRow = {
  seq: number;
  actor: string | null;
  action: string;
  object_ref: string | null;
  request_id: string | null;
  created_at: string | null;
  before_state: unknown;
  after_state: unknown;
};
export type AuditReply = Ok & { rows: AuditRow[]; next_cursor: string | null };

export type TokenRow = {
  client_id: string;
  external_account_id: string;
  display_name: string | null;
  status: string | null;
  token_scopes: string[];
  token_status: string | null;
  token_expires_at: string | null;
  last_token_refresh_at: string | null;
  has_encrypted_token: boolean;
  scope_class: string;
};
export type TokenReply = Ok & { accounts: TokenRow[] };
export type FullAccessEntry = {
  ad_account_id: string | null;
  count: number;
  threshold: number;
  missing: number;
  eligible: boolean;
  window_start: string;
  window_end: string;
  earliest_leaves_at: string | null;
};
export type FullAccessReply = Ok & { total: FullAccessEntry; by_ad_account: FullAccessEntry[] };

/* ---------- Gọi API (qua NestJS; danh tính lấy từ phiên ở máy chủ) ---------- */

function qs(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

const post = <T,>(token: string, path: string, body: Record<string, unknown>) =>
  consoleCall<T>(token, path, { method: 'POST', body: JSON.stringify(body) });

export type CrFilters = { status?: string; client_id?: string; risk_level?: string; ad_account_id?: string; cursor?: string };

export const listChangeRequests = (token: string, filters: CrFilters = {}) =>
  consoleCall<CrList>(token, `/change-requests${qs(filters)}`);

export const getChangeRequest = (token: string, id: string) =>
  consoleCall<CrDetailReply>(token, `/change-requests/${encodeURIComponent(id)}`);

export type CrVerb = 'approve' | 'edit-approve' | 'reject' | 'cancel' | 'rollback' | 'undo';

export const crAction = (token: string, id: string, verb: CrVerb, body: Record<string, unknown> = {}) =>
  post<CrActionReply>(token, `/change-requests/${encodeURIComponent(id)}/${verb}`, body);

export const fetchPolicy = (token: string, params: { client_id?: string; ad_account_id?: string; playbook_code?: string }) =>
  consoleCall<PolicyReply>(token, `/policy/effective${qs(params)}`);

const accountPath = (account: string) => `/autonomy/accounts/${encodeURIComponent(account)}`;

export const fetchL2Gate = (token: string, account: string, clientId: string, actionType: string) =>
  consoleCall<GateReply>(token, `${accountPath(account)}/l2-gate${qs({ client_id: clientId, action_type: actionType })}`);

export const fetchL3Gate = (token: string, account: string, clientId: string, playbook: string) =>
  consoleCall<GateReply>(token, `${accountPath(account)}/l3-gate${qs({ client_id: clientId, playbook_code: playbook })}`);

export const fetchLedger = (token: string, account: string, clientId: string) =>
  consoleCall<LedgerReply>(token, `${accountPath(account)}/ledger${qs({ client_id: clientId })}`);

export type AutonomyVerb = 'promotions' | 'l3' | 'facts' | 'demote' | 'lift-freeze';

export const autonomyAction = (token: string, account: string, verb: AutonomyVerb, body: Record<string, unknown>) =>
  post<CrActionReply>(token, `${accountPath(account)}/${verb}`, body);

export const confirmPromotion = (token: string, account: string, pendingId: string, clientId: string) =>
  post<CrActionReply>(token, `${accountPath(account)}/promotions/${encodeURIComponent(pendingId)}/confirm`, { client_id: clientId });

export const fetchKillSwitches = (token: string) => consoleCall<KillReply>(token, '/kill-switches');

export const killAction = (
  token: string,
  mode: 'activate' | 'deactivate',
  body: { level: KillLevel; reason: string; scope_id?: string; client_id?: string },
) => post<CrActionReply>(token, `/kill-switches/${mode}`, body);

export const fetchBreakers = (token: string) => consoleCall<BreakerReply>(token, '/breakers');

export const resetBreaker = (token: string, body: { code: string; reason: string; scope?: string; scope_id?: string }) =>
  post<CrActionReply>(token, '/breakers/reset', body);

export const fetchGd3Audit = (token: string, params: { action?: string; object_ref?: string; cursor?: string } = {}) =>
  consoleCall<AuditReply>(token, `/gd3-audit${qs(params)}`);

export const fetchDecryptLog = (token: string, params: { object_ref?: string; cursor?: string } = {}) =>
  consoleCall<AuditReply>(token, `/tokens/decrypt-log${qs(params)}`);

export const fetchTokens = (token: string) => consoleCall<TokenReply>(token, '/tokens');

export const fetchFullAccess = (token: string) => consoleCall<FullAccessReply>(token, '/tokens/full-access');

/* ---------- Hiển thị ---------- */

type View = Labelled;

const STATUS: Record<string, View> = {
  DRAFT: { label: 'Nháp', tone: 'muted' },
  POLICY_CHECK: { label: 'Đang kiểm policy', tone: 'info' },
  REJECTED_BY_POLICY: { label: 'Policy chặn', tone: 'error' },
  PENDING_APPROVAL: { label: 'Chờ duyệt', tone: 'warn' },
  EXPIRED: { label: 'Hết hạn', tone: 'muted' },
  REJECTED: { label: 'Đã từ chối', tone: 'error' },
  APPROVED: { label: 'Đã duyệt', tone: 'ok' },
  SCHEDULED: { label: 'Đã lên lịch', tone: 'info' },
  ON_HOLD: { label: 'Tạm giữ', tone: 'warn' },
  CANCELLED: { label: 'Đã huỷ', tone: 'muted' },
  QUEUED: { label: 'Trong hàng chạy', tone: 'info' },
  EXECUTING: { label: 'Đang chạy', tone: 'info' },
  SUCCESS: { label: 'Thành công', tone: 'ok' },
  PARTIAL: { label: 'Một phần', tone: 'warn' },
  FAILED: { label: 'Thất bại', tone: 'error' },
  MONITORING: { label: 'Đang theo dõi', tone: 'info' },
  VERIFIED: { label: 'Đã xác minh', tone: 'ok' },
  ROLLED_BACK: { label: 'Đã hoàn tác', tone: 'muted' },
};

export function crStatusView(status: string | null | undefined): View {
  return STATUS[String(status ?? '')] ?? { label: status ? String(status) : NOT_SET, tone: 'muted' };
}

export const CR_STATUS_FILTERS = ['PENDING_APPROVAL', 'SCHEDULED', 'ON_HOLD', 'MONITORING', 'FAILED', 'ROLLED_BACK'];

export function riskTone(risk: string | null | undefined): Tone {
  if (risk === 'R4' || risk === 'R3') return 'error';
  if (risk === 'R2') return 'warn';
  return 'info';
}

export function conditionView(status: string | null | undefined): View {
  if (status === 'pass' || status === 'passed' || status === 'ok') return { label: 'Đạt', tone: 'ok' };
  if (status === 'fail' || status === 'failed') return { label: 'Chưa đạt', tone: 'error' };
  return { label: 'Thiếu dữ liệu', tone: 'warn' };
}

export function scopeClassView(scopeClass: string, scopes: readonly string[]): View & { note?: string } {
  if (scopeClass === 'write_capable') return { label: 'Ghi được', tone: 'ok' };
  if (scopeClass === 'read_only') return { label: 'Chỉ đọc', tone: 'info' };
  return {
    label: 'Không rõ — chặn ghi',
    tone: 'warn',
    note:
      scopes.length === 0
        ? 'token_scopes trống nên hệ thống coi là không ghi được (chặn an toàn). Cần đồng bộ lại quyền của token.'
        : 'Quyền của token không nhận ra nên hệ thống coi là không ghi được (chặn an toàn).',
  };
}

export function showJson(value: unknown): string {
  if (value === null || value === undefined || value === '') return NOT_SET;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return NOT_SET;
  }
}

const viMoney = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

function moneySide(value: unknown): string {
  const numeric = typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()));
  if (numeric && Number.isFinite(Number(value))) return viMoney.format(Number(value));
  return showJson(value);
}

/** "5.000.000 → 6.100.000 VND" khi CR có tiền tệ; giá trị không phải số (status, tên...) hiện như showJson. */
export function changeValueText(oldValue: unknown, newValue: unknown, currency?: string | null): string {
  const side = currency ? moneySide : showJson;
  return `${side(oldValue)} → ${side(newValue)}${currency ? ` ${currency}` : ''}`;
}

/** "còn 12 phút 05 giây", "còn 3 giờ 20 phút" hoặc "đã qua". Không có mốc thì "Chưa chốt". */
export function countdown(target: string | null | undefined, now: Date): string {
  if (!target) return NOT_SET;
  const at = new Date(target).getTime();
  if (Number.isNaN(at)) return NOT_SET;
  const left = Math.floor((at - now.getTime()) / 1000);
  if (left <= 0) return 'đã qua';
  const hours = Math.floor(left / 3600);
  const minutes = Math.floor((left % 3600) / 60);
  const seconds = left % 60;
  if (hours > 0) return `còn ${hours} giờ ${String(minutes).padStart(2, '0')} phút`;
  return `còn ${minutes} phút ${String(seconds).padStart(2, '0')} giây`;
}

export function whenText(value: string | null | undefined): string {
  return formatDateTime(value ?? null);
}

/** Nút nào hiện cho CR này với vai trò hiện tại. Máy chủ vẫn là nơi quyết định cuối cùng. */
export function crButtons(cr: Pick<CrDetail, 'status' | 'undo_until' | 'undo_open'>, roles: readonly string[] | undefined, now: Date) {
  const pending = cr.status === 'PENDING_APPROVAL';
  const undoLive = Boolean(cr.undo_open && cr.undo_until && new Date(cr.undo_until).getTime() > now.getTime());
  return {
    approve: pending && gd3Can(roles, 'approve'),
    editApprove: pending && gd3Can(roles, 'edit_approve'),
    reject: pending && gd3Can(roles, 'reject'),
    cancel: ['PENDING_APPROVAL', 'SCHEDULED', 'QUEUED', 'ON_HOLD'].includes(cr.status) && gd3Can(roles, 'cancel'),
    rollback: cr.status === 'MONITORING' && gd3Can(roles, 'rollback'),
    undo: undoLive && gd3Can(roles, 'undo'),
  };
}

export const UNDO_CLOSED_TEXT = 'Đã hết thời gian hoàn tác nhanh (24 giờ).';

export type UndoExpiredHint = { text: string; pointToRollback: boolean };

/**
 * Hết cửa sổ hoàn tác nhanh (undo_until đã qua, hoặc máy chủ trả undo_window_closed): chỉ dẫn sang nút Hoàn tác
 * (rollback thường, cần lý do và qua duyệt / chốt chặn C6). Không tự gọi rollback.
 */
export function undoExpiredHint(
  cr: Pick<CrDetail, 'status' | 'undo_until' | 'undo_open'>,
  roles: readonly string[] | undefined,
  now: Date,
  serverSaidClosed = false,
): UndoExpiredHint | null {
  const passed = Boolean(cr.undo_until && new Date(cr.undo_until).getTime() <= now.getTime());
  if (!passed && !serverSaidClosed) return null;
  if (crButtons(cr, roles, now).rollback) {
    return {
      text: `${UNDO_CLOSED_TEXT} Dùng nút Hoàn tác (rollback thường, cần nhập lý do và qua duyệt).`,
      pointToRollback: true,
    };
  }
  if (cr.status === 'MONITORING') {
    return {
      text: `${UNDO_CLOSED_TEXT} Vai trò của bạn không tạo được rollback thường; hãy báo người có quyền duyệt.`,
      pointToRollback: false,
    };
  }
  return {
    text: `${UNDO_CLOSED_TEXT} CR không còn ở trạng thái theo dõi kết quả nên không tạo rollback từ đây được.`,
    pointToRollback: false,
  };
}

/** Từ chối, hoàn tác, hạ mức, đặt lại cầu dao: không có lý do thì không gửi. */
export function reasonReady(reason: string): boolean {
  return reason.trim().length > 0;
}

/** Ghi fact: không có bằng chứng thì không gửi (máy chủ cũng trả evidence_required và không ghi gì). */
export function evidenceReady(evidence: string): boolean {
  return evidence.trim().length > 0;
}

/** Bước hai của kill switch: phải gõ đúng mã cấp và có lý do. */
export function killConfirmReady(level: KillLevel, typed: string, reason: string): boolean {
  return typed.trim().toUpperCase() === level && reasonReady(reason);
}

export const KILL_LEVEL_TEXT: Record<string, string> = {
  K0: 'Toàn hệ thống (chỉ đặt bằng biến môi trường, không bật qua giao diện)',
  K1: 'Cả tenant',
  K2: 'Một khách',
  K3: 'Một ad account',
  K4: 'Một playbook',
  K5: 'Một đối tượng',
};

const GD3_ERROR_TEXT: Record<string, string> = {
  role_forbidden: 'Vai trò của bạn không được làm thao tác này.',
  reason_required: 'Cần nhập lý do.',
  evidence_required: 'Cần bằng chứng (ít nhất một trường có nội dung). Chưa ghi gì.',
  evidence_too_large: 'Bằng chứng quá dài.',
  edits_required: 'Cần nhập giá trị mới.',
  unknown_fields: 'Có trường không được phép gửi lên.',
  status_conflict: 'Trạng thái CR đã đổi. Tải lại để xem trạng thái mới.',
  undo_window_closed: UNDO_CLOSED_TEXT,
  undo_not_available: 'CR này không có cửa sổ hoàn tác.',
  reader_unavailable: 'Chưa có bộ đọc lại trạng thái Meta nên chưa hoàn tác được.',
  rollback_forbidden: 'Chỉ người tạo CR hoặc admin được yêu cầu hoàn tác.',
  self_approval_forbidden: 'Người tạo CR không tự duyệt được.',
  self_confirm_forbidden: 'Người yêu cầu nâng mức không tự xác nhận được. Cần người thứ hai.',
  duplicate_approval: 'Bạn đã ký CR này rồi.',
  k0_not_via_api: 'K0 chỉ đặt bằng biến môi trường, không bật/tắt qua giao diện.',
  l3_playbook_not_allowed: 'Playbook này không được lên L3.',
  gate_failed: 'Chưa đạt đủ điều kiện.',
  already_active: 'Đang bật rồi.',
  not_active: 'Đang không bật.',
  approval_sla_expired: 'CR đã quá hạn duyệt.',
  client_scope_denied: 'Khách này nằm ngoài phạm vi bạn được phân công.',
  not_found: 'Không tìm thấy mục trong phạm vi của bạn.',
  gd3_api_key_unset: 'Dịch vụ GĐ3 chưa được cấu hình. Báo quản trị hệ thống.',
  gd3_unavailable: 'Không kết nối được dịch vụ GĐ3. Thử lại sau.',
  gd3_rejected: 'Dịch vụ GĐ3 từ chối yêu cầu nội bộ. Báo quản trị hệ thống.',
};

export function gd3ErrorText(error: unknown, fallback = 'Không thực hiện được. Thử lại sau.'): string {
  if (error instanceof ConsoleApiError) {
    if (error.kind === 'flag_off') return 'Tính năng đang tắt.';
    if (error.kind === 'auth') return 'Phiên đăng nhập đã hết. Đăng nhập lại.';
    if (GD3_ERROR_TEXT[error.code]) return GD3_ERROR_TEXT[error.code];
    if (error.code.endsWith('_forbidden')) return 'Bạn không được làm thao tác này.';
    if (error.code.endsWith('_invalid')) return 'Dữ liệu nhập chưa đúng định dạng.';
    return fallback;
  }
  return fallback;
}
