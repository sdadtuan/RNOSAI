import { AI_STAGES, type AiStage, type AiStepKey, AI_STEP_STAGE } from './ai-orchestrator.types';

export const AI_PROVIDERS = ['openai', 'gemini', 'custom'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const AI_PROVIDER_LABEL_VI: Record<AiProvider, string> = {
  openai: 'ChatGPT (OpenAI)',
  gemini: 'Gemini (Google)',
  custom: 'AI khác (OpenAI-compatible)',
};

/** Orchestrator-only default. Other CRM AI features keep PTT_AI_LLM_MODEL (gpt-4o-mini). */
export const DEFAULT_OPENAI_ORCH_MODEL = 'gpt-6.3-astra';
/** Stable Gemini Flash with a free tier per https://ai.google.dev/gemini-api/docs/pricing (checked 2026-12-17). */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

export const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';

export const OPENAI_MODEL_CHOICES = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.5', 'gpt-5.4', 'gpt-4o-mini'];
export const GEMINI_MODEL_CHOICES = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

export function normalizeProvider(raw: unknown): AiProvider | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'chatgpt') return 'openai';
  if (v === 'other' || v === 'ai_khac') return 'custom';
  return (AI_PROVIDERS as readonly string[]).includes(v) ? (v as AiProvider) : null;
}

export function normalizeStageProviders(raw: unknown): Partial<Record<AiStage, AiProvider | null>> {
  const out: Partial<Record<AiStage, AiProvider | null>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const stage of AI_STAGES) {
    const p = normalizeProvider((raw as Record<string, unknown>)[stage]);
    if (p) out[stage] = p;
  }
  return out;
}

export function normalizeModelName(raw: unknown, fallback: string): string {
  const v = String(raw ?? '').trim();
  if (!v) return fallback;
  return /^[A-Za-z0-9._:\/-]{1,80}$/.test(v) ? v : fallback;
}

/** Stage provider override ?? global provider. */
export function resolveProvider(
  stage: AiStage | null,
  settings: { llm_provider: AiProvider; stage_providers: Partial<Record<AiStage, AiProvider | null>> },
): AiProvider {
  if (stage) {
    const p = settings.stage_providers?.[stage];
    if (p) return p;
  }
  return settings.llm_provider;
}

export function resolveStepProvider(
  step: AiStepKey,
  settings: { llm_provider: AiProvider; stage_providers: Partial<Record<AiStage, AiProvider | null>> },
): AiProvider {
  return resolveProvider(AI_STEP_STAGE[step] ?? null, settings);
}

/**
 * OpenAI reasoning families (gpt-5x, gpt-6x, o1/o3/o4...) reject `max_tokens` and non-default `temperature`
 * (verified 2026-12-17 with gpt-6.3-astra: "Unsupported parameter: 'max_tokens'" and
 * "temperature does not support 0.3 ... Only the default (1)").
 */
export function isOpenAiReasoningModel(model: string): boolean {
  const m = String(model ?? '').trim().toLowerCase();
  return /^(gpt-5|gpt-6|o1|o3|o4)/.test(m) && !/chat/.test(m);
}

/** Normalize an OpenAI-compatible base URL ('' if empty). Returns null if invalid. Strips a trailing /chat/completions. */
export function normalizeBaseUrl(raw: unknown): string | null {
  let v = String(raw ?? '').trim();
  if (!v) return '';
  if (v.length > 300 || /\s/.test(v)) return null;
  v = v.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!u.hostname) return null;
  return v;
}

export function maskKeyLast4(last4: string | null | undefined): string {
  const l = String(last4 ?? '').trim();
  return l ? '••••' + l.slice(-4) : '';
}

export function keyLast4(key: string): string {
  const k = String(key ?? '').trim();
  return k.length >= 4 ? k.slice(-4) : k;
}
