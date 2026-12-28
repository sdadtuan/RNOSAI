const WEEKDAYS = ['Chủ nhật', 'thứ Hai', 'thứ Ba', 'thứ Tư', 'thứ Năm', 'thứ Sáu', 'thứ Bảy'];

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
    for (const part of fmt.formatToParts(candidate)) bag[part.type] = part.value;
    const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    if (Number(bag.hour) !== hour || Number(bag.minute) !== minute) continue;
    if (dow !== '*' && Number(dow) !== (weekdayMap[bag.weekday] ?? 0)) continue;
    if (candidate.getTime() <= from.getTime()) continue;
    return `${bag.year}-${bag.month}-${bag.day} ${bag.hour}:${bag.minute} ICT`;
  }
  return null;
}

export function seoWorkflowTriggerLabel(row: {
  trigger_type?: string | null;
  status?: string | null;
  definition_json?: Record<string, unknown> | null;
}): string {
  const def = row.definition_json ?? {};
  const seo = def.seo_agent === true || def.seo_agent === 'true' || def.seo_agent === 't';
  if (!seo) return String(def.trigger_event ?? row.trigger_type ?? 'manual');
  const trigger = String(row.trigger_type ?? def.trigger_type ?? 'manual');
  const cron = typeof def.cron === 'string' ? def.cron : null;
  const schedule = trigger === 'schedule' ? describeSeoCron(cron) : 'Thủ công';
  if (row.status === 'draft') return `${schedule} · DRAFT chưa chạy theo lịch`;
  return schedule;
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
  series: Array<{ stat_date?: unknown; clicks?: unknown; impressions?: unknown }>,
  days: number,
  endDate = new Date(),
): Array<{ stat_date: string; clicks: number | null; impressions: number | null; missing: boolean }> {
  const byDate = new Map(
    series.map((row) => [String(row.stat_date ?? ''), { clicks: Number(row.clicks ?? 0), impressions: Number(row.impressions ?? 0) }]),
  );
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

export function competitorsFormText(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  return raw
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const row = item as { domain?: unknown; name?: unknown };
        return String(row.domain || row.name || '').trim();
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function pickExistingOnboardingSite(
  sites: Array<Record<string, unknown>>,
  input: { customerId: string; projectId?: string | null; siteId?: string | null },
): Record<string, unknown> | null {
  const customerId = String(input.customerId ?? '').trim();
  if (!customerId) return null;
  const mine = sites.filter((row) => String(row.customer_id ?? '') === customerId);
  const wantedSite = String(input.siteId ?? '').trim();
  if (wantedSite) return mine.find((row) => String(row.id ?? '') === wantedSite) ?? null;
  const projectId = String(input.projectId ?? '').trim();
  if (projectId) {
    const matched = mine.filter((row) => String(row.seo_project_id ?? '') === projectId);
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) return null;
    return mine.length === 1 ? mine[0] : null;
  }
  return mine.length === 1 ? mine[0] : null;
}

export function metricOrNa(value: unknown): string {
  if (value == null || value === '') return 'N/A – chưa có dữ liệu';
  return String(value);
}

export function ga4MetricLabel(synced: boolean, value: unknown): string {
  if (!synced) return 'Chưa đồng bộ';
  if (value == null || value === '') return 'N/A';
  return String(value);
}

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
  if (/^https?:\/\/(www\.)?(facebook\.com|zalo\.me|youtube\.com)\/?$/i.test(text)) {
    return 'Không nhận URL trang chủ mạng xã hội chung.';
  }
  return null;
}

export function normalizeRankPhrase(raw: string): string {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,;:!?…]+$/g, '')
    .trim();
}

export function countMarkdownWords(text: string): number {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
}

export function seoBodyChecklist(input: { title: string; body: string; keyword: string; meta?: string }): string[] {
  const body = input.body ?? '';
  const keyword = input.keyword.trim().toLowerCase();
  const checks: string[] = [];
  checks.push(/^#\s+/m.test(body) || /<h1[\s>]/i.test(body) ? 'Có H1' : 'Thiếu H1');
  checks.push(/^##\s+/m.test(body) || /<h2[\s>]/i.test(body) ? 'Có H2' : 'Thiếu H2');
  checks.push(keyword && input.title.toLowerCase().includes(keyword) ? 'Từ khóa chính trong tiêu đề' : 'Thiếu từ khóa chính trong tiêu đề');
  checks.push(keyword && body.toLowerCase().includes(keyword) ? 'Từ khóa chính trong mở bài/nội dung' : 'Thiếu từ khóa chính trong nội dung');
  checks.push(input.meta?.trim() ? 'Có meta' : 'Thiếu meta');
  checks.push(/\[.+\]\(.+\)/.test(body) || /<a\s/i.test(body) ? 'Có liên kết' : 'Thiếu liên kết nội bộ');
  return checks;
}

export function csvIssueUrls(urls: string[]): string {
  return ['url', ...urls].join('\n');
}
