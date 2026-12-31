import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';

/** Content Agent E11 flags. Default off. Routes need the CA1 auto flag and the approval flag. */

export const CONTENT_CA1_AUTO_FLAG = 'PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED';
export const CONTENT_APPROVAL_FLAG = 'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED';
export const CONTENT_CA1_AUTO_DISABLED = 'content_ca1_auto_disabled';
export const CA1_VIEW_CAP = 'content_ca1_auto:view';
export const CA1_MANAGE_CAP = 'content_ca1_auto:manage';
export const CA1_TAKEDOWN_CAP = 'content_ca1_auto:quick_takedown';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function on(name: string, env: NodeJS.ProcessEnv): boolean {
  return runtimeFlagOn(name, env, TRUTHY.has((env[name] ?? '').trim().toLowerCase()));
}

export function contentCa1AutoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(CONTENT_CA1_AUTO_FLAG, env) && on(CONTENT_APPROVAL_FLAG, env);
}

export function canViewCa1Auto(caps: ReadonlySet<string>): boolean {
  return caps.has(CA1_VIEW_CAP) || caps.has(CA1_MANAGE_CAP) || caps.has(CA1_TAKEDOWN_CAP);
}
