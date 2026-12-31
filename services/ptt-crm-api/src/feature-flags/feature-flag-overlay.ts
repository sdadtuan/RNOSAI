/** Process overlay for request-time flag reads. Isolated HTTP specs never install it. */

export type FlagSource = 'env_locked_off' | 'env_override' | 'db' | 'default_off';

export interface FlagOverlay {
  enabled(name: string): boolean;
}

const LOCKED_OFF = new Set(['0', 'false', 'no', 'off', 'locked']);
const ON = new Set(['1', 'true', 'yes', 'on']);

let overlay: FlagOverlay | null = null;

export function installFlagOverlay(next: FlagOverlay | null): void {
  overlay = next;
}

export function flagOverlayActive(): boolean {
  return overlay !== null;
}

export function envFlagDecision(raw: string | undefined): 'locked_off' | 'on' | 'unset' {
  const text = (raw ?? '').trim().toLowerCase();
  if (!text) return 'unset';
  if (LOCKED_OFF.has(text)) return 'locked_off';
  if (ON.has(text)) return 'on';
  return 'locked_off';
}

/** Env lock/override, then overlay when the caller is reading process.env. Custom env objects stay env-only. */
export function runtimeFlagOn(name: string, env: NodeJS.ProcessEnv, envOn: boolean): boolean {
  const decision = envFlagDecision(env[name]);
  if (decision === 'locked_off') return false;
  if (decision === 'on') return true;
  if (env === process.env && overlay) return overlay.enabled(name);
  return envOn;
}
