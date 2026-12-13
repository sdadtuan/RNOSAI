import { API_BASE, ApiError, parseJson } from '@/lib/api';

function authHeaders(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

async function seoFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { ...authHeaders(token), ...(init?.headers || {}) },
  });
  const body = await parseJson<{ error?: string; message?: string }>(response);
  if (!response.ok) {
    throw new ApiError(body?.message || body?.error || response.statusText, response.status);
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

export function decideSeoAgentItem(token: string, id: string, action: 'approve' | 'reject', note?: string) {
  return seoFetch<{ data: { id: string; status: string; site_mutated: boolean } }>(token, `/api/v1/seo-agent/items/${id}/${action}`, {
    method: 'POST',
    body: JSON.stringify({ note }),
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
  return seoFetch<{ data: { errors: Array<{ sheet: string; row: number; field: string; message: string }>; bundle: Record<string, unknown> | null } }>(token, '/api/v1/seo-agent/import/preview', {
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
  return seoFetch<{ data: Array<{ id: string; name: string }> }>(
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

export async function downloadSeoFile(token: string, path: string, filename: string) {
  const response = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new ApiError(response.statusText, response.status);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
