import { API_BASE, ApiError, parseJson } from '@/lib/api';

function authHeaders(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

export async function seoFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { ...authHeaders(token), ...(init?.headers || {}) },
  });
  const body = await parseJson<{ error?: string; message?: string }>(response);
  if (!response.ok) {
    throw new ApiError(body?.message || body?.error || response.statusText, response.status, body?.error);
  }
  return body as T;
}

export interface SeoAgentItem {
  id: string;
  customer_id: string;
  client_id: string | null;
  project_id: string | null;
  domain: string | null;
  proposal_type: string;
  workflow_code: string | null;
  severity: string;
  title: string;
  status: string;
  payload_json: Record<string, unknown>;
  evidence_json: Record<string, unknown>;
  expires_at: string;
  decision_note: string | null;
  created_at: string;
}

export function fetchSeoAgentItems(token: string, status?: string) {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return seoFetch<{ data: { rows: SeoAgentItem[]; counts: Record<string, number> } }>(token, `/api/v1/seo-agent/items${qs}`);
}

export function fetchSeoAgentItem(token: string, id: string) {
  return seoFetch<{ data: SeoAgentItem }>(token, `/api/v1/seo-agent/items/${id}`);
}

export function decideSeoAgentItem(
  token: string,
  id: string,
  action: 'approve' | 'reject',
  body: { note?: string; selected_ids?: string[]; excluded_ids?: string[]; request_changes?: boolean } = {},
) {
  return seoFetch<{ data: { item?: { id: string; status: string }; id?: string; status?: string; site_mutated: boolean } }>(token, `/api/v1/seo-agent/items/${id}/${action}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function fetchSeoAgentTemplates(token: string) {
  return seoFetch<{ data: Array<{ code: string; name: string; group: string; summary: string; status: string }> }>(token, '/api/v1/seo-agent/templates');
}

export function fetchSeoPromptCatalog(token: string, industry?: string) {
  const qs = industry ? `?industry=${encodeURIComponent(industry)}` : '';
  return seoFetch<{ data: Array<{ industry: string; intent: string; promptText: string; priority: number }> }>(token, `/api/v1/seo-agent/prompt-catalog${qs}`);
}

export function previewSeoImport(token: string, xlsxBase64: string) {
  return seoFetch<{ data: { errors: Array<{ sheet: string; row: number; field: string; message: string }>; warnings?: Array<{ message: string }>; bundles?: Array<Record<string, unknown>>; bundle: Record<string, unknown> | null; summary?: { sites: number; caps_to_apply: number; caps_skipped: number } } }>(token, '/api/v1/seo-agent/import/preview', {
    method: 'POST',
    body: JSON.stringify({ xlsx_base64: xlsxBase64 }),
  });
}

export function commitSeoImport(token: string, xlsxBase64: string) {
  return seoFetch<{ data: { siteId: string; status: string; site_mutated: boolean } }>(token, '/api/v1/seo-agent/import/commit', {
    method: 'POST',
    body: JSON.stringify({ xlsx_base64: xlsxBase64 }),
  });
}

export function searchSeoClients(token: string, q: string) {
  return seoFetch<{ data: Array<{ id: string; code: string; name: string }> }>(
    token,
    `/api/v1/seo-agent/clients?q=${encodeURIComponent(q)}`,
  );
}

export function searchSeoCustomers(token: string, q = '') {
  return seoFetch<{ data: Array<{ id: string; name: string; code?: string | null }> }>(
    token,
    `/api/v1/seo-agent/customers?q=${encodeURIComponent(q)}`,
  );
}

export function fetchSeoProjects(token: string, customerId: string) {
  return seoFetch<{ data: { available: boolean; projectCount: number; tier: string | null; projects: Array<{ id: string; name: string; status: string }> } }>(
    token,
    `/api/v1/seo-agent/customers/${encodeURIComponent(customerId)}/projects`,
  );
}

export function createSeoProject(token: string, customerId: string, name: string) {
  return seoFetch<{ data: { id: string; name: string } }>(
    token,
    `/api/v1/seo-agent/customers/${encodeURIComponent(customerId)}/projects`,
    { method: 'POST', body: JSON.stringify({ name }) },
  );
}

export function fetchSeoBudgetPreview(token: string) {
  return seoFetch<{ data: { ai_daily_cap_usd: number | null; dataforseo_daily_cap_usd: number | null } }>(
    token,
    '/api/v1/seo-agent/budget-preview',
  );
}

export function fetchSeoAgentSites(token: string) {
  return seoFetch<{ data: Array<Record<string, unknown>> }>(token, '/api/v1/seo-agent/sites');
}

export function fetchSeoSiteStore(token: string, siteId: string) {
  return seoFetch<{ data: Record<string, unknown> }>(token, `/api/v1/seo-agent/sites/${siteId}/store`);
}

export function fetchSeoKeywords(token: string, siteId: string) {
  return seoFetch<{ data: Array<{ id: string; keyword: string; target_url: string | null; device: string; depth: number; priority: number }> }>(
    token,
    `/api/v1/seo-agent/sites/${siteId}/keywords`,
  );
}

export interface SeoGeoPrompt {
  id: string;
  site_id: string;
  industry: string | null;
  intent: string | null;
  prompt_text: string;
  priority: number;
  active: boolean;
}

export function fetchSeoPrompts(token: string, siteId: string) {
  return seoFetch<{ data: SeoGeoPrompt[] }>(token, `/api/v1/seo-agent/sites/${siteId}/prompts`);
}

export function saveSeoPrompt(token: string, siteId: string, body: { prompt_text: string; industry: string | null; intent: string | null; priority: number }, promptId?: string) {
  const path = promptId
    ? `/api/v1/seo-agent/sites/${siteId}/prompts/${promptId}`
    : `/api/v1/seo-agent/sites/${siteId}/prompts`;
  return seoFetch<{ data: { id: string } }>(token, path, {
    method: promptId ? 'PATCH' : 'POST',
    body: JSON.stringify(body),
  });
}

export function deleteSeoPrompt(token: string, siteId: string, promptId: string) {
  return seoFetch<{ data: { id: string; deleted: boolean } }>(token, `/api/v1/seo-agent/sites/${siteId}/prompts/${promptId}`, {
    method: 'DELETE',
  });
}

export interface SeoTestRun {
  id: string;
  workflow_code: string;
  status: string;
  message: string;
  result_json?: Record<string, unknown>;
  result?: Record<string, unknown>;
  created_at?: string;
}

export function fetchSeoTestRuns(token: string, siteId: string) {
  return seoFetch<{ data: SeoTestRun[] }>(token, `/api/v1/seo-agent/sites/${siteId}/test-runs`);
}

export function startSeoTestRun(token: string, siteId: string, workflowCode: string) {
  return seoFetch<{ data: SeoTestRun }>(token, `/api/v1/seo-agent/sites/${siteId}/test-run`, {
    method: 'POST',
    body: JSON.stringify({ workflow_code: workflowCode }),
  });
}

export function saveSeoOnboarding(token: string, body: Record<string, unknown>) {
  return seoFetch<{ data: { siteId: string; status: string; site_mutated: boolean } }>(token, '/api/v1/seo-agent/onboarding', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function fetchSeoReports(token: string) {
  return seoFetch<{ data: Array<Record<string, unknown>> }>(token, '/api/v1/seo-agent/reports');
}

export function fetchSeoReport(token: string, id: string) {
  return seoFetch<{ data: Record<string, unknown> }>(token, `/api/v1/seo-agent/reports/${id}`);
}

export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[1]); } catch { return star[1]; }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] || fallback;
}

export async function downloadSeoFile(token: string, path: string, filename: string) {
  const response = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    const body = await parseJson<{ error?: string; message?: string }>(response);
    throw new ApiError(body?.message || body?.error || response.statusText, response.status, body?.error);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filenameFromDisposition(response.headers.get('Content-Disposition'), filename);
  link.click();
  URL.revokeObjectURL(url);
}

export function generateWeeklyReport(token: string, body: { customer_id: string; project_ids?: string[]; week?: string }) {
  return seoFetch<{ data: { id: string } }>(token, '/api/v1/seo-agent/reports/generate', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export interface MonthlyReportStatus {
  month: string;
  customer: { id: string; name: string | null; domains?: string[] };
  has_data: boolean;
  narrative: {
    state: 'none' | 'pending' | 'rejected' | 'expired' | 'approved';
    item_id: string | null;
    version: number | null;
    valid_for_current_data: boolean;
    stale_reason: 'not_approved' | 'snapshot_changed' | null;
    unverified_numbers: string[];
  };
  pdf_ready: boolean;
  gsc_windows: Array<{ start: string; end: string }>;
}

export type MonthlyNarrativeResult =
  | { status: 'created'; itemId: string; version: number; unverifiedNumbers: string[]; costUsd: number }
  | { status: 'pending_exists'; itemId: string; version: number }
  | { status: 'waiting_budget'; reason: string }
  | { status: 'provider_not_configured' }
  | { status: 'no_data' }
  | { status: 'failed'; error: string };

const monthlyBase = (customerId: string, month: string) => `/api/v1/seo-agent/reports/monthly/${encodeURIComponent(customerId)}/${encodeURIComponent(month)}`;

export function fetchMonthlyReportStatus(token: string, customerId: string, month: string) {
  return seoFetch<{ data: MonthlyReportStatus }>(token, monthlyBase(customerId, month));
}

export function generateMonthlyNarrative(token: string, customerId: string, month: string) {
  return seoFetch<{ data: MonthlyNarrativeResult }>(token, `${monthlyBase(customerId, month)}/narrative`, { method: 'POST', body: '{}' });
}

export function downloadMonthlyReport(token: string, customerId: string, month: string, kind: 'xlsx' | 'pdf') {
  return downloadSeoFile(token, `${monthlyBase(customerId, month)}/export.${kind}`, `bao-cao-seo_${month}.${kind}`);
}

export function editMonthlyNarrative(token: string, itemId: string, sections: Record<string, unknown>) {
  return seoFetch<{ data: { id: string; unverified_numbers: string[] } }>(token, `/api/v1/seo-agent/items/${encodeURIComponent(itemId)}/narrative`, {
    method: 'PATCH',
    body: JSON.stringify({ sections }),
  });
}

export interface ManualInputRow {
  id: string;
  customer_id: string;
  period: string;
  input_type: string;
  value_json: unknown;
  file_name: string | null;
  note: string;
  entered_by: string;
  entered_at: string;
  updated_by: string;
  updated_at: string;
  approval_status: string;
  approved_by: string | null;
  approved_at: string | null;
  manual_label: string;
}

export interface SourceStatusRow {
  customer_id: string;
  period: string;
  source: string;
  status: string;
  reason: string;
  updated_at: string;
}

export function fetchManualInputs(token: string, query: { customerId?: string; period?: string; inputType?: string }) {
  const params = new URLSearchParams();
  if (query.customerId) params.set('customer_id', query.customerId);
  if (query.period) params.set('period', query.period);
  if (query.inputType) params.set('input_type', query.inputType);
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return seoFetch<{ data: ManualInputRow[] }>(token, `/api/v1/seo-agent/reports/manual-inputs${suffix}`);
}

export function createManualInput(token: string, body: { customer_id: string; period: string; input_type: string; value_json: unknown; file_name?: string | null; note?: string }) {
  return seoFetch<{ data: ManualInputRow }>(token, '/api/v1/seo-agent/reports/manual-inputs', { method: 'POST', body: JSON.stringify(body) });
}

export function updateManualInput(token: string, id: string, body: { value_json?: unknown; file_name?: string | null; note?: string }) {
  return seoFetch<{ data: ManualInputRow }>(token, `/api/v1/seo-agent/reports/manual-inputs/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function decideManualInput(token: string, id: string, decision: 'approve' | 'reject') {
  return seoFetch<{ data: ManualInputRow }>(token, `/api/v1/seo-agent/reports/manual-inputs/${encodeURIComponent(id)}/${decision}`, { method: 'POST', body: '{}' });
}

export function fetchSourceStatus(token: string, customerId: string, period: string) {
  const params = new URLSearchParams({ customer_id: customerId, period });
  return seoFetch<{ data: SourceStatusRow[] }>(token, `/api/v1/seo-agent/reports/source-status?${params.toString()}`);
}

export interface IndexingReport {
  customerId: string;
  period: string;
  flagOn: boolean;
  sitemapUrlCount: number | null;
  sitemapUrlReason: string | null;
  submittedUrlCount: number | null;
  sitemapXmlUrlCount: number | null;
  inspectedUrlCount: number | null;
  indexedUrlCount: number | null;
  indexRate: number | null;
  reportIndexRate: number | null;
  reportIndexRateDisplay: string;
  reportIndexRateLabel: string | null;
  inspectionRatio: number | null;
  inspectionProgress: string | null;
  notIndexedByReason: Record<string, number>;
  knownUrlCount: number | null;
  knownUrlReason: string | null;
  sourceStatus: string;
  sourceReason: string;
  daily: Array<{ day: string; inspected: number; indexed: number }>;
  rows: Array<{ url: string; coverageState: string | null; indexed: boolean; inspectedAt: string }>;
  sitemapCompare: Array<{ source: string; urlCount: number | null; asOf: string | null }>;
}

export interface Ga4Report {
  flagOn: boolean;
  period: string;
  synced: boolean;
  reason: string | null;
  channels: Array<{ channel: string; sessions: number; engagedSessions: number; engagementRate: number | null; eventCount: number; keyEvents: number }>;
  channelTotals: { sessions: number; engagedSessions: number; engagementRate: number | null; eventCount: number; keyEvents: number } | null;
  propertyTotals: { sessions: number; engagedSessions: number; engagementRate: number | null; eventCount: number; keyEvents: number } | null;
  reconciled: boolean | null;
  reconcileNote: string | null;
  previousPropertySessions: number | null;
  sessionsChangeLabel: string | null;
}

export function fetchGa4Report(token: string, query: { customerId: string; period: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  return seoFetch<{ data: Ga4Report }>(token, `/api/v1/seo-agent/reports/ga4?${params.toString()}`);
}

export function fetchIndexingReport(token: string, query: { customerId: string; period: string; status?: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  if (query.status) params.set('status', query.status);
  return seoFetch<{ data: IndexingReport }>(token, `/api/v1/seo-agent/reports/indexing?${params.toString()}`);
}

export function saveSourceStatus(token: string, body: { customer_id: string; period: string; source: string; status: string; reason?: string }) {
  return seoFetch<{ data: SourceStatusRow }>(token, '/api/v1/seo-agent/reports/source-status', { method: 'PUT', body: JSON.stringify(body) });
}

export interface ContentPeriodReport {
  flagOn: boolean;
  period: string;
  plannedCount: number | null;
  plannedReason: string | null;
  publishedCount: number | null;
  publishedReason: string | null;
  indexedCount: number | null;
  indexedReason: string | null;
  articlesWithoutIndexData: number | null;
  articles: Array<{ id: number; title: string; url: string | null; published: boolean; indexed: boolean | null; indexDisplay: string }>;
  audit: Array<{
    url: string;
    pageType: string | null;
    h2Count: number | null;
    imageCount: number | null;
    imagesMissingAlt: number | null;
    internalLinks: number | null;
    externalLinks: number | null;
    faqCount: number | null;
    titleLength: number | null;
    metaDescLength: number | null;
    wordCount: number | null;
    schemaTypes: string[];
    qualityScore: number | null;
  }>;
  auditReason: string | null;
  plan: {
    plannedCount: number;
    approvalStatus: string;
    enteredBy: string;
    enteredAt: string;
    updatedBy: string;
    updatedAt: string;
    approvedBy: string | null;
    approvedAt: string | null;
  } | null;
  manualLabel: string | null;
}

export function fetchContentAuditReport(token: string, query: { customerId: string; period: string; pageType?: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  if (query.pageType) params.set('page_type', query.pageType);
  return seoFetch<{ data: ContentPeriodReport }>(token, `/api/v1/seo-agent/reports/content-audit?${params.toString()}`);
}

export function fetchContentPeriodReport(token: string, query: { customerId: string; period: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  return seoFetch<{ data: ContentPeriodReport }>(token, `/api/v1/seo-agent/reports/content-period?${params.toString()}`);
}

export function saveContentPlan(token: string, body: { customer_id: string; period: string; planned_count: number; note?: string }) {
  return seoFetch<{ data: ContentPeriodReport }>(token, '/api/v1/seo-agent/reports/content-plan', { method: 'POST', body: JSON.stringify(body) });
}

export function decideContentPlan(token: string, body: { customer_id: string; period: string }, decision: 'approve' | 'reject') {
  return seoFetch<{ data: ContentPeriodReport }>(token, `/api/v1/seo-agent/reports/content-plan/${decision}`, { method: 'POST', body: JSON.stringify(body) });
}

export interface CompetitorProfile {
  id: string;
  domain: string;
  name: string;
  competitor_group: string;
  selection_reason: string;
  notes: string;
  source: string;
  entered_by: string;
  entered_at: string;
  updated_by: string;
  updated_at: string;
  approval_status: string;
  approved_by: string | null;
  approved_at: string | null;
}

export interface CompetitorScreen {
  customerId: string;
  period: string;
  flagOn: boolean;
  label: string;
  reason: string | null;
  rows: CompetitorProfile[];
  comparison: CompetitorProfile[];
}

export function fetchCompetitorProfiles(token: string, query: { customerId: string; period: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  return seoFetch<{ data: CompetitorScreen }>(token, `/api/v1/seo-agent/reports/competitors?${params.toString()}`);
}

export function importCompetitorProfiles(token: string, customerId: string) {
  return seoFetch<{ data: { created: number } }>(token, '/api/v1/seo-agent/reports/competitors/import-site', {
    method: 'POST',
    body: JSON.stringify({ customer_id: customerId }),
  });
}

export function updateCompetitorProfile(token: string, id: string, body: { competitor_group?: string; selection_reason?: string; notes?: string; name?: string }) {
  return seoFetch<{ data: CompetitorProfile }>(token, `/api/v1/seo-agent/reports/competitors/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export function decideCompetitorProfile(token: string, id: string, decision: 'approve' | 'reject') {
  return seoFetch<{ data: CompetitorProfile }>(token, `/api/v1/seo-agent/reports/competitors/${id}/${decision}`, { method: 'POST', body: '{}' });
}

export interface BacklinkRow {
  domain: string;
  role: string;
  backlinks: number | null;
  referring_domains: number | null;
  dofollow_ratio: number | null;
  domain_rank: number | null;
  source: string;
  rank_label: string;
  fetched_at: string;
}

export interface BacklinkScreen {
  label: string;
  reason: string | null;
  rows: BacklinkRow[];
  manualInputs: Array<{ id: string; input_type: string; approval_status: string; entered_by: string; entered_at: string; file_name: string | null }>;
}

export function fetchBacklinkReport(token: string, query: { customerId: string; period: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  return seoFetch<{ data: BacklinkScreen }>(token, `/api/v1/seo-agent/reports/backlinks?${params.toString()}`);
}

export function importBacklinkCsv(token: string, body: { customer_id: string; period: string; input_type: string; csv: string; file_name?: string }) {
  return seoFetch<{ data: { id: string } }>(token, '/api/v1/seo-agent/reports/backlinks/csv', { method: 'POST', body: JSON.stringify(body) });
}

export function decideBacklinkCsv(token: string, id: string, decision: 'approve' | 'reject') {
  return seoFetch<{ data: unknown }>(token, `/api/v1/seo-agent/reports/backlinks/csv/${id}/${decision}`, { method: 'POST', body: '{}' });
}

export interface CompetitorMetricsScreen {
  gapReason: string | null;
  trafficReason: string | null;
  trafficLabel: string;
  gaps: Array<{ keyword: string; client_rank: number | null; competitor_domain: string; competitor_position: number; rank_check_date: string }>;
  traffic: Array<{ domain: string; estimated_traffic: number | null; label: string; fetched_at: string }>;
  ranks: Array<{ keyword: string; client_rank: number | null; check_date: string; competitors: Array<{ domain: string; position: number }>; source: string }>;
}

export function fetchCompetitorMetrics(token: string, query: { customerId: string; period: string }) {
  const params = new URLSearchParams({ customer_id: query.customerId, period: query.period });
  return seoFetch<{ data: CompetitorMetricsScreen }>(token, `/api/v1/seo-agent/reports/competitor-metrics?${params.toString()}`);
}
