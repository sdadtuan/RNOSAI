export interface WeeklyReportInput {
  customerName: string;
  domain: string;
  periodFrom: string;
  periodTo: string;
  issues: Array<{ severity: string; code: string; message: string }>;
  ranks: Array<{ keyword: string; rank: number | null; previous: number | null }>;
  geo: Array<{ engine: string; mentioned: boolean; cited: boolean }>;
  proposalsPending: number | null;
  avgRank?: number | null;
  top10?: number | null;
}

export interface WeeklyReportModel {
  title: string;
  customerName: string;
  domain: string;
  periodFrom: string;
  periodTo: string;
  markdown: string;
  pending: number | null;
  approved: number | null;
  total: number | null;
  top10: number | null;
  avgRank: number | null;
  mentionRate: number | null;
  citeRate: number | null;
  critical: number;
  high: number;
  alerts: Array<{ severity: string; text: string }>;
  ranks: Array<{ keyword: string; rank: number | null }>;
}

export interface ReportProject {
  id: string;
  name: string;
  domain: string | null;
}

/** Calendar date in the process timezone. node-pg DATE values are local midnight, so UTC ISO shifts them back a day in Asia/Saigon. */
export function calendarDay(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${value.getFullYear()}-${month}-${day}`;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ''));
  return match ? match[1] : '';
}

function dayOf(value: unknown): string {
  return calendarDay(value);
}

export function isoWeekLabel(fromIso: string): string {
  const date = new Date(`${fromIso.slice(0, 10)}T00:00:00Z`);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** Monday–Sunday of an ISO week. `endExclusive` is the next Monday, for a `<` range. */
export function isoWeekBounds(iso: string): { iso: string; from: string; to: string; endExclusive: string } {
  const match = /^(\d{4})-W(\d{2})$/.exec(iso.trim());
  if (!match) throw new Error('invalid_week');
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (week < 1 || week > 53) throw new Error('invalid_week');
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - (jan4Dow - 1) + (week - 1) * 7);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const next = new Date(monday);
  next.setUTCDate(monday.getUTCDate() + 7);
  const from = monday.toISOString().slice(0, 10);
  if (isoWeekLabel(from) !== `${year}-W${String(week).padStart(2, '0')}`) throw new Error('invalid_week');
  return { iso: isoWeekLabel(from), from, to: sunday.toISOString().slice(0, 10), endExclusive: next.toISOString().slice(0, 10) };
}

export function saigonIsoWeek(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Saigon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return isoWeekLabel(parts);
}

/** The ISO week that ended before the current Asia/Saigon week. Monday 08:00 jobs report this week. */
export function previousSaigonIsoWeek(now = new Date()): string {
  const start = isoWeekBounds(saigonIsoWeek(now)).from;
  const [year, month, day] = start.split('-').map(Number);
  const previousSunday = new Date(Date.UTC(year, month - 1, day - 1));
  return isoWeekLabel(previousSunday.toISOString().slice(0, 10));
}

/** Sorted numeric project ids. Two reports match only when this set is the same. */
export function sortedSeoProjectIds(ids: unknown): string[] {
  const list = Array.isArray(ids) ? ids : [];
  return [...new Set(list.map(String).filter((id) => /^[1-9]\d*$/.test(id)))].sort();
}

export function sameSeoProjectSet(stored: unknown, wanted: unknown): boolean {
  return sortedSeoProjectIds(stored).join(',') === sortedSeoProjectIds(wanted).join(',');
}

/** Project set wins. With no projects, a site report matches that site only, and a customer-wide report matches only other customer-wide reports. */
export function sameWeeklyReportScope(
  stored: { projectIds: unknown; siteId: unknown },
  wanted: { projectIds: unknown; siteId: unknown },
): boolean {
  const wantedProjects = sortedSeoProjectIds(wanted.projectIds);
  const storedProjects = sortedSeoProjectIds(stored.projectIds);
  if (wantedProjects.length || storedProjects.length) return wantedProjects.join(',') === storedProjects.join(',');
  const wantedSite = wanted.siteId == null || wanted.siteId === '' ? null : String(wanted.siteId);
  const storedSite = stored.siteId == null || stored.siteId === '' ? null : String(stored.siteId);
  return wantedSite === storedSite;
}

export function reportUiStatus(status: string | null | undefined): 'pending_approval' | 'approved' | 'rejected' | 'expired' {
  if (status === 'approved') return 'approved';
  if (status === 'rejected') return 'rejected';
  if (status === 'expired') return 'expired';
  return 'pending_approval';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function projectsOf(value: unknown): ReportProject[] {
  if (!Array.isArray(value)) return [];
  return value.map((row) => {
    const item = asRecord(row);
    return {
      id: String(item.id ?? ''),
      name: String(item.name ?? item.domain ?? ''),
      domain: item.domain == null || item.domain === '' ? null : String(item.domain),
    };
  });
}

/** Shapes a stored report for the UI. Omits click and impression numbers unless they were stored as real values. */
export function shapeWeeklyReport(row: Record<string, unknown>): Record<string, unknown> {
  const stored = asRecord(row.kpis);
  const from = dayOf(row.period_from);
  const to = dayOf(row.period_to);
  const status = reportUiStatus(row.item_status == null ? null : String(row.item_status));
  const id = String(row.id ?? '');
  const proposals = asRecord(stored.proposals);
  const avg = asRecord(stored.avg_position);
  const kpis: Record<string, unknown> = {};
  if (Object.keys(proposals).length) {
    kpis.proposals = {
      approved: Number(proposals.approved ?? 0),
      total: Number(proposals.total ?? 0),
    };
  }
  if (avg.value != null && avg.value !== '' && Number.isFinite(Number(avg.value))) {
    kpis.avg_position = { value: Number(avg.value) };
  }
  for (const key of ['clicks', 'impressions', 'ctr'] as const) {
    const metric = asRecord(stored[key]);
    if (typeof metric.value === 'number') kpis[key] = metric;
  }
  const distribution = asRecord(stored.rank_distribution);
  const series = typeof distribution.tracked_total === 'number'
    ? { rank_distribution: distribution }
    : undefined;
  return {
    id,
    title: String(row.title ?? 'Báo cáo tuần'),
    status,
    item_id: row.item_id == null || row.item_id === '' ? null : String(row.item_id),
    week: from ? { iso: isoWeekLabel(from), from, to } : { iso: '', from: '', to: '' },
    scope: {
      customer: { id: String(row.customer_id ?? ''), name: String(row.customer_name ?? '') },
      projects: projectsOf(row.projects),
    },
    kpis,
    series,
    alerts: Array.isArray(stored.alerts) ? stored.alerts : [],
    pdf_url: status === 'approved' ? `/api/v1/seo-agent/reports/${id}/pdf` : null,
    pptx_url: status === 'approved' ? `/api/v1/seo-agent/reports/${id}/pptx` : null,
    content_md: row.content_md == null ? null : String(row.content_md),
  };
}

export function modelFromStored(row: Record<string, unknown>, shaped: Record<string, unknown>): WeeklyReportModel {
  const stored = asRecord(row.kpis);
  const proposals = asRecord(stored.proposals);
  const avg = asRecord(stored.avg_position);
  const scope = asRecord(shaped.scope);
  const customer = asRecord(scope.customer);
  const projects = projectsOf(scope.projects);
  const week = asRecord(shaped.week);
  const alerts = Array.isArray(stored.alerts)
    ? stored.alerts.map((alert) => {
      const item = asRecord(alert);
      return { severity: String(item.severity ?? 'info'), text: String(item.text ?? item.message ?? '') };
    })
    : [];
  const numberOrNull = (value: unknown): number | null => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
  return {
    title: String(shaped.title ?? row.title ?? 'Báo cáo tuần'),
    customerName: String(customer.name ?? row.customer_name ?? ''),
    domain: projects.map((project) => project.domain || project.name).filter(Boolean).join(' + ') || 'chưa có site',
    periodFrom: String(week.from ?? ''),
    periodTo: String(week.to ?? ''),
    markdown: String(row.content_md ?? ''),
    pending: numberOrNull(proposals.pending),
    approved: Object.keys(proposals).length ? Number(proposals.approved ?? 0) : null,
    total: Object.keys(proposals).length ? Number(proposals.total ?? 0) : null,
    top10: numberOrNull(stored.top10),
    avgRank: numberOrNull(avg.value),
    mentionRate: numberOrNull(stored.mention_rate),
    citeRate: numberOrNull(stored.cite_rate),
    critical: Number(stored.critical ?? 0),
    high: Number(stored.high ?? 0),
    alerts,
    ranks: Array.isArray(stored.ranks)
      ? stored.ranks.map((rank) => {
        const item = asRecord(rank);
        return { keyword: String(item.keyword ?? ''), rank: item.rank == null || item.rank === '' ? null : Number(item.rank) };
      }).filter((rank) => rank.keyword && rank.keyword !== 'trung bình')
      : [],
  };
}

function shown(value: number | null, suffix = ''): string {
  return value == null ? 'chưa có' : `${value}${suffix}`;
}

export function buildWeeklyReport(input: WeeklyReportInput): WeeklyReportModel {
  const critical = input.issues.filter((issue) => issue.severity === 'critical').length;
  const high = input.issues.filter((issue) => issue.severity === 'high').length;
  const ranked = input.ranks.filter((row) => row.rank != null);
  const avgRank = input.avgRank !== undefined
    ? input.avgRank
    : ranked.length
      ? Math.round((ranked.reduce((sum, row) => sum + Number(row.rank), 0) / ranked.length) * 10) / 10
      : null;
  const top10 = input.top10 !== undefined
    ? input.top10
    : ranked.length
      ? ranked.filter((row) => Number(row.rank) <= 10).length
      : null;
  const mention = input.geo.length
    ? Math.round((1000 * input.geo.filter((row) => row.mentioned).length) / input.geo.length) / 10
    : null;
  const cite = input.geo.length
    ? Math.round((1000 * input.geo.filter((row) => row.cited).length) / input.geo.length) / 10
    : null;
  const lines = [
    `# Báo cáo tuần SEO/GEO — ${input.domain}`,
    '',
    `Khách hàng: ${input.customerName}`,
    `Kỳ: ${input.periodFrom} – ${input.periodTo}`,
    '',
    '## Tóm tắt',
    `- Vấn đề critical: ${critical}`,
    `- Vấn đề high: ${high}`,
    `- Đề xuất đang chờ duyệt: ${shown(input.proposalsPending)}`,
    `- Top 10 Google (DataForSEO): ${shown(top10)}`,
    `- Hạng trung bình: ${shown(avgRank)}`,
    `- Tỷ lệ nhắc thương hiệu trên AI: ${mention == null ? 'chưa có' : `${mention}%`}`,
    `- Tỷ lệ trích dẫn domain: ${cite == null ? 'chưa có' : `${cite}%`}`,
    '',
    '## Việc cần duyệt',
    'Mọi mục dưới đây là đề xuất. Duyệt trong CRM chỉ ghi nhận quyết định, không sửa website.',
    '',
    ...input.issues.slice(0, 12).map((issue) => `- [${issue.severity}] ${issue.code}: ${issue.message}`),
    '',
    '## Thứ hạng',
    ...(ranked.length
      ? input.ranks.slice(0, 15).map((row) => `- ${row.keyword}: ${row.rank ?? 'ngoài top'} (trước: ${row.previous ?? '—'})`)
      : ['- chưa có']),
  ];
  return {
    title: `Báo cáo tuần ${input.domain}`,
    customerName: input.customerName,
    domain: input.domain,
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    markdown: lines.join('\n'),
    pending: input.proposalsPending,
    approved: null,
    total: null,
    top10,
    avgRank,
    mentionRate: mention,
    citeRate: cite,
    critical,
    high,
    alerts: input.issues.map((issue) => ({ severity: issue.severity, text: issue.message })),
    ranks: input.ranks.filter((row) => row.keyword !== 'trung bình').map((row) => ({ keyword: row.keyword, rank: row.rank })),
  };
}
