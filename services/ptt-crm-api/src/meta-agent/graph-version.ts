/**
 * Single Graph API version reader for Nest.
 * PTT_META_GRAPH_VERSION is required. Missing or invalid values return null.
 * This module does not choose a version.
 */
const VERSION_RE = /^v\d+\.\d+$/;

export const GRAPH_VERSION_UNSET = 'graph_version_unset';

export function graphApiVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const preferred = (env.PTT_META_GRAPH_VERSION ?? '').trim();
  if (VERSION_RE.test(preferred)) {
    return preferred;
  }
  return null;
}

/** Existing CRM callers. Meta-agent code must keep using graphApiVersion. */
export function crmGraphApiVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const primary = graphApiVersion(env);
  if (primary) return primary;
  const legacy = (env.CRM_FACEBOOK_GRAPH_VERSION ?? '').trim();
  if (VERSION_RE.test(legacy)) {
    console.warn('PTT_META_GRAPH_VERSION is unset; using CRM_FACEBOOK_GRAPH_VERSION');
    return legacy;
  }
  console.warn('graph_version_unset: set PTT_META_GRAPH_VERSION or CRM_FACEBOOK_GRAPH_VERSION');
  return null;
}
