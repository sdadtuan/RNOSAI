import { AI_PROVIDERS, normalizeProvider, type AiProvider } from './ai-provider.util';

export interface FailoverEntry {
  provider: AiProvider;
  enabled: boolean;
}

export const DEFAULT_FAILOVER: FailoverEntry[] = [
  { provider: 'gemini', enabled: true },
  { provider: 'custom', enabled: true },
  { provider: 'openai', enabled: true },
];

export const PROVIDER_COOLDOWN_MS = 5 * 60_000;

export interface ProviderHealth {
  cooldown_until?: string | null;
  error_kind?: 'key_or_billing' | null;
  error_at?: string | null;
  error_message?: string | null;
}
export type ProviderHealthMap = Partial<Record<AiProvider, ProviderHealth>>;

/** Normalise a stored/posted failover list: valid providers once each, missing providers appended disabled-order default. */
export function normalizeFailover(raw: unknown): FailoverEntry[] {
  const out: FailoverEntry[] = [];
  const seen = new Set<AiProvider>();
  let arr: unknown = raw;
  if (typeof arr === 'string') {
    try {
      arr = JSON.parse(arr);
    } catch {
      arr = null;
    }
  }
  if (Array.isArray(arr)) {
    for (const item of arr) {
      const p = normalizeProvider(item && typeof item === 'object' ? (item as Record<string, unknown>).provider : item);
      if (!p || seen.has(p)) continue;
      const en = item && typeof item === 'object' ? (item as Record<string, unknown>).enabled : true;
      seen.add(p);
      out.push({ provider: p, enabled: !(en === false || en === 'false' || en === 0) });
    }
  }
  for (const d of DEFAULT_FAILOVER) {
    if (!seen.has(d.provider)) {
      seen.add(d.provider);
      out.push({ ...d });
    }
  }
  return out;
}

export function normalizeHealth(raw: unknown): ProviderHealthMap {
  let v: unknown = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      v = null;
    }
  }
  const out: ProviderHealthMap = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const p of AI_PROVIDERS) {
    const h = (v as Record<string, unknown>)[p];
    if (h && typeof h === 'object') out[p] = { ...(h as ProviderHealth) };
  }
  return out;
}

export function inCooldown(h: ProviderHealth | undefined, now: number): boolean {
  if (!h?.cooldown_until) return false;
  const t = new Date(h.cooldown_until).getTime();
  return Number.isFinite(t) && t > now;
}

/**
 * Attempt order: primary first (the stage/global "AI dùng"), then the enabled providers of the
 * failover list in order. Providers in cooldown are moved to the end as a last resort
 * (they are only tried if every other candidate failed).
 */
export function planProviderOrder(
  primary: AiProvider,
  failover: FailoverEntry[],
  health: ProviderHealthMap,
  now: number,
): { order: AiProvider[]; cooling: AiProvider[] } {
  const seq: AiProvider[] = [primary];
  for (const f of failover) {
    if (f.enabled && !seq.includes(f.provider)) seq.push(f.provider);
  }
  const ready = seq.filter((p) => !inCooldown(health[p], now));
  const cooling = seq.filter((p) => inCooldown(health[p], now));
  return { order: [...ready, ...cooling], cooling };
}

export type LlmErrorClass = 'transient' | 'billing_auth' | 'other';

export function classifyLlmError(message: string): LlmErrorClass {
  const m = String(message ?? '');
  if (/LLM HTTP 40[123]\b/.test(m)) return 'billing_auth';
  if (/credit_balance_exhausted|insufficient_quota|no credits remaining|billing/i.test(m)) return 'billing_auth';
  if (/invalid[_ ]api[_ ]key|authentication|unauthenticated|permission denied/i.test(m) && /LLM HTTP 4\d\d/.test(m)) return 'billing_auth';
  // Groq JSON-mode generation failure is intermittent; retry later instead of handing off.
  if (/json_validate_failed|Failed to generate JSON/i.test(m)) return 'transient';
  if (/LLM HTTP (429|500|502|503|504)\b/.test(m)) return 'transient';
  if (/UNAVAILABLE|overloaded|high demand|rate.?limit/i.test(m)) return 'transient';
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|fetch failed|socket hang up/i.test(m)) return 'transient';
  return 'other';
}
