import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/** Content Agent E8 flag. Default off. Publish routes do not open Graph. */

export const CONTENT_PUBLISH_FLAG = 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED';
export const CONTENT_PUBLISH_DISABLED = 'content_publish_disabled';
export const PUBLISH_VIEW_CAP = 'content_publish:view';
export const PUBLISH_MANAGE_CAP = 'content_publish:manage';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function contentPublishEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_PUBLISH_FLAG, env, TRUTHY.has((env[CONTENT_PUBLISH_FLAG] ?? '').trim().toLowerCase()));
}

export function canViewPublish(caps: ReadonlySet<string>): boolean {
  return caps.has(PUBLISH_VIEW_CAP) || caps.has(PUBLISH_MANAGE_CAP);
}

export function canManagePublish(caps: ReadonlySet<string>): boolean {
  return caps.has(PUBLISH_MANAGE_CAP);
}
