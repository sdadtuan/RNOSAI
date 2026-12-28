/**
 * Content Agent E2: API client cho hai trang Content pillar và Lịch nội dung.
 * Trình duyệt chỉ gửi Bearer token; quyền, tenant và phạm vi khách do máy chủ quyết định.
 * Kênh chỉ có Facebook Page và Instagram (FR-18.12). Không có hàm nào gọi Meta hay mô hình.
 */
import { ConsoleApiError, consoleCall } from '@/lib/meta-agent/console';

export const CONTENT_CHANNELS = [
  { value: 'facebook_page', label: 'Facebook Page' },
  { value: 'instagram', label: 'Instagram' },
] as const;
export type ContentChannel = (typeof CONTENT_CHANNELS)[number]['value'];

export const OBJECTIVES = [
  { value: 'awareness', label: 'Nhận biết' },
  { value: 'engagement', label: 'Tương tác' },
  { value: 'lead', label: 'Khách tiềm năng' },
  { value: 'sales', label: 'Bán hàng' },
] as const;
export type Objective = (typeof OBJECTIVES)[number]['value'];

export const FORMATS = [
  { value: 'post', label: 'Bài viết' },
  { value: 'photo', label: 'Ảnh' },
  { value: 'carousel', label: 'Carousel' },
  { value: 'reel', label: 'Reels' },
  { value: 'story', label: 'Story' },
] as const;

export const WEEKDAYS = [
  { value: 1, label: 'T2' },
  { value: 2, label: 'T3' },
  { value: 3, label: 'T4' },
  { value: 4, label: 'T5' },
  { value: 5, label: 'T6' },
  { value: 6, label: 'T7' },
  { value: 7, label: 'CN' },
] as const;

export type PlanningAccess = { can_manage: boolean; scope: string };
export type ClientRow = { id: string; name: string };
export type Pillar = {
  id: string;
  name: string;
  objective: Objective;
  weight_pct: number | null;
  voice_notes: string | null;
  examples: string[];
  status: 'active' | 'archived';
};
export type Slot = {
  id: string;
  channel: ContentChannel;
  planned_at: string;
  timezone: string;
  pillar_id: string | null;
  pillar_name: string | null;
  objective: Objective | null;
  campaign_ref: string | null;
  status: 'proposed' | 'planned' | 'approved';
  approved_by: string | null;
  approved_at: string | null;
  seasonality?: string[];
  auto_approved?: boolean;
};
export type Template = {
  id: string;
  pillar_id: string | null;
  pillar_name: string | null;
  channel: ContentChannel | null;
  format: string;
  caption: string | null;
  script: string | null;
  status: string;
};
export type Campaign = { campaign_ref: string; name: string | null; active: boolean };

export type ProposalInput = {
  client_id: string;
  date_from: string;
  date_to: string;
  timezone: string;
  channels: ContentChannel[];
  posts_per_week: Partial<Record<ContentChannel, number>>;
  post_times: string[];
  weekdays: number[];
  campaign_ref?: string | null;
  replace_proposed?: boolean;
};

const label = <T extends { value: string; label: string }>(list: readonly T[], value: string | null) =>
  list.find((item) => item.value === value)?.label ?? 'Chưa chốt';
export const channelLabel = (value: string | null) => label(CONTENT_CHANNELS, value);
export const objectiveLabel = (value: string | null) => label(OBJECTIVES, value);
export const formatLabel = (value: string | null) => label(FORMATS, value);

export const SLOT_STATUS: Record<Slot['status'], { label: string; tone: string }> = {
  proposed: { label: 'Chờ duyệt', tone: 'warn' },
  planned: { label: 'Đã lên lịch, chờ duyệt', tone: 'info' },
  approved: { label: 'Đã duyệt', tone: 'ok' },
};

/** Giờ địa phương của khách cho một mốc UTC. */
export function localTime(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/** Tổng tỷ trọng các pillar đang bật; pillar chưa đặt tỷ trọng không cộng. */
export function weightSum(pillars: Pillar[]): number {
  return Math.round(pillars.filter((p) => p.status === 'active').reduce((sum, p) => sum + (p.weight_pct ?? 0), 0) * 100) / 100;
}

/** "09:00, 19:30" -> ["09:00", "19:30"]; null khi có giờ sai dạng. */
export function parseTimes(raw: string): string[] | null {
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(p))) return null;
  return parts;
}

const ERROR_TEXT: Record<string, string> = {
  missing_cap: 'Bạn không có quyền quản lý lịch nội dung.',
  client_scope_denied: 'Khách này không thuộc phạm vi của bạn.',
  client_not_found: 'Không tìm thấy khách.',
  channel_not_supported: 'Chỉ hỗ trợ Facebook Page và Instagram.',
  pillar_weight_sum_over_100: 'Tổng tỷ trọng các pillar đang bật vượt 100%.',
  pillar_name_taken: 'Tên pillar đã có ở khách này.',
  pillar_not_found: 'Không tìm thấy pillar.',
  pillar_archived: 'Pillar đã lưu trữ.',
  invalid_weight: 'Tỷ trọng phải từ 0 đến 100, tối đa 2 chữ số thập phân.',
  slot_not_found: 'Không tìm thấy lịch.',
  slot_approved: 'Lịch đã duyệt thì không sửa hay xoá.',
  slot_has_content: 'Lịch đã có bài viết nên không xoá được.',
  calendar_range_not_empty: 'Khoảng ngày này đã có lịch. Chọn "thay lịch đề xuất cũ" hoặc khoảng khác.',
  no_active_pillar: 'Khách chưa có pillar đang bật.',
  campaign_not_found: 'Chiến dịch không thuộc khách này.',
  template_not_found: 'Không tìm thấy template.',
  template_archived: 'Template đã lưu trữ.',
  range_too_long: 'Khoảng đề xuất tối đa 92 ngày.',
  invalid_timezone: 'Múi giờ không hợp lệ.',
  datetime_needs_offset: 'Giờ đăng thiếu múi giờ.',
};

export function planningErrorText(error: unknown): string {
  if (error instanceof ConsoleApiError) {
    if (error.kind === 'flag_off') return 'Tính năng đang tắt.';
    if (error.kind === 'auth') return 'Phiên đăng nhập đã hết. Đăng nhập lại.';
    return ERROR_TEXT[error.code] ?? 'Không thực hiện được. Thử lại.';
  }
  return 'Không kết nối được máy chủ. Thử lại.';
}

const qs = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : '';
};
const post = <T,>(token: string, path: string, body: Record<string, unknown>) =>
  consoleCall<T>(token, path, { method: 'POST', body: JSON.stringify(body) });
const patch = <T,>(token: string, path: string, body: Record<string, unknown>) =>
  consoleCall<T>(token, path, { method: 'PATCH', body: JSON.stringify(body) });

export const listClients = (token: string) => consoleCall<{ rows: ClientRow[]; access: PlanningAccess }>(token, '/content/clients');
export const listPillars = (token: string, clientId: string, includeArchived = false) =>
  consoleCall<{ rows: Pillar[]; access: PlanningAccess }>(token, `/content/pillars${qs({ client_id: clientId, include_archived: includeArchived ? '1' : undefined })}`);
export const createPillar = (token: string, body: Record<string, unknown>) => post<{ row: Pillar }>(token, '/content/pillars', body);
export const updatePillar = (token: string, id: string, body: Record<string, unknown>) => patch<{ row: Pillar }>(token, `/content/pillars/${id}`, body);
export const archivePillar = (token: string, id: string, clientId: string) =>
  post<{ row: Pillar }>(token, `/content/pillars/${id}/archive`, { client_id: clientId });

export const listCampaigns = (token: string, clientId: string) =>
  consoleCall<{ rows: Campaign[] }>(token, `/content/campaigns${qs({ client_id: clientId })}`);
export const listCalendar = (token: string, clientId: string, channel?: string) =>
  consoleCall<{ rows: Slot[]; access: PlanningAccess }>(token, `/content/calendar${qs({ client_id: clientId, channel })}`);
export const createSlot = (token: string, body: Record<string, unknown>) => post<{ row: Slot }>(token, '/content/calendar', body);
export const deleteSlot = (token: string, id: string, clientId: string) =>
  consoleCall<{ ok: true }>(token, `/content/calendar/${id}${qs({ client_id: clientId })}`, { method: 'DELETE' });
export const proposeCalendar = (token: string, body: ProposalInput) =>
  post<{ slots: Slot[]; count: number; replaced: number }>(token, '/content/calendar/propose', body as unknown as Record<string, unknown>);
export const approveCalendar = (token: string, clientId: string, slotIds: string[]) =>
  post<{ rows: Slot[] }>(token, '/content/calendar/approve', { client_id: clientId, slot_ids: slotIds });

export const listTemplates = (token: string, clientId: string, pillarId?: string) =>
  consoleCall<{ rows: Template[] }>(token, `/content/templates${qs({ client_id: clientId, pillar_id: pillarId })}`);
export const createTemplate = (token: string, body: Record<string, unknown>) => post<{ row: Template }>(token, '/content/templates', body);
export const archiveTemplate = (token: string, id: string, clientId: string) =>
  post<{ row: Template }>(token, `/content/templates/${id}/archive`, { client_id: clientId });
