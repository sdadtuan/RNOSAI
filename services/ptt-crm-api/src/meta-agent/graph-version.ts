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
