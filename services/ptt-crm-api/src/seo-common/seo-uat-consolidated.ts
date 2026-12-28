const WEEKDAYS = ['Chủ nhật', 'thứ Hai', 'thứ Ba', 'thứ Tư', 'thứ Năm', 'thứ Sáu', 'thứ Bảy'];

export function escapeLikePattern(raw: string): string {
  return String(raw ?? '').replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function likeContains(raw: string): string {
  return `%${escapeLikePattern(raw)}%`;
}

export function describeSeoCron(cron: string | null | undefined): string {
  const text = String(cron ?? '').trim();
  if (!text) return 'Thủ công';
  const parts = text.split(/\s+/);
  if (parts.length < 5) return text;
  const minute = parts[0].padStart(2, '0');
  const hour = parts[1].padStart(2, '0');
  const dow = parts[4];
  const time = `${hour}:${minute} ICT`;
  if (dow === '*') return `Hằng ngày ${time}`;
  const day = Number(dow);
  if (Number.isInteger(day) && day >= 0 && day <= 6) return `Hằng tuần ${WEEKDAYS[day]} ${time}`;
  return `${text} (${time})`;
}

export function nextCronRunIct(cron: string | null | undefined, from = new Date()): string | null {
  const text = String(cron ?? '').trim();
  if (!text) return null;
  const parts = text.split(/\s+/);
  if (parts.length < 5) return null;
  const minute = Number(parts[0]);
  const hour = Number(parts[1]);
  const dow = parts[4];
  if (!Number.isInteger(minute) || !Number.isInteger(hour)) return null;
  const start = new Date(from.getTime());
  for (let i = 0; i < 8 * 24 * 60; i += 1) {
    const candidate = new Date(start.getTime() + i * 60_000);
    const ict = ictParts(candidate);
    if (ict.hour !== hour || ict.minute !== minute) continue;
    if (dow !== '*' && Number(dow) !== ict.weekday) continue;
    if (candidate.getTime() <= from.getTime()) continue;
    return `${ict.iso} ICT`;
  }
  return null;
}

function ictParts(date: Date): { hour: number; minute: number; weekday: number; iso: string } {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) bag[part.type] = part.value;
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    hour: Number(bag.hour),
    minute: Number(bag.minute),
    weekday: weekdayMap[bag.weekday] ?? 0,
    iso: `${bag.year}-${bag.month}-${bag.day} ${bag.hour}:${bag.minute}`,
  };
}

export function httpIssueForStatus(status: number): { code: string; severity: 'critical' | 'high'; message: string; suggestion: string } | null {
  if (status === 0) {
    return {
      code: 'HTTP_NO_RESPONSE',
      severity: 'critical',
      message: 'URL không phản hồi (timeout, DNS hoặc lỗi kết nối). HTTP status = 0.',
      suggestion: 'Kiểm tra DNS, TLS, timeout và firewall. Đo lại sau khi origin phản hồi.',
    };
  }
  if (status >= 500) {
    return {
      code: 'HTTP_5XX',
      severity: 'critical',
      message: `Lỗi máy chủ HTTP ${status}`,
      suggestion: 'Kiểm tra log server và khôi phục origin. Crawl lại sau khi URL trả 200.',
    };
  }
  return null;
}

export function cwvRating(lcpMs: number | null, cls: number | null, inpMs: number | null): string {
  if (lcpMs == null && cls == null && inpMs == null) return 'unknown';
  let fails = 0;
  if (lcpMs != null && lcpMs > 2500) fails += 1;
  if (cls != null && cls > 0.1) fails += 1;
  if (inpMs != null && inpMs > 200) fails += 1;
  if (fails) return 'fail';
  if (inpMs == null) return 'incomplete';
  return 'pass';
}

export function issueSuggestion(code: string, existing?: string | null): string {
  const given = String(existing ?? '').trim();
  if (given) return given;
  const map: Record<string, string> = {
    ROBOTS_DISALLOW_ALL: 'Nguyên nhân: robots.txt Disallow: /. Cách sửa: chỉ chặn khi chưa sẵn sàng index. Kiểm tra lại: crawl lại, mã này phải chuyển sang đã hết.',
    HTTP_5XX: 'Nguyên nhân: origin trả 5xx. Cách sửa: xem log server. Kiểm tra lại: URL phải trả 200.',
    HTTP_NO_RESPONSE: 'Nguyên nhân: timeout/DNS/kết nối, status 0. Cách sửa: kiểm tra DNS, TLS, firewall. Kiểm tra lại: URL phải phản hồi.',
    HTTP_4XX: 'Nguyên nhân: URL sitemap trả 4xx. Cách sửa: gỡ khỏi sitemap hoặc khôi phục trang. Kiểm tra lại: crawl lại.',
    NEAR_DUPLICATE: 'Nguyên nhân: nội dung gần trùng. Cách sửa: gộp hoặc viết lại trang. Kiểm tra lại: hash nội dung phải khác.',
    TITLE_MISSING: 'Nguyên nhân: thiếu title. Cách sửa: viết title 30-60 ký tự. Kiểm tra lại: crawl lại.',
    CANONICAL_MISSING: 'Nguyên nhân: thiếu canonical. Cách sửa: thêm canonical tự trỏ. Kiểm tra lại: crawl lại.',
  };
  return map[code] ?? `Nguyên nhân: phát hiện mã ${code}. Cách sửa: xử lý theo mô tả issue. Kiểm tra lại: crawl lại và xác nhận mã không còn mở.`;
}

export function normalizeRankPhrase(raw: string): string {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,;:!?…]+$/g, '')
    .trim();
}

const GENERIC_SOCIAL = [
  /^https?:\/\/(www\.)?facebook\.com\/?$/i,
  /^https?:\/\/(www\.)?zalo\.me\/?$/i,
  /^https?:\/\/(www\.)?youtube\.com\/?$/i,
];

export function sameAsProfileError(raw: string): string | null {
  const text = String(raw ?? '').trim();
  if (!text) return 'Nhập URL hồ sơ.';
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return 'URL không hợp lệ. Dùng http hoặc https.';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'URL phải bắt đầu bằng http hoặc https.';
  if (!parsed.pathname || parsed.pathname === '/') return 'Cần URL hồ sơ cụ thể, không dùng trang chủ mạng xã hội.';
  if (GENERIC_SOCIAL.some((rule) => rule.test(text))) return 'Không nhận URL trang chủ mạng xã hội chung.';
  return null;
}

const ICT_TZ = 'Asia/Ho_Chi_Minh';

export function ictDateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ICT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function shiftIctDateKey(ymd: string, deltaDays: number): string {
  const [year, month, day] = ymd.split('-').map(Number);
  const noonIctAsUtc = Date.UTC(year, month - 1, day, 5, 0, 0);
  return ictDateKey(new Date(noonIctAsUtc + deltaDays * 86400000));
}

export function fillGscCalendarDays(
  series: Array<{ stat_date: string; clicks: number; impressions: number }>,
  days: number,
  endDate = new Date(),
): Array<{ stat_date: string; clicks: number | null; impressions: number | null; missing: boolean }> {
  const byDate = new Map(series.map((row) => [row.stat_date, row]));
  const endKey = ictDateKey(endDate);
  const out: Array<{ stat_date: string; clicks: number | null; impressions: number | null; missing: boolean }> = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const key = shiftIctDateKey(endKey, -i);
    const hit = byDate.get(key);
    if (hit) out.push({ stat_date: key, clicks: hit.clicks, impressions: hit.impressions, missing: false });
    else out.push({ stat_date: key, clicks: null, impressions: null, missing: true });
  }
  return out;
}

export function generateTopicBrief(input: {
  keyword?: string | null;
  intent?: string | null;
  secondary?: string[] | null;
  targetUrl?: string | null;
  competitors?: string[] | null;
  industry?: string | null;
  projectName?: string | null;
}): Record<string, unknown> {
  const keyword = String(input.keyword ?? '').trim() || 'chủ đề';
  const intent = String(input.intent ?? 'informational').trim() || 'informational';
  const secondary = (input.secondary ?? []).map((item) => String(item).trim()).filter(Boolean);
  const industry = String(input.industry ?? '').trim();
  const project = String(input.projectName ?? '').trim();
  const targetUrl = String(input.targetUrl ?? '').trim();
  const competitors = (input.competitors ?? []).map((item) => String(item).trim()).filter(Boolean);
  const outline = [
    `Mở bài trả lời thẳng câu hỏi về ${keyword}`,
    `Giải thích ${keyword} theo intent ${intent}${industry ? ` trong ngành ${industry}` : ''}`,
    secondary.length ? `Các ý phụ: ${secondary.slice(0, 6).join(', ')}` : `Các câu hỏi thường gặp về ${keyword}`,
    targetUrl ? `Liên kết nội bộ tới ${targetUrl}` : `Đề xuất liên kết nội bộ liên quan ${keyword}`,
    competitors.length ? `So sánh với đối thủ đã biết: ${competitors.slice(0, 3).join(', ')}` : `Kêu gọi hành động phù hợp ${project || keyword}`,
  ];
  return {
    primary_keyword: keyword,
    primary_topic: keyword,
    search_intent: intent,
    secondary_keywords: secondary.join(', '),
    target_audience: industry ? `Người tìm ${keyword} trong ngành ${industry}` : `Người tìm kiếm ${keyword}`,
    objective: `Tăng độ phủ organic cho ${keyword}${project ? ` của ${project}` : ''}`,
    outline: outline.join('\n'),
    sections: outline,
    meta_title: `${keyword}${project ? ` | ${project}` : ''}`.slice(0, 60),
    meta_description: `Tìm hiểu ${keyword}${industry ? ` cho ngành ${industry}` : ''}.`.slice(0, 155),
    internal_links: targetUrl,
    cta: `Liên hệ để được tư vấn ${keyword}`,
    notes: 'Không bịa số liệu. Chỉ dùng dữ liệu đã lưu của client.',
    checklist: [
      `Từ khoá chính: ${keyword}`,
      'Có H1/H2 theo dàn ý',
      'Meta title/description gợi ý',
      'Liên kết nội bộ',
    ],
  };
}

export function schemaNotReadyMessage(kind: 'cwv' | 'pagespeed' | 'url'): string {
  if (kind === 'pagespeed') {
    return 'Chưa cấu hình PageSpeed API key. Thêm PAGESPEED_API_KEY trên máy chủ rồi capture lại.';
  }
  if (kind === 'url') {
    return 'Client chưa có URL để đo CWV. Gắn domain/website cho client rồi thử lại.';
  }
  return 'Chưa sẵn sàng schema CWV. Cần bảng seo_aeo.seo_cwv_snapshots (deploy/sql/seo_aeo_gate_d.sql) và liên kết client. Không tự áp dụng SQL lên production.';
}

export function serpUnconfiguredMessage(): string {
  return 'Chưa cấu hình nguồn SERP';
}
