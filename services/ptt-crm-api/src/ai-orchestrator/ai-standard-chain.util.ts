/**
 * Standard-chain helpers for the AI orchestrator (Giao AI = same CRM flow as Giao AM).
 * Pure functions only, so they are unit-tested without a database.
 */
import type { SolutionAiSections } from '../leads-funnel/solution-ai-draft.util';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {};
}
function text(v: unknown, max = 4000): string {
  return String(v ?? '').trim().slice(0, max);
}
function list(v: unknown): string[] {
  return (Array.isArray(v) ? v : []).map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? Object.values(x as Rec).map((y) => text(y, 400)).filter(Boolean).join(' — ') : text(x, 400))).map((s) => s.trim()).filter(Boolean);
}
function bullets(items: string[]): string {
  return items.map((s) => '- ' + s).join('\n');
}

/** Persona of the AI staff who acts as the AM (Solution + quote + contract draft). */
export const AI_AM_PERSONA = 'account-manager';
/** Id of the Solution PDF the AI uploads into the preliminary plan (replaced on each new version). */
export const AI_SOLUTION_FILE_ID = 'ai-solution-pdf';

/** Map the orchestrator's Solution JSON to the CRM "Solution AI draft" sections (no extra LLM call). */
export function solutionSectionsFromAi(solution: Rec, brief: Rec): SolutionAiSections {
  const phases = (Array.isArray(solution.phases) ? solution.phases : []).map((p) => {
    const r = rec(p);
    const head = [text(r.name, 200), text(r.duration, 100)].filter(Boolean).join(' — ');
    const deliv = list(r.deliverables);
    return head + (deliv.length ? ': ' + deliv.join('; ') : '');
  }).filter(Boolean);
  const kpis = (Array.isArray(solution.kpis) ? solution.kpis : []).map((k) => {
    const r = rec(k);
    return [text(r.name, 200), text(r.target, 200)].filter(Boolean).join(': ');
  }).filter(Boolean);
  const context = [
    text(brief.customer_name, 200) ? 'Khách hàng: ' + text(brief.customer_name, 200) : '',
    text(brief.industry, 200) ? 'Ngành: ' + text(brief.industry, 200) : '',
    list(brief.needs).length ? 'Nhu cầu:\n' + bullets(list(brief.needs)) : '',
    list(brief.goals).length ? 'Mục tiêu khách:\n' + bullets(list(brief.goals)) : '',
  ].filter(Boolean).join('\n');
  const strategy = [text(solution.strategy, 6000), list(solution.scope_items).length ? 'Phạm vi dịch vụ:\n' + bullets(list(solution.scope_items)) : '']
    .filter(Boolean).join('\n\n');
  return {
    executive_summary: text(solution.executive_overview, 6000) || text(solution.title, 300),
    client_context: context,
    objectives: kpis.length ? bullets(kpis) : bullets(list(brief.goals)),
    strategy,
    channel_plan: bullets(list(solution.channels)),
    timeline: phases.length ? bullets(phases) : text(brief.timeline, 500),
    budget: 'Chi phí theo Bảng báo giá CRM (lập sau khi Sales duyệt Solution), giá lấy từ bảng giá chuẩn.',
    team: 'Đội ngũ PTT phụ trách theo từng vai trò trong bảng báo giá (AM, chiến lược, nội dung, thiết kế, quảng cáo...).',
    risks: bullets(list(solution.assumptions)),
    next_steps: bullets(['Sales xem và duyệt Solution', 'AM lập bảng báo giá và hợp đồng nháp', 'CEO duyệt báo giá']),
  };
}

export type QuoteCatalogItem = {
  code: string;
  service_code: string;
  est_hours: number;
  default_qty: number;
  unit: string;
  billable: boolean;
  client_only: boolean;
  role_code: string;
};

export type QuoteSheetBody = {
  service_codes: string[];
  lines: Array<{ item_code: string; staff_id: number | null; hours: number; qty: number; included: boolean }>;
};

/**
 * Build the quote_sheet body the AM screen saves (PUT presales/quote-sheet): services (max 4) + one line per
 * picked catalog item, staffed by the given staff (Phase 1: the AI AM). Items that cannot go on the sheet are
 * returned in missing with a Vietnamese reason.
 */
export function buildQuoteSheetBody(input: {
  picks: Array<{ code: string; qty?: number }>;
  catalog: QuoteCatalogItem[];
  staffId: number;
  months?: number | null;
  maxServices?: number;
  staffForRole?: (roleCode: string) => number | null;
}): { body: QuoteSheetBody; missing: string[]; included: number } {
  const maxServices = input.maxServices ?? 4;
  const byCode = new Map(input.catalog.map((i) => [i.code.trim().toUpperCase(), i]));
  const missing: string[] = [];
  const chosen: Array<{ item: QuoteCatalogItem; qty?: number }> = [];
  const seen = new Set<string>();
  for (const p of input.picks) {
    const key = String(p.code ?? '').trim().toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const item = byCode.get(key);
    if (!item) {
      missing.push(key + ' (không có trong bảng báo giá CRM)');
      continue;
    }
    chosen.push({ item, qty: p.qty });
  }
  const counts = new Map<string, number>();
  for (const c of chosen) counts.set(c.item.service_code, (counts.get(c.item.service_code) ?? 0) + 1);
  const validService = (code: string) => /^[A-Z0-9]{2,8}$/.test(code);
  const services = [...counts.entries()]
    .filter(([code]) => validService(code))
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxServices)
    .map(([code]) => code);
  const keep = new Set(services);
  const lines: QuoteSheetBody['lines'] = [];
  let included = 0;
  for (const { item, qty } of chosen) {
    if (!keep.has(item.service_code)) {
      missing.push(item.code + ' (dịch vụ ' + item.service_code + ' vượt quá ' + maxServices + ' dịch vụ trên một bảng báo giá)');
      continue;
    }
    const chargeable = item.billable && !item.client_only && item.role_code.toLowerCase() !== 'client';
    const monthly = /month|tháng|thang/i.test(item.unit);
    const q = qty && qty > 0 ? qty : monthly && input.months ? input.months : item.default_qty > 0 ? item.default_qty : 1;
    const staff = input.staffForRole?.(item.role_code) ?? input.staffId;
    lines.push({ item_code: item.code, staff_id: chargeable ? staff : null, hours: item.est_hours, qty: q, included: chargeable });
    if (chargeable) included += 1;
  }
  return { body: { service_codes: services, lines }, missing, included };
}

export type SolutionWait = 'approved' | 'edits_requested' | 'waiting_sales' | 'unexpected';

/** What happened after the AI released the Solution to Sales (markers the human screens write). */
export function solutionWaitState(ps: Rec): SolutionWait {
  if (
    text(ps.solution_approved_at) ||
    text(ps.quote_offered_at) ||
    text(ps.quote_accepted_at) ||
    text(ps.quote_sent_back_at) ||
    text(ps.quote_approved_at) ||
    text(ps.contract_created_at) ||
    text(ps.contract_signed_at) ||
    text(ps.implementation_status)
  ) {
    return 'approved';
  }
  const hs = text(ps.handoff_status);
  if (hs === 'released') return 'waiting_sales';
  if (hs === 'with_solution') return 'edits_requested';
  return 'unexpected';
}

export type QuoteWait = 'approved' | 'edits_requested' | 'waiting_ceo' | 'not_sent';

/** What happened after the AI sent the quote to the CEO (approve-quote / request-quote-edits markers). */
export function quoteWaitState(ps: Rec, quotePhase?: string | null): QuoteWait {
  const phase = text(quotePhase);
  if (
    text(ps.quote_approved_at) ||
    text(ps.contract_created_at) ||
    text(ps.contract_signed_at) ||
    phase === 'trien_khai' ||
    phase === 'contract'
  ) {
    return 'approved';
  }
  if (text(ps.quote_sent_back_at) || phase === 'ceo_review' || phase === 'sale_review') return 'waiting_ceo';
  if (text(ps.quote_change_note)) return 'edits_requested';
  return 'not_sent';
}

/** Vietnamese list of what is missing before the quote may go to the CEO (all 3 files + a ready sheet). */
export function missingBeforeCeo(input: {
  hasSolution: boolean;
  hasQuoteFile: boolean;
  hasContractFile: boolean;
  includedCount: number;
  missingStaffCount: number;
}): string[] {
  const out: string[] = [];
  if (!input.hasSolution) out.push('Thiếu file Solution (PDF hoặc bản Solution trong Kế hoạch MKT sơ bộ).');
  if (input.includedCount < 1) out.push('Bảng báo giá chưa có việc nào được tính tiền.');
  if (input.missingStaffCount > 0) out.push('Còn ' + input.missingStaffCount + ' việc tính tiền chưa gán nhân sự.');
  if (!input.hasQuoteFile) out.push('Thiếu file báo giá (Excel).');
  if (!input.hasContractFile) out.push('Thiếu file hợp đồng nháp (DOCX).');
  return out;
}

/** A stored file is stale when it was made before the latest AI change of the quote sheet. */
export function fileIsStale(fileCreatedAt: string | null | undefined, sheetSavedAt: string | null | undefined): boolean {
  if (!fileCreatedAt) return true;
  if (!sheetSavedAt) return false;
  const f = new Date(fileCreatedAt).getTime();
  const s = new Date(sheetSavedAt).getTime();
  if (!Number.isFinite(f) || !Number.isFinite(s)) return false;
  return f < s;
}
