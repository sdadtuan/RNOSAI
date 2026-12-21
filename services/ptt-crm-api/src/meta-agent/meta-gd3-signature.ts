import { createHash, createHmac, randomBytes } from 'crypto';
import { canonicalClientScope, studioSigningKey, TENANT_WIDE_SCOPE } from './meta-studio-signature';

/**
 * Signed identity for internal calls from Nest to the GĐ3 API (ptt_meta/cr_api.py). Same scheme as the studio
 * signature with its own version, its own key and the request id inside the signed text;
 * ptt_meta/cr_api_signature.py builds the same string and meta-gd3.http.spec.ts pins one shared vector.
 */
export const GD3_SIGNATURE_VERSION = 'ptt-meta-gd3-api-v1';
export const GD3_KEY_ENV = 'PTT_META_GD3_API_SIGNING_KEY';
export { TENANT_WIDE_SCOPE };

export const GD3_HEADERS = {
  tenant: 'x-gd3-tenant',
  client: 'x-gd3-client',
  clientScope: 'x-gd3-client-scope',
  actor: 'x-gd3-actor',
  kind: 'x-gd3-kind',
  requestId: 'x-gd3-request-id',
  timestamp: 'x-gd3-timestamp',
  nonce: 'x-gd3-nonce',
  signature: 'x-gd3-signature',
} as const;

export interface Gd3Identity {
  tenant: string;
  client: string;
  clientScope: typeof TENANT_WIDE_SCOPE | readonly string[];
  actor: string;
  kind: 'staff' | 'client';
  requestId: string;
}

export function gd3Canonical(method: string, path: string, body: string, who: Gd3Identity, timestamp: string, nonce: string): string {
  const scope = canonicalClientScope(who.clientScope);
  const parts = [who.tenant, who.client, scope, who.actor, who.kind, who.requestId, timestamp, nonce, path];
  if (parts.some((part) => /[\r\n]/.test(part))) throw new Error('gd3_signature_bad_value');
  return [
    GD3_SIGNATURE_VERSION,
    method.toUpperCase(),
    path,
    createHash('sha256').update(body, 'utf8').digest('hex'),
    who.tenant,
    who.client,
    scope,
    who.actor,
    who.kind,
    who.requestId,
    timestamp,
    nonce,
  ].join('\n');
}

export function signGd3Request(
  key: string,
  method: string,
  path: string,
  body: string,
  who: Gd3Identity,
  now: Date = new Date(),
  nonce: string = randomBytes(16).toString('hex'),
): Record<string, string> {
  const secret = studioSigningKey(key);
  if (!secret) throw new Error('gd3_api_key_unset');
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const signature = createHmac('sha256', secret).update(gd3Canonical(method, path, body, who, timestamp, nonce), 'utf8').digest('hex');
  return {
    [GD3_HEADERS.tenant]: who.tenant,
    [GD3_HEADERS.client]: who.client,
    [GD3_HEADERS.clientScope]: canonicalClientScope(who.clientScope),
    [GD3_HEADERS.actor]: who.actor,
    [GD3_HEADERS.kind]: who.kind,
    [GD3_HEADERS.requestId]: who.requestId,
    [GD3_HEADERS.timestamp]: timestamp,
    [GD3_HEADERS.nonce]: nonce,
    [GD3_HEADERS.signature]: signature,
  };
}
