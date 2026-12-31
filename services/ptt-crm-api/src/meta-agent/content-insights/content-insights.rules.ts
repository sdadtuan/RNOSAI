import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';

/** Content Agent E10 flags. Default off. Routes need both the insights flag and the publish flag. */

export const CONTENT_INSIGHTS_FLAG = 'PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED';
export const CONTENT_PUBLISH_FLAG = 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED';
export const CONTENT_INSIGHTS_DISABLED = 'content_insights_disabled';
export const INSIGHTS_VIEW_CAP = 'content_insights:view';
export const BOOST_PROPOSE_CAP = 'content_boost:propose';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function on(name: string, env: NodeJS.ProcessEnv): boolean {
  return runtimeFlagOn(name, env, TRUTHY.has((env[name] ?? '').trim().toLowerCase()));
}

export function contentInsightsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(CONTENT_INSIGHTS_FLAG, env) && on(CONTENT_PUBLISH_FLAG, env);
}

export function canViewInsights(caps: ReadonlySet<string>): boolean {
  return caps.has(INSIGHTS_VIEW_CAP) || caps.has(BOOST_PROPOSE_CAP);
}
