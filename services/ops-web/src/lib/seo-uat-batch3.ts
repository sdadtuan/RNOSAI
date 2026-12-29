const SAIGON = 'Asia/Ho_Chi_Minh';

const VI_FROM = 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ';
const VI_TO = 'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd';

export const SEO_RANK_CSV_HEADERS = ['phrase', 'position', 'date', 'url', 'source'] as const;

export const SEO_RANK_CSV_SAMPLE = [
  SEO_RANK_CSV_HEADERS.join(','),
  'seo agency,5,2026-12-01,https://example.com/seo,import',
  'thiết kế website,12,2026-12-01,https://example.com/thiet-ke,import',
].join('\n');

export const SEO_KPI_METRIC_OPTIONS: Array<{ key: string; label: string; unit: string }> = [
  { key: 'gsc_clicks', label: 'Click tìm kiếm Google (28 ngày)', unit: 'click' },
  { key: 'organic_clicks', label: 'Click organic', unit: clickUnit() },
  { key: 'content_published', label: 'Nội dung đã xuất bản', unit: 'bài' },
  { key: 'published_count', label: 'Số bài đã xuất bản', unit: 'bài' },
  { key: 'cwv_pass_rate', label: 'Tỷ lệ CWV đạt', unit: '%' },
];

function clickUnit(): string {
  return 'click';
}

export function formatAvgCtr(value: unknown): string {
  if (value == null || value === '') return '—';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return '—';
  const pct = n >= 0 && n <= 1 ? n * 100 : n;
  return `${pct.toLocaleString('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}

export function formatIctDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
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
  return `${bag.day}/${bag.month}/${bag.year} ${bag.hour}:${bag.minute} ICT (UTC+7)`;
}

export function pickSeoCustomerId(input: {
  urlCustomerId: string | null | undefined;
  currentCustomerId: string;
  firstClientId?: number | string | null;
}): string {
  const url = String(input.urlCustomerId ?? '').trim();
  if (url) return url;
  if (input.currentCustomerId.trim()) return input.currentCustomerId;
  if (input.firstClientId != null && String(input.firstClientId).trim()) return String(input.firstClientId);
  return '';
}

export function seoCustomerIdFromPath(pathname: string): string {
  const match = /^\/seo\/clients\/(\d+)(?:\/|$)/.exec(pathname);
  return match ? match[1] : '';
}

export function withSeoCustomerHref(
  href: string,
  scope: { customerId?: string | null; siteId?: string | null; pathname?: string; search?: string },
): string {
  const [path, existing] = href.split('?');
  const query = new URLSearchParams(existing ?? '');
  const current = new URLSearchParams(scope.search ?? '');
  const customerId =
    (scope.customerId ?? '').trim() ||
    current.get('customer_id') ||
    seoCustomerIdFromPath(scope.pathname ?? '');
  const siteId = (scope.siteId ?? '').trim() || current.get('site_id') || '';
  if (customerId && !query.has('customer_id') && path !== '/seo/hub' && path !== '/seo/clients') {
    query.set('customer_id', customerId);
  }
  if (siteId && path.startsWith('/seo/agent') && !query.has('site_id')) query.set('site_id', siteId);
  if (path.startsWith('/seo/agent')) {
    for (const key of ['customer_name', 'customer_code', 'project_id', 'project_name']) {
      const value = current.get(key);
      if (value && !query.has(key)) query.set(key, value);
    }
  }
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

export function seoTechnicalHref(customerId: number | string | null | undefined): string {
  const id = String(customerId ?? '').trim();
  return id ? `/seo/technical?customer_id=${encodeURIComponent(id)}` : '/seo/technical';
}

export function seoScopedHref(href: string, search?: string, pathname?: string): string {
  return withSeoCustomerHref(href, { search, pathname });
}

export function nextSeoCustomerSearch(currentSearch: string, customerId: string): string {
  const query = new URLSearchParams(currentSearch.startsWith('?') ? currentSearch.slice(1) : currentSearch);
  if (customerId.trim()) query.set('customer_id', customerId.trim());
  else query.delete('customer_id');
  return query.toString();
}

export function kpiMetricLabel(metricKey: string | null | undefined, fallbackLabel?: string | null): string {
  const key = String(metricKey ?? '').trim();
  const known = SEO_KPI_METRIC_OPTIONS.find((item) => item.key === key);
  if (known) return known.label;
  const label = String(fallbackLabel ?? '').trim();
  return label || key || '—';
}

export function normalizeAlertTitleQuery(raw: string | null | undefined): string {
  return String(raw ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ');
}

export function foldVietnamese(raw: string): string {
  const lower = normalizeAlertTitleQuery(raw).toLowerCase();
  let out = '';
  for (const char of lower) {
    const idx = VI_FROM.indexOf(char);
    out += idx >= 0 ? VI_TO[idx] : char;
  }
  return out;
}

export function alertTitleMatches(title: string, query: string): boolean {
  const q = normalizeAlertTitleQuery(query);
  if (!q) return true;
  const hay = normalizeAlertTitleQuery(title).toLowerCase();
  if (hay.includes(q.toLowerCase())) return true;
  return foldVietnamese(title).includes(foldVietnamese(q));
}

export function cwvCaptureMessage(result: {
  captured?: number;
  errors?: string[];
  skipped?: boolean;
  reason?: string;
}): { tone: 'ok' | 'error'; text: string } {
  if (result.skipped && result.reason === 'no_urls') {
    return {
      tone: 'error',
      text: 'Không capture được CWV: client chưa có URL trang hoặc domain. Thêm domain trong Settings hoặc crawl trang trước.',
    };
  }
  const errors = result.errors ?? [];
  if ((result.captured ?? 0) === 0 && errors.length) {
    return { tone: 'error', text: errors.map(translateCwvError).join(' · ') };
  }
  if (errors.length) {
    return {
      tone: 'ok',
      text: `Đã capture ${result.captured ?? 0} URL · ${errors.map(translateCwvError).join(' · ')}`,
    };
  }
  return { tone: 'ok', text: `Đã capture ${result.captured ?? 0} URL` };
}

export function translateCwvError(raw: string): string {
  const text = String(raw ?? '');
  if (text.includes('pagespeed_api_key_missing')) {
    return 'Chưa cấu hình PageSpeed API key (PAGESPEED_API_KEY hoặc SEO_PAGESPEED_API_KEY). Thêm key trên máy chủ, hoặc bật PTT_CWV_STUB=1 trên môi trường thử.';
  }
  if (text.includes('pagespeed_http_')) {
    return `PageSpeed trả lỗi HTTP. ${text}`;
  }
  if (/timeout|AbortError|aborted/i.test(text)) {
    return 'PageSpeed hết thời gian chờ. Thử lại sau.';
  }
  if (text.includes('no_urls')) {
    return 'Client chưa có URL trang hoặc domain để đo CWV.';
  }
  if (/seo_cwv_snapshots|seo_schema_not_ready|42P01|42703/i.test(text)) {
    return 'Chưa sẵn sàng schema CWV. Cần bảng seo_aeo.seo_cwv_snapshots (deploy/sql/seo_aeo_gate_d.sql). Không tự áp dụng SQL lên production.';
  }
  return text || 'Capture CWV thất bại.';
}

export function downloadSeoRankCsvSample(): void {
  const blob = new Blob([`${SEO_RANK_CSV_SAMPLE}\n`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'seo-ranks-mau.csv';
  link.click();
  URL.revokeObjectURL(url);
}
