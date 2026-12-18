import { API_BASE, ApiError, parseJson } from '@/lib/api';

export type AiMode = 'manual' | 'ai_draft' | 'ai_auto';
export type AiStage = 'solution' | 'quote' | 'contract' | 'marketing_plan' | 'content' | 'image' | 'video';
export type AiBadge = 'ai_processing' | 'waiting_human' | 'waiting_approval' | 'done' | 'rejected' | 'skipped' | 'pending';

export const AI_MODE_OPTIONS: Array<{ key: AiMode; label: string; hint: string }> = [
  { key: 'manual', label: 'Thủ công', hint: 'Người làm như hiện tại, AI không động vào.' },
  { key: 'ai_draft', label: 'AI soạn, người duyệt', hint: 'AI làm xong thì dừng chờ người xem/sửa rồi mới đi tiếp.' },
  { key: 'ai_auto', label: 'AI tự động', hint: 'AI làm và tự chuyển bước, chỉ dừng ở cổng duyệt CEO / Leader.' },
];

export const AI_STAGE_OPTIONS: Array<{ key: AiStage; label: string }> = [
  { key: 'solution', label: 'Giải pháp' },
  { key: 'quote', label: 'Báo giá' },
  { key: 'contract', label: 'Hợp đồng' },
  { key: 'marketing_plan', label: 'Kế hoạch Marketing' },
  { key: 'content', label: 'Content' },
  { key: 'image', label: 'Hình ảnh / Design' },
  { key: 'video', label: 'Video' },
];

export interface AiOrchSettings {
  global_mode: AiMode;
  stage_modes: Partial<Record<AiStage, AiMode | null>>;
  value_threshold_vnd: number;
  trigger_statuses: string[];
  final_reviewer_positions: string[];
  updated_by: string;
  updated_at: string | null;
  llm_provider: AiProvider;
  stage_providers: Partial<Record<AiStage, AiProvider | null>>;
  openai_model: string;
  gemini_model: string;
  gemini_fallback_openai: boolean;
  custom_base_url: string;
  custom_model: string;
  custom_fallback_openai: boolean;
  provider_failover?: Array<{ provider: AiProvider; enabled: boolean }>;
}

export type AiProvider = 'openai' | 'gemini' | 'custom';

export const AI_PROVIDER_OPTIONS: Array<{ key: AiProvider; label: string }> = [
  { key: 'openai', label: 'ChatGPT (OpenAI)' },
  { key: 'gemini', label: 'Gemini (Google)' },
  { key: 'custom', label: 'AI khác (OpenAI-compatible)' },
];

/** Example OpenAI-compatible endpoints (hints only; no keys). */
export const CUSTOM_PROVIDER_PRESETS: Array<{ name: string; base_url: string; model_hint: string }> = [
  { name: 'Meta Llama API', base_url: 'https://api.llama.com/compat/v1', model_hint: 'Llama-…' },
  { name: 'Groq', base_url: 'https://api.groq.com/openai/v1', model_hint: 'llama-…' },
  { name: 'Together', base_url: 'https://api.together.xyz/v1', model_hint: 'meta-llama/…' },
  { name: 'xAI', base_url: 'https://api.x.ai/v1', model_hint: 'grok-…' },
  { name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', model_hint: 'deepseek-chat' },
  { name: 'Mistral', base_url: 'https://api.mistral.ai/v1', model_hint: 'mistral-…' },
];

export const AI_MODEL_CHOICES: Record<'openai' | 'gemini', string[]> = {
  openai: ['gpt-6.3-astra', 'gpt-4o-mini', 'gpt-4o'],
  gemini: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
};

export interface AiOrchSettingsView extends AiOrchSettings {
  gemini_key: {
    present: boolean;
    masked: string;
    source: 'db' | 'env' | null;
    encrypted: boolean;
    updated_by: string;
    updated_at: string | null;
  };
  openai_key_present: boolean;
  vault_available: boolean;
  custom_key: { present: boolean; masked: string; updated_by: string; updated_at: string | null };
  provider_health?: Partial<Record<AiProvider, { cooldown_until?: string | null; error_kind?: string | null; error_at?: string | null; error_message?: string | null }>>;
}

export interface AiKeyTestResult {
  ok: boolean;
  provider: AiProvider;
  model: string;
  message?: string;
  key_source?: string | null;
  [k: string]: unknown;
}

export interface AiStep {
  id: number;
  step_key: string;
  label: string;
  stage: AiStage | null;
  mode: AiMode | null;
  status: string;
  badge: AiBadge;
  badge_label: string;
  output_json: Record<string, unknown>;
  handoff_code: string | null;
  handoff_reason: string | null;
  error_text: string | null;
  attempts: number;
  updated_at: string;
}

export interface AiRun {
  id: number;
  lead_id: number;
  status: string;
  current_step: string | null;
  approval_policy: string;
  badge: AiBadge;
  badge_label: string;
  /** Set while the run waits for a human decision on a normal CRM screen (Sales / CEO / GDKD). */
  waiting_on?: { step: string; who: string; label: string; href: string; since?: string } | null;
  context_json: Record<string, unknown>;
  handoff_code: string | null;
  handoff_reason: string | null;
  ceo_decision: string | null;
  ceo_decision_by: string | null;
  ceo_decision_notes: string | null;
  final_decision: string | null;
  final_decision_by: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  steps: AiStep[];
}

export interface AiRunEvent {
  id: number;
  kind: string;
  actor: string;
  message: string;
  created_at: string;
}

export interface AiSalesBriefResult {
  ai: 'started' | 'resumed' | 'confirm_required' | 'declined' | 'manual' | 'unchanged' | 'not_requested' | 'no_sales_brief';
  run_id?: number;
  message?: string;
  state?: AiDealState;
}

export interface AiDealState {
  lead_id: number;
  settings: AiOrchSettings;
  override: { mode: AiMode | null; stage_modes: Partial<Record<AiStage, AiMode | null>>; updated_by: string } | null;
  deal_mode: AiMode;
  step_modes: Record<string, AiMode>;
  run: AiRun | null;
  sales_brief_present?: boolean;
  sales_brief_submitted?: boolean;
}

export interface AiRunListItem {
  id: number;
  lead_id: number;
  lead_name: string;
  status: string;
  current_step: string | null;
  current_step_label: string | null;
  handoff_reason: string | null;
  badge: AiBadge;
  badge_label: string;
  updated_at: string;
  summary_headline: string;
  quote_total_vnd: number | null;
}

export interface AiStaffMember {
  id: number;
  name: string;
  email: string;
  quote_role_id: string;
  agent_persona: string;
  ai_enabled: boolean;
  active: boolean;
}

const BASE = `${API_BASE}/api/v1/ai-orchestrator`;

async function call<T>(token: string, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: 'no-store',
  });
  const data = await parseJson<Record<string, unknown>>(res);
  if (!res.ok) {
    const msg = String(data.message ?? data.error ?? `HTTP ${res.status}`);
    throw new ApiError(msg, res.status, typeof data.error === 'string' ? data.error : undefined);
  }
  return data as T;
}

export const aiOrchApi = {
  getSettings: (t: string) => call<AiOrchSettingsView>(t, '/settings'),
  saveSettings: (t: string, body: Partial<AiOrchSettings>) => call<AiOrchSettingsView>(t, '/settings', { method: 'PUT', body }),
  setGeminiKey: (t: string, api_key: string) => call<AiOrchSettingsView>(t, '/settings/gemini-key', { method: 'PUT', body: { api_key } }),
  removeGeminiKey: (t: string) => call<AiOrchSettingsView>(t, '/settings/gemini-key', { method: 'DELETE' }),
  setCustomKey: (t: string, api_key: string) => call<AiOrchSettingsView>(t, '/settings/custom-key', { method: 'PUT', body: { api_key } }),
  removeCustomKey: (t: string) => call<AiOrchSettingsView>(t, '/settings/custom-key', { method: 'DELETE' }),
  testKey: (t: string, provider: AiProvider) => call<AiKeyTestResult>(t, '/settings/test-key', { method: 'POST', body: { provider } }),
  dealState: (t: string, leadId: number) => call<AiDealState>(t, `/leads/${leadId}`),
  fromSalesBrief: (t: string, leadId: number, body: { via: 'ai' | 'am' | 'am_continue'; continue_ai?: boolean | null }) =>
    call<AiSalesBriefResult>(t, `/leads/${leadId}/from-sales-brief`, { method: 'POST', body }),
  saveOverride: (t: string, leadId: number, body: { mode: AiMode | null; stage_modes?: Partial<Record<AiStage, AiMode | null>> }) =>
    call<unknown>(t, `/leads/${leadId}/override`, { method: 'PUT', body }),
  start: (t: string, leadId: number) => call<{ run: AiRun; events: AiRunEvent[] }>(t, `/leads/${leadId}/start`, { method: 'POST', body: {} }),
  listRuns: (t: string, status?: string) => call<AiRunListItem[]>(t, `/runs${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  runDetail: (t: string, id: number) => call<{ run: AiRun; events: AiRunEvent[] }>(t, `/runs/${id}`),
  resume: (t: string, id: number, note?: string) => call<{ run: AiRun }>(t, `/runs/${id}/resume`, { method: 'POST', body: { note } }),
  retry: (t: string, id: number, fromStep?: string) => call<{ run: AiRun }>(t, `/runs/${id}/retry`, { method: 'POST', body: { from_step: fromStep } }),
  cancel: (t: string, id: number, reason?: string) => call<{ run: AiRun }>(t, `/runs/${id}/cancel`, { method: 'POST', body: { reason } }),
  listAiStaff: (t: string) => call<{ items: AiStaffMember[] }>(t, '/ai-staff'),
  toggleAiStaff: (t: string, id: number, ai_enabled: boolean) =>
    call<AiStaffMember>(t, `/ai-staff/${id}`, { method: 'PATCH', body: { ai_enabled } }),
};

export function formatVnd(n: unknown): string {
  const v = Number(n ?? 0);
  return Number.isFinite(v) && v > 0 ? v.toLocaleString('vi-VN') + ' đ' : '—';
}
