/**
 * Graph API version readers for Nest. This module does not choose a version.
 *
 * Meta-agent code keeps using graphApiVersion (PTT_META_GRAPH_VERSION only).
 * CRM callers that can tolerate a missing version keep using crmGraphApiVersion,
 * which falls back to CRM_FACEBOOK_GRAPH_VERSION the same way as Python
 * crm_graph_api_version.
 *
 * getGraphVersion is for CRM call sites that build a Graph URL. It uses that
 * same read order, but throws when Graph is about to be called. It is not
 * invoked at process startup.
 */
const VERSION_RE = /^v\d+\.\d+$/;

export const GRAPH_VERSION_UNSET = 'graph_version_unset';
export const GRAPH_VERSION_INVALID = 'graph_version_invalid';

export class GraphVersionError extends Error {
  readonly code: typeof GRAPH_VERSION_UNSET | typeof GRAPH_VERSION_INVALID;

  constructor(code: typeof GRAPH_VERSION_UNSET | typeof GRAPH_VERSION_INVALID) {
    super(code);
    this.name = 'GraphVersionError';
    this.code = code;
  }
}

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

function failGraphVersion(code: typeof GRAPH_VERSION_UNSET | typeof GRAPH_VERSION_INVALID): never {
  console.warn(code);
  throw new GraphVersionError(code);
}

/**
 * CRM Graph URL builder. Prefer PTT_META_GRAPH_VERSION. If that variable is
 * empty, use CRM_FACEBOOK_GRAPH_VERSION. A non-empty value that is not
 * `v<digits>.<digits>` is invalid and does not fall through.
 * The thrown message and the warning are the error code only.
 */
export function getGraphVersion(env: NodeJS.ProcessEnv = process.env): string {
  const preferred = (env.PTT_META_GRAPH_VERSION ?? '').trim();
  if (preferred) {
    if (!VERSION_RE.test(preferred)) failGraphVersion(GRAPH_VERSION_INVALID);
    return preferred;
  }
  const legacy = (env.CRM_FACEBOOK_GRAPH_VERSION ?? '').trim();
  if (!legacy) failGraphVersion(GRAPH_VERSION_UNSET);
  if (!VERSION_RE.test(legacy)) failGraphVersion(GRAPH_VERSION_INVALID);
  console.warn('PTT_META_GRAPH_VERSION is unset; using CRM_FACEBOOK_GRAPH_VERSION');
  return legacy;
}
