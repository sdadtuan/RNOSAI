// Plain JS twin of src/meta-agent/meta-studio-signature.ts for the test server (studio-main.js).
// meta-studio-signature.spec.ts checks both against the same vector.
const { createHash, createHmac, randomBytes } = require('crypto');

const VERSION = 'ptt-meta-studio-v2';
const TENANT_WIDE_SCOPE = '*';

function canonicalList(values) {
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))].sort().join(',');
}

function canonicalCaps(caps) {
  return canonicalList(caps);
}

function canonicalClientScope(scope) {
  if (scope === TENANT_WIDE_SCOPE) return TENANT_WIDE_SCOPE;
  if (scope.some((id) => String(id).trim() === TENANT_WIDE_SCOPE || String(id).includes(','))) throw new Error('studio_signature_bad_value');
  return canonicalList(scope);
}

function studioSigningKey(raw) {
  return String(raw || '').trim();
}

function signStudioRequest(key, method, path, body, who, now = new Date(), nonce = randomBytes(16).toString('hex')) {
  const secret = studioSigningKey(key);
  if (!secret) throw new Error('studio_key_unset');
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const caps = canonicalCaps(who.caps);
  const scope = canonicalClientScope(who.clientScope);
  const parts = [who.tenant, who.client, scope, who.actor, caps, who.kind, timestamp, nonce, path];
  if (parts.some((part) => /[\r\n]/.test(part))) throw new Error('studio_signature_bad_value');
  const canonical = [
    VERSION,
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
  return {
    'x-studio-tenant': who.tenant,
    'x-studio-client': who.client,
    'x-studio-client-scope': scope,
    'x-studio-actor': who.actor,
    'x-studio-caps': caps,
    'x-studio-kind': who.kind,
    'x-studio-timestamp': timestamp,
    'x-studio-nonce': nonce,
    'x-studio-signature': createHmac('sha256', secret).update(canonical, 'utf8').digest('hex'),
  };
}

module.exports = { signStudioRequest, canonicalCaps, canonicalClientScope, studioSigningKey, TENANT_WIDE_SCOPE };
