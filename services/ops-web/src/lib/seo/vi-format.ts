import type { ItemStatus, ProposalType, Severity, SeverityGroup } from '@/lib/seo-agent-contract';
import { SEO_STATUS_LABELS_VI } from '@/lib/seo-uat-batch5-5';

const SAIGON = 'Asia/Saigon';

export function severityGroupOf(severity: string | null | undefined): SeverityGroup {
  if (severity === 'critical') return 'critical';
  if (severity === 'high' || severity === 'medium') return 'warning';
  return 'info';
}

export function severityLabel(group: SeverityGroup | Severity | string | null | undefined): string {
  const groupName = group === 'critical' || group === 'warning' || group === 'info' ? group : severityGroupOf(group);
  if (groupName === 'critical') return 'Nghiêm trọng';
  if (groupName === 'warning') return 'Cảnh báo';
  return 'Thông tin';
}

export function statusLabel(status: ItemStatus | string | null | undefined): string {
  if (status === 'open' || status === 'info') return 'Thông tin';
  const key = String(status ?? '').trim();
  if (key && SEO_STATUS_LABELS_VI[key]) return SEO_STATUS_LABELS_VI[key];
  if (status === 'pending' || status === 'pending_approval') return 'Chờ duyệt';
  if (status === 'approved') return 'Đã duyệt';
  if (status === 'rejected') return 'Từ chối';
  if (status === 'expired') return 'Hết hạn';
  return 'Thông tin';
}

export function statusClass(status: string | null | undefined): string {
  if (status === 'pending' || status === 'pending_approval') return 'pending';
  if (status === 'approved') return 'approved';
  if (status === 'rejected') return 'rejected';
  if (status === 'expired') return 'expired';
  return 'info';
}

const TYPE_LABEL: Record<string, string> = {
  schema_jsonld: 'Schema JSON-LD',
  content_brief: 'Brief',
  content_draft: 'Bản nháp nội dung',
  internal_links: 'Link nội bộ',
  technical_fix: 'Sửa kỹ thuật',
  onpage: 'On-page',
  keyword_cluster: 'Cụm từ khoá',
  report: 'Báo cáo tuần',
  report_narrative: 'Nhận xét báo cáo tháng',
  alert: 'Cảnh báo',
};

export function typeLabel(type: ProposalType | string | null | undefined): string {
  if (!type) return 'Đề xuất';
  return TYPE_LABEL[type] ?? 'Đề xuất';
}

const WORKFLOW_NAME: Record<string, string> = {
  WF01: 'Crawl & audit kỹ thuật',
  WF02: 'Core Web Vitals / PageSpeed',
  WF03: 'Audit on-page bằng LLM',
  WF04: 'Google Search Console + cảnh báo biến động',
  WF05: 'Theo dõi GEO trên AI',
  WF06: 'Audit GEO / thực thể',
  WF08: 'Báo cáo tuần',
  WF11: 'Brief & bản nháp',
  WF12: 'Nghiên cứu & gom cụm từ khoá',
  WF13: 'Sinh schema JSON-LD',
  WF14: 'Đề xuất link nội bộ',
  WF15: 'Theo dõi thứ hạng',
};

export function workflowName(code: string | null | undefined): string {
  if (!code) return '—';
  const name = WORKFLOW_NAME[code.toUpperCase()];
  return name ? `${code.toUpperCase()} – ${name}` : code.toUpperCase();
}

export function avatarCode(code: string | null | undefined): string {
  const trimmed = (code ?? '').trim();
  if (!trimmed) return '—';
  return trimmed.slice(0, 4).toUpperCase();
}

function parts(iso: string): { day: string; month: string; year: string; hour: string; minute: string } | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: SAIGON,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) bag[part.type] = part.value;
  return { day: bag.day, month: bag.month, year: bag.year, hour: bag.hour, minute: bag.minute };
}

export function formatListTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const part = parts(iso);
  if (!part) return '—';
  return `${part.day}/${part.month} ${part.hour}:${part.minute}`;
}

export function formatDetailTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const part = parts(iso);
  if (!part) return '—';
  return `${part.day}/${part.month}/${part.year} ${part.hour}:${part.minute}`;
}

export function formatDay(iso: string | null | undefined): string {
  if (!iso) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (match) return `${match[3]}/${match[2]}/${match[1]}`;
  const part = parts(iso);
  if (!part) return '—';
  return `${part.day}/${part.month}/${part.year}`;
}

export function expiryHours(iso: string | null | undefined, now = Date.now()): number | null {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - now;
  if (!Number.isFinite(diff)) return null;
  return diff / 3600000;
}

export function formatHoursLeft(iso: string | null | undefined, now = Date.now()): string {
  const hours = expiryHours(iso, now);
  if (hours == null) return '';
  if (hours <= 0) return 'hết hạn';
  return `còn ${Math.floor(hours)} giờ`;
}

export function formatCountdown(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const diff = new Date(iso).getTime() - now;
  if (!Number.isFinite(diff)) return '—';
  if (diff <= 0) return 'hết hạn';
  const total = Math.floor(diff / 60000);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return `còn ${hours} giờ ${minutes} phút`;
}

export function expiryTone(iso: string | null | undefined, now = Date.now()): '' | 'soon' | 'crit' {
  const hours = expiryHours(iso, now);
  if (hours == null || hours <= 0) return '';
  if (hours < 4) return 'crit';
  if (hours < 12) return 'soon';
  return '';
}

export function formatViNumber(value: number, digits = 0): string {
  return new Intl.NumberFormat('vi-VN', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}

export function formatPercent(value: number, digits = 1): string {
  return `${formatViNumber(value, digits)}%`;
}

export function customerSlug(name: string): string {
  const map: Record<string, string> = { à: 'a', á: 'a', ạ: 'a', ả: 'a', ã: 'a', â: 'a', ầ: 'a', ấ: 'a', ậ: 'a', ẩ: 'a', ẫ: 'a', ă: 'a', ằ: 'a', ắ: 'a', ặ: 'a', ẳ: 'a', ẵ: 'a', è: 'e', é: 'e', ẹ: 'e', ẻ: 'e', ẽ: 'e', ê: 'e', ề: 'e', ế: 'e', ệ: 'e', ể: 'e', ễ: 'e', ì: 'i', í: 'i', ị: 'i', ỉ: 'i', ĩ: 'i', ò: 'o', ó: 'o', ọ: 'o', ỏ: 'o', õ: 'o', ô: 'o', ồ: 'o', ố: 'o', ộ: 'o', ổ: 'o', ỗ: 'o', ơ: 'o', ờ: 'o', ớ: 'o', ợ: 'o', ở: 'o', ỡ: 'o', ù: 'u', ú: 'u', ụ: 'u', ủ: 'u', ũ: 'u', ư: 'u', ừ: 'u', ứ: 'u', ự: 'u', ử: 'u', ữ: 'u', ỳ: 'y', ý: 'y', ỵ: 'y', ỷ: 'y', ỹ: 'y', đ: 'd' };
  const ascii = name.toLowerCase().split('').map((char) => map[char] ?? char).join('');
  const slug = ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug || 'khach-hang';
}

export function isoDateInSaigon(date = new Date()): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: SAIGON, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(date);
}

export function shiftIsoDate(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
