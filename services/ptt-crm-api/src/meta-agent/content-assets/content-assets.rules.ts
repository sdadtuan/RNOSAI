import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/** Content Agent E5 flag. Default off. Asset routes do not need the LLM flag. */

export const ASSET_GENERATION_FLAG = 'PTT_META_AGENT_ASSET_GENERATION_ENABLED';
export const ASSET_GENERATION_DISABLED = 'asset_generation_disabled';
export const CALENDAR_MANAGE_CAP = 'content_calendar:manage';
export const CALENDAR_VIEW_CAP = 'meta_intelligence:view';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function assetGenerationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(ASSET_GENERATION_FLAG, env, TRUTHY.has((env[ASSET_GENERATION_FLAG] ?? '').trim().toLowerCase()));
}
