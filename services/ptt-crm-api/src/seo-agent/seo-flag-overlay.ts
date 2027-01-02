/** Process overlay for SEO report flags. Without an installed overlay every read stays env-only. */

export type SeoFlagSource = 'env_locked_off' | 'db' | 'env_override' | 'default_off';
export type SeoEffectiveFlag = { enabled: boolean; source: SeoFlagSource };

const LOCKED_OFF = new Set(['0', 'false', 'no', 'off', 'locked']);
const ON = new Set(['1', 'true']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function seoEnvDecision(raw: string | undefined): 'locked_off' | 'on' | 'unset' {
  const text = (raw ?? '').trim().toLowerCase();
  if (LOCKED_OFF.has(text)) return 'locked_off';
  if (ON.has(text)) return 'on';
  return 'unset';
}

/** The tenant that holds the system-wide SEO rows. Empty when unset or malformed. */
export function seoFlagTenant(env: NodeJS.ProcessEnv = process.env): string {
  const id = (env.PTT_META_AGENT_DEFAULT_TENANT_ID ?? '').trim();
  return UUID.test(id) ? id.toLowerCase() : '';
}

/** Env lock, then the DB row, then env on, then off. A failed DB read is off. */
export function resolveSeoFlag(raw: string | undefined, stored: boolean | null | undefined, failed = false): SeoEffectiveFlag {
  const decision = seoEnvDecision(raw);
  if (decision === 'locked_off') return { enabled: false, source: 'env_locked_off' };
  if (failed) return { enabled: false, source: 'default_off' };
  if (stored != null) return { enabled: stored, source: 'db' };
  if (decision === 'on') return { enabled: true, source: 'env_override' };
  return { enabled: false, source: 'default_off' };
}

export interface SeoFlagOverlay {
  effective(name: string): SeoEffectiveFlag;
  refresh(): Promise<void>;
}

let overlay: SeoFlagOverlay | null = null;

export function installSeoFlagOverlay(next: SeoFlagOverlay | null): void {
  overlay = next;
}

export function removeSeoFlagOverlay(current: SeoFlagOverlay): void {
  if (overlay === current) overlay = null;
}

/** Custom env objects stay env-only. */
export function seoFlagOn(name: string, env: NodeJS.ProcessEnv): boolean {
  if (env === process.env && overlay) return overlay.effective(name).enabled;
  return seoEnvDecision(env[name]) === 'on';
}

/** Lets jobs outside an HTTP request wait for fresh values. */
export async function refreshSeoFlags(): Promise<void> {
  if (overlay) await overlay.refresh();
}
