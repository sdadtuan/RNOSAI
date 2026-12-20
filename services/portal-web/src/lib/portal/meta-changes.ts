const TRUTHY = ['1', 'true', 'yes', 'on'];

const on = (value: string | undefined) => TRUTHY.includes((value ?? '0').trim().toLowerCase());

/** GĐ3 D13: phần "Thay đổi đã thực hiện" cần cả cờ tóm tắt portal và cờ trang GĐ3. Máy chủ còn kiểm cờ tenant. */
export function portalChangesEnabled(env: Record<string, string | undefined> = process.env): boolean {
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

const ACTION: Record<string, string> = {
  budget_change: 'Đổi ngân sách',
  pause: 'Tạm dừng',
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

export function changeErrorText(status: number, code: string | undefined): string | 'off' {
  if (status === 404 && (code === 'portal_summary_disabled' || code === 'gd3_cr_disabled')) return 'off';
  if (status === 401) return 'Phiên đăng nhập đã hết. Đăng nhập lại.';
  return 'Không tải được danh sách thay đổi. Thử lại sau.';
}
