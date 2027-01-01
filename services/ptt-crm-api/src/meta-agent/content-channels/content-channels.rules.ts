import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/** Content Agent E7 flag. Default off. Channel routes do not read publish flags. */

export const CONTENT_CHANNEL_FLAG = 'PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED';
export const CONTENT_CHANNEL_DISABLED = 'content_channel_connect_disabled';
export const CHANNEL_VIEW_CAP = 'content_channel:view';
export const CHANNEL_MANAGE_CAP = 'content_channel:manage';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function contentChannelConnectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_CHANNEL_FLAG, env, TRUTHY.has((env[CONTENT_CHANNEL_FLAG] ?? '').trim().toLowerCase()));
}

export function canViewChannels(caps: ReadonlySet<string>): boolean {
  return caps.has(CHANNEL_VIEW_CAP) || caps.has(CHANNEL_MANAGE_CAP);
}

export function canManageChannels(caps: ReadonlySet<string>): boolean {
  return caps.has(CHANNEL_MANAGE_CAP);
}
