const TRUTHY = ['1', 'true', 'yes', 'on'];

const on = (value: string | undefined) => TRUTHY.includes((value ?? '0').trim().toLowerCase());

/** GĐ3 D13: phần "Thay đổi đã thực hiện" cần cả cờ tóm tắt portal và cờ trang GĐ3. Máy chủ còn kiểm cờ tenant. */
export function portalChangesEnabled(
  // Next chỉ thay biến NEXT_PUBLIC_* khi viết đúng dạng process.env.TÊN; truyền cả process.env thì trình duyệt nhận {}.
  env: Record<string, string | undefined> = {
    NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: process.env.NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED,
    NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED: process.env.NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED,
  },
): boolean {
  return on(env.NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED) && on(env.NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED);
}

/** Chỉ các cột máy chủ trả cho khách: không có người duyệt, rủi ro, policy hay lỗi nội bộ. */
export type PortalChange = {
  id: string;
  status: string;
  source: string | null;
  action: string | null;
  object_level: string | null;
  old_value: unknown;
  new_value: unknown;
  currency: string | null;
  executed_at: string | null;
  parent_cr_id: string | null;
};

export type PortalChangesReply = { ok: true; rows: PortalChange[]; next_cursor: string | null };

const STATUS: Record<string, string> = {
  SUCCESS: 'Đã thực hiện',
  PARTIAL: 'Thực hiện một phần',
  MONITORING: 'Đang theo dõi kết quả',
  VERIFIED: 'Đã xác minh',
  ROLLED_BACK: 'Đã hoàn tác',
};

export function changeStatusText(status: string): string {
  return STATUS[status] ?? 'Đã thực hiện';
}

/** Khoá theo change_requests.CHANGE_TYPE_BY_ACTION; mã lạ hiện "Điều chỉnh". */
const ACTION: Record<string, string> = {
  budget_change: 'Đổi ngân sách',
  set_daily_budget: 'Đổi ngân sách ngày',
  daily_budget: 'Đổi ngân sách ngày',
  budget: 'Đổi ngân sách',
  increase_budget: 'Tăng ngân sách',
  decrease_budget: 'Giảm ngân sách',
  pause: 'Tạm dừng',
  pause_campaign: 'Tạm dừng',
  pause_adset: 'Tạm dừng',
  pause_ad: 'Tạm dừng',
  resume: 'Bật lại',
  bid_change: 'Đổi giá thầu',
};

const LEVEL: Record<string, string> = { campaign: 'chiến dịch', adset: 'nhóm quảng cáo', ad: 'quảng cáo' };

function value(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') return new Intl.NumberFormat('vi-VN').format(v);
  if (typeof v === 'string' || typeof v === 'boolean') return String(v);
  return '—';
}

export function changeText(row: PortalChange): string {
  const action = ACTION[String(row.action ?? '')] ?? 'Điều chỉnh';
  const level = LEVEL[String(row.object_level ?? '')] ?? 'quảng cáo';
  const rollback = row.source === 'rollback' ? ' (hoàn tác thay đổi trước)' : '';
  const amount =
    row.old_value !== undefined || row.new_value !== undefined
      ? `: ${value(row.old_value)} → ${value(row.new_value)}${row.currency ? ` ${row.currency}` : ''}`
      : '';
  return `${action} ${level}${amount}${rollback}`;
}

/** Câu cuối mục: đúng cả khi thay đổi được tự áp dụng ở mức tự chủ đã duyệt trước (đề xuất D14). */
export const CHANGES_NOTE =
  'Các thay đổi được thực hiện sau khi đội ngũ duyệt, hoặc tự động trong phạm vi và mức tự chủ đã được duyệt trước.';

const OFF_CODES = new Set(['portal_summary_disabled', 'gd3_cr_disabled', 'portal_summary_not_enabled']);

export type ChangesState =
  | { kind: 'loading' }
  | { kind: 'ready'; rows: PortalChange[] }
  | { kind: 'off' }
  | { kind: 'error'; text: string };

/** Tenant tắt portal_summary_enabled: máy chủ trả 200 { ok: false, error: 'portal_summary_not_enabled' } → ẩn hẳn mục. */
export function changesStateFrom(status: number, body: { ok?: boolean; error?: string; rows?: PortalChange[] }): ChangesState {
  if (status >= 200 && status < 300 && body.ok !== false) return { kind: 'ready', rows: Array.isArray(body.rows) ? body.rows : [] };
  const text = changeErrorText(status, body.error);
  return text === 'off' ? { kind: 'off' } : { kind: 'error', text };
}

export function changeErrorText(status: number, code: string | undefined): string | 'off' {
  if (OFF_CODES.has(String(code ?? '')) && (status === 404 || status === 200)) return 'off';
  if (status === 401) return 'Phiên đăng nhập đã hết. Đăng nhập lại.';
  return 'Không tải được danh sách thay đổi. Thử lại sau.';
}
