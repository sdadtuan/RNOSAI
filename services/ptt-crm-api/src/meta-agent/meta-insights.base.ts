import { c20FlagEnabled } from './meta-console.base';
import type { Param } from './settings.service';

/** C21 API flags, one per page or card. Default off; a disabled page never touches the database. */
export const C21_FLAGS = {
  trust: 'PTT_META_AGENT_TRUST_UI_ENABLED',
  shadow: 'PTT_META_AGENT_SHADOW_UI_ENABLED',
  backtest: 'PTT_META_AGENT_BACKTEST_UI_ENABLED',
  health: 'PTT_META_AGENT_HEALTH_UI_ENABLED',
  chat: 'PTT_META_AGENT_CHAT_UI_ENABLED',
  memory: 'PTT_META_AGENT_MEMORY_UI_ENABLED',
  report: 'PTT_META_AGENT_CLIENT_REPORT_UI_ENABLED',
  card: 'PTT_META_AGENT_DASHBOARD_CARD_ENABLED',
  portal: 'PTT_META_AGENT_PORTAL_SUMMARY_ENABLED',
} as const;

/** Tenants that turned the portal summary on (comma-separated UUIDs). Empty = no tenant has it. */
export const PORTAL_SUMMARY_TENANTS = 'PTT_META_AGENT_PORTAL_SUMMARY_TENANTS';

/**
 * Caps for the C21 routes, in ONE place. Names are PROPOSED (Q-N10). Pages that show proposals or what
 * the agent proposed (trust, shadow, backtest, client report, dashboard card) need `meta_agent_rec:view`,
 * so account_manager and media_buyer still do not see proposals.
 */
export const C21_CAPS = {
  trust: 'meta_agent_rec:view',
  shadow: 'meta_agent_rec:view',
  backtest: 'meta_agent_rec:view',
  health: 'meta_agent:configure',
  chat: 'meta_agent_chat:read',
  memory: 'meta_agent_memory:read',
  report: 'meta_agent_rec:view',
  card: 'meta_agent_rec:view',
  llmCost: 'meta_agent:configure',
} as const;

export function anyC21Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Object.values(C21_FLAGS).some((flag) => c20FlagEnabled(flag, env));
}

export function paramValue(params: readonly Param[], key: string): unknown {
  return params.find((row) => row.key === key)?.value ?? null;
}

export function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** A rate with its sample size. No sample means no rate (null, shown as "Chưa đủ dữ liệu"). */
export function rate(part: number, whole: number): { value: number | null; n: number } {
  return { value: whole > 0 ? part / whole : null, n: whole };
}

export function portalTenantEnabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const list = (env[PORTAL_SUMMARY_TENANTS] ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(tenantId.toLowerCase());
}
