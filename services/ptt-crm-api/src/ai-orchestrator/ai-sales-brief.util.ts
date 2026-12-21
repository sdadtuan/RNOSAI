/**
 * Pure helpers for the AI Agent quản lý follow-up work:
 * - normalise a Sales Discovery brief into the orchestrator brief (no LLM call)
 * - classify LLM errors as transient (auto-retry with backoff) or permanent (hand off now)
 */

export interface SalesBriefLike {
  company_name?: string;
  industry?: string;
  flagship_product?: string;
  websites?: string;
  contact_name?: string;
  job_title?: string;
  budget_authority?: string;
  services?: string[];
  biggest_problem?: string;
  marketing_goal?: string;
  priority_product?: string;
  target_customers?: string;
  region?: string;
  channels?: string[];
  current_results?: string;
  difficulties?: string;
  budget_band?: string;
  timeline_band?: string;
  call_notes?: string;
  temperature?: string;
}

const BUDGET_VI: Record<string, string> = {
  under_10: 'Dưới 10 triệu/tháng',
  '10_30': '10–30 triệu/tháng',
  '30_50': '30–50 triệu/tháng',
  '50_100': '50–100 triệu/tháng',
  over_100: 'Trên 100 triệu/tháng',
  unknown: 'Chưa xác định',
};
const TIMELINE_VI: Record<string, string> = {
  this_month: 'Ngay trong tháng',
  '1_3': '1–3 tháng',
  '3_6': '3–6 tháng',
  unknown: 'Chưa xác định',
};
const AUTHORITY_VI: Record<string, string> = {
  yes: 'Người liên hệ có quyền quyết định ngân sách',
  no: 'Người liên hệ không có quyền quyết định ngân sách',
  unknown: 'Chưa rõ quyền quyết định ngân sách',
};

function s(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}
function list(v: unknown): string[] {
  return Array.isArray(v) ? v.map(s).filter(Boolean) : [];
}
function label(map: Record<string, string>, v: unknown): string {
  const k = s(v);
  if (!k) return '';
  return map[k] ?? k;
}
function known(v: string): boolean {
  return Boolean(v) && !/^chưa (xác định|rõ)/i.test(v);
}

/** A Sales brief is usable when it has at least a need/problem or a goal. */
export function isUsableSalesBrief(b: SalesBriefLike | null | undefined): boolean {
  if (!b) return false;
  return Boolean(s(b.biggest_problem) || s(b.marketing_goal) || list(b.services).length);
}

/** Map Sales Discovery brief → orchestrator brief structure (same keys as the AI brief step). */
export function salesBriefToOrchBrief(b: SalesBriefLike, serviceSlug?: string | null): Record<string, unknown> {
  const needs = [s(b.biggest_problem), s(b.difficulties)].filter(Boolean);
  const goals = [s(b.marketing_goal)].filter(Boolean);
  const budget = label(BUDGET_VI, b.budget_band);
  const timeline = label(TIMELINE_VI, b.timeline_band);
  const contact = [s(b.contact_name), s(b.job_title)].filter(Boolean).join(' — ');
  const authority = label(AUTHORITY_VI, s(b.budget_authority));
  const decision = [contact, authority].filter(Boolean);
  const services = list(b.services);
  const missing: string[] = [];
  if (!known(budget)) missing.push('Ngân sách dự kiến');
  if (!known(timeline)) missing.push('Timeline triển khai');
  if (!s(b.industry)) missing.push('Ngành nghề');
  return {
    source: 'sales_brief',
    customer_name: s(b.company_name),
    industry: s(b.industry),
    needs: needs.length ? needs : services.map((x) => 'Quan tâm dịch vụ: ' + x),
    goals,
    budget_hint: budget || 'Chưa xác định',
    services_interested: services,
    timeline: timeline || 'Chưa xác định',
    decision_makers: decision,
    risks: [],
    special_requests: [],
    target_customers: s(b.target_customers),
    region: s(b.region),
    channels: list(b.channels),
    current_results: s(b.current_results),
    flagship_product: s(b.flagship_product),
    priority_product: s(b.priority_product),
    websites: s(b.websites),
    sales_call_notes: s(b.call_notes),
    lead_temperature: s(b.temperature),
    missing,
    // Sales already reviewed and submitted the brief: never block on missing optional fields.
    blocking: false,
    service_slug: s(serviceSlug) || services[0] || null,
  };
}

// ---------------- transient LLM errors ----------------

export const LLM_RETRY_DELAYS_MS = [60_000, 180_000, 600_000];
/** Total attempts (initial + retries) before handing off as llm_error. */
export const LLM_MAX_ATTEMPTS = 4;

export function isTransientLlmError(message: string): boolean {
  const m = String(message ?? '');
  // Failover summary: at least one provider failed transiently -> worth retrying later.
  if (m.includes('[transient-all]')) return true;
  if (/credit_balance_exhausted|insufficient_quota|no credits remaining|billing/i.test(m)) return false;
  if (/LLM HTTP 40[123]\b/.test(m)) return false;
  if (/LLM HTTP (429|500|502|503|504)\b/.test(m)) return true;
  if (/UNAVAILABLE|overloaded|high demand|rate.?limit/i.test(m) && !/quota/i.test(m)) return true;
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|fetch failed|socket hang up/i.test(m)) return true;
  if (/llm_timeout|llm_provider_error/i.test(m) && /(50[0234]|429|timeout)/i.test(m)) return true;
  return false;
}

/** Delay before retry number n (1-based retry index). */
export function retryDelayMs(retryIndex: number): number {
  const i = Math.max(0, Math.min(LLM_RETRY_DELAYS_MS.length - 1, retryIndex - 1));
  return LLM_RETRY_DELAYS_MS[i];
}
