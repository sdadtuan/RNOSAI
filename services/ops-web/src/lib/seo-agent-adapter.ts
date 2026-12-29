import { ApiError } from '@/lib/api';
import {
  UNAVAILABLE_MESSAGE,
  unavailable,
  type ItemCounts,
  type ItemEvent,
  type ItemListMeta,
  type ItemTab,
  type LinkRow,
  type ProposalType,
  type ReportSummary,
  type SeoItem,
  type Severity,
  type Unavailable,
  type WeeklyReport,
} from '@/lib/seo-agent-contract';
import { severityGroupOf } from '@/lib/seo/vi-format';
import { alertTitleMatches, normalizeAlertTitleQuery } from '@/lib/seo-uat-batch3';
import {
  fetchSeoAgentItem,
  fetchSeoAgentItems,
  fetchSeoReport,
  fetchSeoReports,
  seoFetch,
} from '@/lib/seo-agent-api';

const PROPOSAL_TYPES = new Set<string>([
  'schema_jsonld', 'content_brief', 'content_draft', 'internal_links', 'technical_fix',
  'onpage', 'keyword_cluster', 'report', 'report_narrative', 'alert',
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asType(value: unknown): ProposalType {
  const text = String(value ?? '');
  return PROPOSAL_TYPES.has(text) ? text as ProposalType : 'technical_fix';
}

function asSeverity(value: unknown): Severity {
  const text = String(value ?? 'info');
  if (text === 'critical' || text === 'high' || text === 'medium' || text === 'low' || text === 'info') return text;
  return 'info';
}

export function adaptLegacyItem(row: Record<string, unknown>): SeoItem {
  const payload = asRecord(row.payload ?? row.payload_json);
  const proposal = asType(row.proposal_type);
  const kind = row.kind === 'alert' || row.kind === 'report' || row.kind === 'proposal'
    ? row.kind
    : proposal === 'alert' ? 'alert' : proposal === 'report' ? 'report' : 'proposal';
  const severity = asSeverity(row.severity);
  const domain = row.domain == null ? null : String(row.domain);
  const site = row.site && typeof row.site === 'object'
    ? row.site as SeoItem['site']
    : domain
      ? { id: String(row.site_id ?? ''), domain, project_name: row.project_name == null ? null : String(row.project_name) }
      : null;
  return {
    id: String(row.id ?? ''),
    external_ref: row.external_ref == null || row.external_ref === '' ? null : String(row.external_ref),
    kind,
    proposal_type: proposal,
    workflow_code: row.workflow_code == null ? null : String(row.workflow_code),
    severity,
    severity_group: row.severity_group === 'critical' || row.severity_group === 'warning' || row.severity_group === 'info'
      ? row.severity_group
      : severityGroupOf(severity),
    title: String(row.title ?? ''),
    summary: row.summary == null ? null : String(row.summary),
    status: (['pending', 'approved', 'rejected', 'expired', 'open'].includes(String(row.status)) ? row.status : 'pending') as SeoItem['status'],
    site,
    customer_id: String(row.customer_id ?? ''),
    client_id: row.client_id == null ? null : String(row.client_id),
    project_id: row.project_id == null ? null : String(row.project_id),
    created_at: String(row.created_at ?? ''),
    expires_at: row.expires_at == null ? null : String(row.expires_at),
    seconds_to_expiry: typeof row.seconds_to_expiry === 'number' ? row.seconds_to_expiry : null,
    decided_by: row.decided_by == null ? null : String(row.decided_by),
    decided_at: row.decided_at == null ? null : String(row.decided_at),
    decision_note: row.decision_note == null ? null : String(row.decision_note),
    approval_id: row.approval_id == null ? null : String(row.approval_id),
    parent_item_id: row.parent_item_id == null ? null : String(row.parent_item_id),
    payload,
    payload_json: asRecord(row.payload_json ?? payload),
    evidence_json: asRecord(row.evidence_json),
    domain,
    customer_name: row.customer_name == null ? null : String(row.customer_name),
    customer_code: row.customer_code == null ? null : String(row.customer_code),
    customer_label: row.customer_label == null ? null : String(row.customer_label),
    customer_project_name: row.customer_project_name == null ? null : String(row.customer_project_name),
    customer_link_status: row.customer_link_status == null ? null : String(row.customer_link_status),
    escalation_required: Boolean(row.escalation_required),
    escalation_reason: row.escalation_reason == null ? '' : String(row.escalation_reason),
  };
}

function missing(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 405);
}

function matchesQuery(row: SeoItem, query: ItemQuery): boolean {
  if (query.tab === 'alerts' && row.kind !== 'alert' && row.proposal_type !== 'alert') return false;
  if (query.tab === 'reports' && row.kind !== 'report' && row.proposal_type !== 'report') return false;
  if (query.tab === 'done' && !['approved', 'rejected', 'expired'].includes(row.status)) return false;
  if (query.tab === 'pending' && (row.status !== 'pending' || row.kind === 'alert' || row.proposal_type === 'alert' || row.proposal_type === 'report')) return false;
  if (query.status && row.status !== query.status) return false;
  if (query.proposal_type && row.proposal_type !== query.proposal_type) return false;
  if (query.severity_group && row.severity_group !== query.severity_group) return false;
  if (query.q && !alertTitleMatches(`${row.title} ${row.external_ref ?? ''}`, normalizeAlertTitleQuery(query.q))) return false;
  return true;
}

export interface ItemQuery {
  tab?: ItemTab;
  kind?: string;
  status?: string;
  site_id?: string;
  customer_id?: string;
  project_id?: string;
  seo_project_id?: string;
  proposal_type?: string;
  severity_group?: string;
  from?: string;
  to?: string;
  q?: string;
  sort?: string;
  limit?: number;
  offset?: number;
}

function queryString(query: ItemQuery): string {
  const params = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => {
    if (value != null && value !== '') params.set(key, String(value));
  });
  const text = params.toString();
  return text ? `?${text}` : '';
}

export interface ItemListResult {
  rows: SeoItem[];
  counts: Record<string, number>;
  meta: ItemListMeta;
  unavailable?: string;
}

// ADAPTER: endpoint planned in Agent A batch 4 (see agent-A spec section 8.3); remove when merged
export async function loadSeoItems(token: string, query: ItemQuery): Promise<ItemListResult> {
  const limit = Math.min(query.limit ?? 25, 100);
  const offset = query.offset ?? 0;
  try {
    const body = await seoFetch<{ data: { rows: Array<Record<string, unknown>>; counts?: Record<string, number> }; meta?: ItemListMeta }>(
      token,
      `/api/v1/seo-agent/items${queryString({ ...query, limit, offset })}`,
    );
    const rows = (body.data.rows ?? []).map((row) => adaptLegacyItem(row));
    if (!body.meta) {
      const filtered = rows.filter((row) => matchesQuery(row, query));
      return {
        rows: filtered.slice(offset, offset + limit),
        counts: body.data.counts ?? {},
        meta: { total: filtered.length, limit, offset },
      };
    }
    return { rows, counts: body.data.counts ?? {}, meta: body.meta };
  } catch (err) {
    if (!missing(err)) throw err;
    try {
      const legacy = await fetchSeoAgentItems(token, query.tab === 'pending' ? 'pending' : undefined);
      const filtered = legacy.data.rows
        .map((row) => adaptLegacyItem(row as unknown as Record<string, unknown>))
        .filter((row) => matchesQuery(row, query));
      return { rows: filtered.slice(offset, offset + limit), counts: legacy.data.counts, meta: { total: filtered.length, limit, offset } };
    } catch (inner) {
      if (missing(inner)) return { rows: [], counts: {}, meta: { total: 0, limit, offset }, unavailable: UNAVAILABLE_MESSAGE };
      throw inner;
    }
  }
}

// ADAPTER: endpoint planned in Agent A batch 4 (see agent-A spec section 8.3); remove when merged
export async function loadSeoItem(token: string, id: string): Promise<SeoItem | Unavailable> {
  try {
    const body = await seoFetch<{ data: Record<string, unknown> }>(token, `/api/v1/seo-agent/items/${encodeURIComponent(id)}`);
    return adaptLegacyItem(body.data);
  } catch (err) {
    if (!missing(err)) throw err;
    try {
      const legacy = await fetchSeoAgentItem(token, id);
      return adaptLegacyItem(legacy.data as unknown as Record<string, unknown>);
    } catch (inner) {
      if (missing(inner)) return unavailable();
      throw inner;
    }
  }
}

// ADAPTER: endpoint planned in Agent A batch 4 (see agent-A spec section 8.3); remove when merged
export async function loadItemCounts(token: string, query: ItemQuery): Promise<ItemCounts | Unavailable> {
  const { tab: _tab, status: _status, limit: _limit, offset: _offset, ...filters } = query;
  try {
    const body = await seoFetch<{ data: ItemCounts }>(token, `/api/v1/seo-agent/items/counts${queryString(filters)}`);
    return body.data;
  } catch (err) {
    if (missing(err)) return unavailable();
    throw err;
  }
}

// ADAPTER: endpoint planned in Agent A batch 4 (see agent-A spec section 8.3); remove when merged
export async function loadItemEvents(token: string, id: string): Promise<ItemEvent[] | Unavailable> {
  try {
    const body = await seoFetch<{ data: ItemEvent[] }>(token, `/api/v1/seo-agent/items/${encodeURIComponent(id)}/events`);
    return body.data ?? [];
  } catch (err) {
    if (missing(err)) return unavailable();
    throw err;
  }
}

export interface LinkPage {
  rows: LinkRow[];
  meta: { total: number; selected_total: number; target_pages: number; limit: number; offset: number };
}

// ADAPTER: endpoint planned in Agent A batch 5 (see agent-A spec section 8.3); remove when merged
export async function loadItemLinks(token: string, id: string, query: { limit?: number; offset?: number; q?: string }): Promise<LinkPage | Unavailable> {
  const params = new URLSearchParams();
  if (query.limit) params.set('limit', String(query.limit));
  if (query.offset) params.set('offset', String(query.offset));
  if (query.q) params.set('q', query.q);
  const qs = params.toString();
  try {
    const body = await seoFetch<{ data: LinkRow[]; meta?: LinkPage['meta'] }>(
      token,
      `/api/v1/seo-agent/items/${encodeURIComponent(id)}/links${qs ? `?${qs}` : ''}`,
    );
    return {
      rows: body.data ?? [],
      meta: body.meta ?? { total: body.data?.length ?? 0, selected_total: 0, target_pages: 0, limit: query.limit ?? 25, offset: query.offset ?? 0 },
    };
  } catch (err) {
    if (missing(err)) return unavailable();
    throw err;
  }
}

function isWeekly(value: Record<string, unknown>): boolean {
  const scope = value.scope;
  const week = value.week;
  if (!value.kpis || typeof value.kpis !== 'object' || !week || typeof week !== 'object') return false;
  if (!scope || typeof scope !== 'object') return false;
  const projects = (scope as { projects?: unknown }).projects;
  const customer = (scope as { customer?: unknown }).customer;
  return Boolean(customer && typeof customer === 'object' && Array.isArray(projects));
}

// ADAPTER: endpoint planned in Agent A batch 9 (see agent-A spec section 8.3); remove when merged
export async function loadWeeklyReport(token: string, id: string): Promise<WeeklyReport | Unavailable> {
  try {
    const body = await seoFetch<{ data: Record<string, unknown> }>(token, `/api/v1/seo-agent/reports/${encodeURIComponent(id)}`);
    return adaptReport(body.data);
  } catch (err) {
    if (!missing(err)) throw err;
    try {
      const legacy = await fetchSeoReport(token, id);
      return adaptReport(legacy.data);
    } catch (inner) {
      if (missing(inner)) return unavailable();
      throw inner;
    }
  }
}

export function adaptReport(row: Record<string, unknown>): WeeklyReport {
  if (isWeekly(row)) {
    return row as unknown as WeeklyReport;
  }
  const kpis = asRecord(row.kpis);
  return {
    id: String(row.id ?? ''),
    title: String(row.title ?? 'Báo cáo tuần'),
    status: row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending_approval',
    item_id: row.item_id == null ? null : String(row.item_id),
    week: { iso: String(row.week ?? ''), from: String(row.period_from ?? ''), to: String(row.period_to ?? '') },
    scope: {
      customer: { id: String(row.customer_id ?? ''), name: String(row.customer_name ?? '') },
      projects: [],
    },
    kpis: {
      clicks: numberKpi(kpis.clicks),
      impressions: numberKpi(kpis.impressions),
      ctr: numberKpi(kpis.ctr),
      avg_position: numberKpi(kpis.avg_position),
    },
    pdf_url: row.pdf_url == null ? null : String(row.pdf_url),
    content_md: row.content_md == null ? null : String(row.content_md),
    legacy_note: 'Biểu đồ cần dữ liệu báo cáo mới hơn. Các chỉ số dưới đây là phần máy chủ đang trả về.',
  };
}

function numberKpi(value: unknown): { value: number | null } | undefined {
  if (typeof value === 'number') return { value };
  if (value && typeof value === 'object' && 'value' in value) return value as { value: number | null };
  return undefined;
}

// ADAPTER: endpoint planned in Agent A batch 9 (see agent-A spec section 8.3); remove when merged
export function reportProjectLabel(report: { scope: { projects: Array<{ domain?: string | null; name?: string | null }> } }): string {
  return report.scope.projects.map((project) => project.domain || project.name || '').filter(Boolean).join(' + ');
}

export async function loadWeeklyReports(token: string, query: { week?: string; customer_id?: string; project_id?: string; limit?: number; offset?: number }): Promise<{ rows: ReportSummary[]; total?: number; unavailable?: string }> {
  const params = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => { if (value != null && value !== '') params.set(key, String(value)); });
  const qs = params.toString();
  try {
    const body = await seoFetch<{ data: ReportSummary[]; meta?: { total?: number } }>(token, `/api/v1/seo-agent/reports${qs ? `?${qs}` : ''}`);
    return { rows: body.data ?? [], total: body.meta?.total ?? body.data?.length ?? 0 };
  } catch (err) {
    if (!missing(err)) throw err;
    try {
      const legacy = await fetchSeoReports(token);
      const rows = (legacy.data ?? []).map((row) => ({
        id: String(row.id ?? ''),
        title: String(row.title ?? 'Báo cáo tuần'),
        status: String(row.status ?? 'pending_approval'),
        week: row.period_from ? { iso: '', from: String(row.period_from), to: String(row.period_to ?? '') } : null,
        created_at: row.created_at == null ? null : String(row.created_at),
      }));
      return { rows };
    } catch (inner) {
      if (missing(inner)) return { rows: [], unavailable: UNAVAILABLE_MESSAGE };
      throw inner;
    }
  }
}

export { unavailable };
