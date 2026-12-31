import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';

/** Content Agent E9 flags. Default off. Routes need both the K6 flag and the publish flag. */

export const CONTENT_SAFETY_FLAG = 'PTT_META_AGENT_CONTENT_KILL_K6_ENABLED';
export const CONTENT_PUBLISH_FLAG = 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED';
export const CONTENT_SAFETY_DISABLED = 'content_safety_disabled';
export const KILL_VIEW_CAP = 'content_kill:view';
export const KILL_ACTIVATE_CAP = 'content_kill:activate';
export const KILL_DEACTIVATE_CAP = 'content_kill:deactivate';
export const BREAKER_RESET_CAP = 'content_breaker:reset';
export const POST_REQUEST_CAP = 'content_post:request';
export const POST_EXECUTE_CAP = 'content_post:execute';
export const TAKEDOWN_CAP = 'content:takedown';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function on(name: string, env: NodeJS.ProcessEnv): boolean {
  return runtimeFlagOn(name, env, TRUTHY.has((env[name] ?? '').trim().toLowerCase()));
}

export function contentSafetyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(CONTENT_SAFETY_FLAG, env) && on(CONTENT_PUBLISH_FLAG, env);
}

export function canViewSafety(caps: ReadonlySet<string>): boolean {
  return (
    caps.has(KILL_VIEW_CAP) ||
    caps.has(KILL_ACTIVATE_CAP) ||
    caps.has(KILL_DEACTIVATE_CAP) ||
    caps.has(BREAKER_RESET_CAP) ||
    caps.has(POST_REQUEST_CAP) ||
    caps.has(POST_EXECUTE_CAP) ||
    caps.has(TAKEDOWN_CAP) ||
    caps.has('content_publish:view')
  );
}
