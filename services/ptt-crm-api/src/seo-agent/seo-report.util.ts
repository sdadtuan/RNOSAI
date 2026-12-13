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
