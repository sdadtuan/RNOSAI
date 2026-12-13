export interface WeeklyReportInput {
  customerName: string;
  domain: string;
  periodFrom: string;
  periodTo: string;
  issues: Array<{ severity: string; code: string; message: string }>;
  ranks: Array<{ keyword: string; rank: number | null; previous: number | null }>;
  geo: Array<{ engine: string; mentioned: boolean; cited: boolean }>;
  proposalsPending: number;
}

export interface WeeklyReportModel {
  title: string;
  markdown: string;
  kpis: Record<string, number | string>;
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

/** Shapes a stored report for the UI. Does not invent click or impression numbers. */
export function shapeWeeklyReport(row: Record<string, unknown>): Record<string, unknown> {
  const kpis = (row.kpis && typeof row.kpis === 'object' ? row.kpis : {}) as Record<string, unknown>;
  const from = String(row.period_from ?? '').slice(0, 10);
  const to = String(row.period_to ?? '').slice(0, 10);
  return {
    ...row,
    id: String(row.id ?? ''),
    title: String(row.title ?? 'Báo cáo tuần'),
    status: 'pending_approval',
    pdf_url: `/api/v1/seo-agent/reports/${String(row.id)}/pdf`,
    week: from ? { iso: isoWeekLabel(from), from, to } : undefined,
    kpis,
    alerts: Array.isArray(kpis.alerts) ? kpis.alerts : [],
    content_md: row.content_md == null ? null : String(row.content_md),
  };
}

export function buildWeeklyReport(input: WeeklyReportInput): WeeklyReportModel {
  const critical = input.issues.filter((issue) => issue.severity === 'critical').length;
  const high = input.issues.filter((issue) => issue.severity === 'high').length;
  const ranked = input.ranks.filter((row) => row.rank != null);
  const avgRank = ranked.length
    ? Math.round((ranked.reduce((sum, row) => sum + Number(row.rank), 0) / ranked.length) * 10) / 10
    : null;
  const top10 = ranked.filter((row) => Number(row.rank) <= 10).length;
  const mention = input.geo.length
    ? Math.round((1000 * input.geo.filter((row) => row.mentioned).length) / input.geo.length) / 10
    : 0;
  const cite = input.geo.length
    ? Math.round((1000 * input.geo.filter((row) => row.cited).length) / input.geo.length) / 10
    : 0;
  const lines = [
    `# Báo cáo tuần SEO/GEO — ${input.domain}`,
    '',
    `Khách hàng: ${input.customerName}`,
    `Kỳ: ${input.periodFrom} – ${input.periodTo}`,
    '',
    '## Tóm tắt',
    `- Vấn đề critical: ${critical}`,
    `- Vấn đề high: ${high}`,
    `- Đề xuất đang chờ duyệt: ${input.proposalsPending}`,
    `- Top 10 Google (DataForSEO): ${top10}`,
    `- Hạng trung bình: ${avgRank ?? 'chưa có'}`,
    `- Tỷ lệ nhắc thương hiệu trên AI: ${mention}%`,
    `- Tỷ lệ trích dẫn domain: ${cite}%`,
    '',
    '## Việc cần duyệt',
    'Mọi mục dưới đây là đề xuất. Duyệt trong CRM chỉ ghi nhận quyết định, không sửa website.',
    '',
    ...input.issues.slice(0, 12).map((issue) => `- [${issue.severity}] ${issue.code}: ${issue.message}`),
    '',
    '## Thứ hạng',
    ...input.ranks.slice(0, 15).map((row) => `- ${row.keyword}: ${row.rank ?? 'ngoài top'} (trước: ${row.previous ?? '—'})`),
  ];
  return {
    title: `Báo cáo tuần ${input.domain}`,
    markdown: lines.join('\n'),
    kpis: {
      critical,
      high,
      pending: input.proposalsPending,
      top10,
      avg_rank: avgRank ?? '',
      mention_rate: mention,
      cite_rate: cite,
    },
  };
}
