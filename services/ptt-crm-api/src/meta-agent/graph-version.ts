/**
 * Single Graph API version reader for Nest.
 * Default stays v19.0. PTT_META_GRAPH_VERSION wins; CRM_FACEBOOK_GRAPH_VERSION
 * still works when the new variable is unset. Invalid values fall back to v19.0.
 * Spec 3.4: do not raise the default until the sunset schedule is checked.
 */
export const DEFAULT_GRAPH_API_VERSION = 'v19.0';

const VERSION_RE = /^v\d+\.\d+$/;

export function graphApiVersion(env: NodeJS.ProcessEnv = process.env): string {
  const preferred = (env.PTT_META_GRAPH_VERSION ?? '').trim();
  if (VERSION_RE.test(preferred)) {
    return preferred;
  }
  const legacy = (env.CRM_FACEBOOK_GRAPH_VERSION ?? '').trim();
  if (VERSION_RE.test(legacy)) {
    return legacy;
  }
  return DEFAULT_GRAPH_API_VERSION;
}
