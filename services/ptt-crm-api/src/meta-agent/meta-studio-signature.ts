import { createHash, createHmac, randomBytes } from 'crypto';

/**
 * Signed identity for internal calls from Nest to the studio Flask (ptt_meta/studio_api.py).
 * The same canonical string is built by src/studio-signature.js (test server) and by
 * ptt_meta/studio_signature.py; meta-studio-signature.spec.ts pins one shared vector.
 */
export const STUDIO_SIGNATURE_VERSION = 'ptt-meta-studio-v2';

/** Client scope meaning "every client of the tenant". */
export const TENANT_WIDE_SCOPE = '*';

export const STUDIO_HEADERS = {
  tenant: 'x-studio-tenant',
  client: 'x-studio-client',
  clientScope: 'x-studio-client-scope',
  actor: 'x-studio-actor',
  caps: 'x-studio-caps',
  kind: 'x-studio-kind',
  timestamp: 'x-studio-timestamp',
  nonce: 'x-studio-nonce',
  signature: 'x-studio-signature',
} as const;

export interface StudioIdentity {
  tenant: string;
  /** The portal client for kind 'client'; empty for staff. */
  client: string;
  /** '*' for tenant-wide staff, otherwise the clients this session may see (possibly none). */
  clientScope: typeof TENANT_WIDE_SCOPE | readonly string[];
  actor: string;
  caps: readonly string[];
  kind: 'staff' | 'client';
}

function canonicalList(values: readonly string[]): string {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort().join(',');
}

export function canonicalCaps(caps: readonly string[]): string {
  return canonicalList(caps);
}

export function canonicalClientScope(scope: StudioIdentity['clientScope']): string {
  if (scope === TENANT_WIDE_SCOPE) return TENANT_WIDE_SCOPE;
  if (scope.some((id) => id.trim() === TENANT_WIDE_SCOPE || id.includes(','))) throw new Error('studio_signature_bad_value');
  return canonicalList(scope);
}

/** The signing key as both sides read it: trimmed; empty means unset. */
export function studioSigningKey(raw: string | undefined): string {
  return (raw ?? '').trim();
}

export function studioCanonical(
  method: string,
  path: string,
  body: string,
  who: StudioIdentity,
  timestamp: string,
  nonce: string,
): string {
  const caps = canonicalCaps(who.caps);
  const scope = canonicalClientScope(who.clientScope);
  const parts = [who.tenant, who.client, scope, who.actor, caps, who.kind, timestamp, nonce, path];
  if (parts.some((part) => /[\r\n]/.test(part))) throw new Error('studio_signature_bad_value');
  return [
    STUDIO_SIGNATURE_VERSION,
    method.toUpperCase(),
    path,
    createHash('sha256').update(body, 'utf8').digest('hex'),
    who.tenant,
    who.client,
    scope,
    who.actor,
    caps,
    who.kind,
    timestamp,
    nonce,
  ].join('\n');
}

/** Headers for one internal request. The key never leaves the server. */
export function signStudioRequest(
  key: string,
  method: string,
  path: string,
  body: string,
  who: StudioIdentity,
  now: Date = new Date(),
  nonce: string = randomBytes(16).toString('hex'),
): Record<string, string> {
  const secret = studioSigningKey(key);
  if (!secret) throw new Error('studio_key_unset');
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const signature = createHmac('sha256', secret).update(studioCanonical(method, path, body, who, timestamp, nonce), 'utf8').digest('hex');
  return {
    [STUDIO_HEADERS.tenant]: who.tenant,
    [STUDIO_HEADERS.client]: who.client,
    [STUDIO_HEADERS.clientScope]: canonicalClientScope(who.clientScope),
    [STUDIO_HEADERS.actor]: who.actor,
    [STUDIO_HEADERS.caps]: canonicalCaps(who.caps),
    [STUDIO_HEADERS.kind]: who.kind,
    [STUDIO_HEADERS.timestamp]: timestamp,
    [STUDIO_HEADERS.nonce]: nonce,
    [STUDIO_HEADERS.signature]: signature,
  };
}
