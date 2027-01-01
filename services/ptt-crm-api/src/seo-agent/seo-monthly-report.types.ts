/** Data model of the monthly SEO report. Every figure comes from CRM tables. Nothing here has a default value. */

export interface MonthPeriod {
  /** YYYY-MM */
  month: string;
  year: number;
  monthNum: number;
  /** First day, YYYY-MM-DD (ICT). */
  fromDate: string;
  /** Last day, YYYY-MM-DD (ICT). */
  toDate: string;
  days: number;
  /** Inclusive start instant in ICT (+07:00). */
  startsAt: string;
  /** Exclusive end instant in ICT (+07:00). */
  endsAt: string;
}

export interface CwvRow {
  url: string;
  device: string;
  /** ISO instant. */
  measuredAt: string;
  performance: number | null;
  lcpMs: number | null;
  cls: number | null;
  inpMs: number | null;
  ttfbMs: number | null;
  /** Present when SEO_PSI_DESKTOP_ENABLED is on. Null when CrUX has no sample. Never a copy of the lab number. */
  fieldLcpMs?: number | null;
  fieldInpMs?: number | null;
  fieldCls?: number | null;
  fieldAvailable?: boolean;
  fieldNote?: string | null;
}

export interface GscDay {
  day: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

export interface GscWindow {
  start: string;
  end: string;
}

export interface GscAgg {
  key: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

export interface TopRow extends GscAgg {
  clicksPrev: number | null;
  positionPrev: number | null;
}

export type IssueGroup = 'technical' | 'geo';

export interface IssueRow {
  group: IssueGroup;
  code: string;
  url: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  /** Phát hiện | Đang xử lý | Đã sửa | Đã xác minh | Bỏ qua */
  status: string;
  detectedAt: string | null;
  fixedAt: string | null;
}

export interface AuditInfo {
  score: number | null;
  pagesChecked: number | null;
  /** YYYY-MM-DD */
  date: string;
}

export interface GeoRow {
  prompt: string;
  engine: string;
  brandMentioned: boolean;
  mentionPosition: number | null;
  competitors: string[];
  checkedAt: string;
  citedSources: string[];
}

export interface ProposalRow {
  refCode: string;
  title: string;
  type: string;
  site: string;
  workflow: string;
  severity: string;
  /** Đã dịch sang nhãn của mẫu: Chờ duyệt | Đã duyệt | Từ chối | Hết hạn */
  status: string;
  approvedBy: string | null;
  createdAt: string;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface ApprovalLogRow {
  at: string;
  action: string;
  title: string;
  actor: string | null;
  approvedBy: string | null;
  note: string | null;
  refCode: string;
}

/** Raw rows of one calendar month. Used for the current month and, to derive "tháng trước", for the previous one. */
export interface MonthData {
  cwv: CwvRow[];
  gscDaily: GscDay[];
  gscWindows: GscWindow[];
  gscQueries: GscAgg[];
  gscPages: GscAgg[];
  issues: IssueRow[];
  technicalAudit: AuditInfo | null;
  geoAudit: AuditInfo | null;
  geo: GeoRow[];
  proposals: ProposalRow[];
  approvals: ApprovalLogRow[];
  /** KPI 11. null when the index flag is off or CRM has no Sitemaps API snapshot. */
  sitemapPages?: number | null;
  /** KPI 12. null when the index flag is off or CRM has no inspection rows in the sitemap URL set. */
  indexedPages?: number | null;
  kpi11Note?: string | null;
  kpi12Note?: string | null;
  /** GA4 channel and property totals for the month. Absent when SEO_GA4_REPORT_ENABLED is off. */
  ga4?: import('./seo-ga4-report').Ga4Report | null;
  /** Content plan, published articles, and crawl audit. Absent when SEO_CONTENT_AUDIT_DETAIL_ENABLED is off. */
  content?: import('./seo-content-period').ContentPeriodReport | null;
}

export interface MonthlySnapshot {
  schema: 1;
  customer: { id: string; name: string | null; domain: string | null; accountManager: string | null };
  period: MonthPeriod;
  cwv: CwvRow[];
  cwvTotal: number;
  gscDaily: GscDay[];
  gscWindows: GscWindow[];
  topQueries: TopRow[];
  topPages: TopRow[];
  issues: IssueRow[];
  technicalAudit: AuditInfo | null;
  geoAudit: AuditInfo | null;
  geo: GeoRow[];
  geoTotal: number;
  proposals: ProposalRow[];
  approvals: ApprovalLogRow[];
  /** Number of the KPI row (1..20) to its value. null = no data. */
  kpis: Record<string, number | null>;
  previousKpis: Record<string, number | null>;
  kpi11Note?: string | null;
  kpi12Note?: string | null;
  /** Present only when SEO_GA4_REPORT_ENABLED is on. Same numbers as MH05. */
  ga4?: import('./seo-ga4-report').Ga4Report | null;
  /** Present only when SEO_CONTENT_AUDIT_DETAIL_ENABLED is on. Same numbers as MH06 and MH07. */
  content?: import('./seo-content-period').ContentPeriodReport | null;
}

export interface NarrativePlanRow {
  task: string;
  kpi_affected: string;
  target: string;
  owner: string;
  due_date: string;
  priority: string;
  status: string;
  note: string;
}

export interface NarrativeSections {
  summary_lines: string[];
  cwv_comments: string[];
  kpi_targets: Array<{ kpi_no: number; target: number }>;
  plan: NarrativePlanRow[];
  client_support: string[];
  pdf: {
    done: string[];
    next: string[];
    conclusions: { gsc?: string; cwv?: string; issues?: string; geo?: string };
  };
}

export type NarrativeState =
  | { kind: 'none' }
  | { kind: 'pending'; itemId: string; version: number }
  | { kind: 'rejected' | 'expired'; itemId: string; version: number }
  | { kind: 'approved'; itemId: string; version: number; sections: NarrativeSections; snapshotHash: string };
