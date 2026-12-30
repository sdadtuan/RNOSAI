/** SEO Agent API contract (Agent A spec section 8). Times are ISO-8601 UTC. */

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type SeverityGroup = 'critical' | 'warning' | 'info';
export type ItemKind = 'proposal' | 'alert' | 'report';
export type ProposalType =
  | 'schema_jsonld'
  | 'content_brief'
  | 'content_draft'
  | 'internal_links'
  | 'technical_fix'
  | 'onpage'
  | 'keyword_cluster'
  | 'report'
  | 'report_narrative'
  | 'alert';
export type ItemStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'open';
export type ItemTab = 'pending' | 'alerts' | 'reports' | 'done';
export type ItemSort = 'created_desc' | 'expires_asc';

export interface SeoItemSite {
  id: string;
  domain: string;
  project_name: string | null;
}

export interface SeoItem {
  id: string;
  external_ref: string | null;
  kind: ItemKind;
  proposal_type: ProposalType;
  workflow_code: string | null;
  severity: Severity;
  severity_group: SeverityGroup;
  title: string;
  summary: string | null;
  status: ItemStatus;
  site: SeoItemSite | null;
  customer_id: string;
  client_id: string | null;
  project_id: string | null;
  created_at: string;
  expires_at: string | null;
  seconds_to_expiry: number | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  approval_id: string | null;
  parent_item_id: string | null;
  payload: Record<string, unknown>;
  escalation_required?: boolean;
  escalation_reason?: string;
  payload_json: Record<string, unknown>;
  evidence_json: Record<string, unknown>;
  domain: string | null;
  customer_name?: string | null;
  customer_code?: string | null;
  customer_label?: string | null;
  customer_project_name?: string | null;
  customer_link_status?: 'ok' | 'missing' | 'mismatch' | string | null;
}

export interface ItemListMeta {
  total: number;
  limit: number;
  offset: number;
}

export interface ItemCounts {
  pending: { total: number; by_type: Partial<Record<ProposalType, number>> };
  expiring_soon: { count: number; ttl_hours?: number | null };
  critical_7d: { count: number; warning_count: number };
  decided_month: { approved: number; rejected: number; expired: number };
  tabs: { pending: number; alerts: number; reports: number; done: number };
}

export interface ItemEvent {
  id: string;
  action: 'created' | 'viewed' | 'approved' | 'approved_partial' | 'rejected' | 'expired' | 'note';
  actor: string | null;
  note: string | null;
  created_at: string;
  payload: Record<string, unknown>;
}

export interface LinkRow {
  id: string;
  target_url: string;
  source_url: string;
  anchor_text: string;
  relevance: number;
  selected: boolean;
  status: 'proposed' | 'approved' | 'rejected';
  same_target: boolean;
}

export interface SeoCustomerHit {
  id: string;
  name: string;
  code: string | null;
}

export interface SeoProjectHit {
  id: string;
  name: string;
  status: string;
  domain?: string | null;
}

export interface ReportKpi {
  value?: number | null;
  prev?: number | null;
  delta_pct?: number | null;
  delta_pp?: number | null;
  delta?: number | null;
  value_pct?: number | null;
  prev_pct?: number | null;
}

export interface WeeklyReport {
  id: string;
  title: string;
  status: 'pending_approval' | 'approved' | 'rejected';
  item_id: string | null;
  week: { iso: string; from: string; to: string };
  scope: { customer: { id: string; name: string }; projects: Array<{ id: string; name: string; domain: string | null }> };
  kpis: {
    clicks?: ReportKpi;
    impressions?: ReportKpi;
    ctr?: ReportKpi;
    avg_position?: ReportKpi;
    geo_sov?: ReportKpi;
    proposals?: { approved: number; total: number };
  };
  series?: {
    clicks_8w?: Array<{ week: string; clicks: number }>;
    rank_distribution?: {
      top3: number;
      top4_10: number;
      top11_20: number;
      out20: number;
      tracked_total: number;
      source: 'gsc' | 'wf15';
    };
  };
  alerts?: Array<{ severity: Severity; text: string; workflow_code: string | null; site: string | null }>;
  next_actions?: Array<{ text: string; ref: string | null }>;
  pdf_url: string | null;
  pptx_url?: string | null;
  legacy_note?: string | null;
  content_md?: string | null;
}

export interface ReportSummary {
  id: string;
  title: string;
  status: WeeklyReport['status'] | string;
  week?: { iso: string; from: string; to: string } | null;
  scope_label?: string | null;
  created_at?: string | null;
}

export interface Unavailable {
  unavailable: true;
  message: string;
}

export const UNAVAILABLE_MESSAGE = 'Chưa có dữ liệu. Tính năng này cần bản cập nhật máy chủ.';

export function unavailable(): Unavailable {
  return { unavailable: true, message: UNAVAILABLE_MESSAGE };
}

export function isUnavailable(value: unknown): value is Unavailable {
  return Boolean(value && typeof value === 'object' && (value as Unavailable).unavailable === true);
}
