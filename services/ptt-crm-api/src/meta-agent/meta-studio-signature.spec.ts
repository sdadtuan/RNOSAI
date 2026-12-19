import { signStudioRequest } from './meta-studio-signature';
import { metaStudioEnabled } from './meta-studio.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const testServer = require('../studio-signature.js') as { signStudioRequest: typeof signStudioRequest };

/** Pinned in tests/test_meta_studio_signature.py as well: Nest, the test server and Flask agree. */
const VECTOR = {
  key: 'test-only-signing-key',
  method: 'POST',
  path: '/api/v1/meta-studio/sac/11111111-1111-4111-8111-111111111111',
  body: '{"decision":"approve"}',
  who: {
    tenant: 'aaaaaaaa-0000-4000-8000-00000000000a',
    client: '',
    actor: 'bbbbbbbb-0000-4000-8000-00000000000b',
    caps: ['meta_agent:approve', 'crm_facebook_ads:view'],
    kind: 'staff' as const,
  },
  at: new Date(1797600000 * 1000),
  nonce: '00112233445566778899aabbccddeeff',
  signature: 'de35f5a08e19409889d599e14df2079378bb30d5f534d59e32b44b1eb3842a91',
};

describe('studio signature', () => {
  it('Nest and the test server produce the pinned vector (same as Python)', () => {
    for (const impl of [signStudioRequest, testServer.signStudioRequest]) {
      const headers = impl(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, VECTOR.who, VECTOR.at, VECTOR.nonce);
      expect(headers['x-studio-signature']).toBe(VECTOR.signature);
      expect(headers['x-studio-caps']).toBe('crm_facebook_ads:view,meta_agent:approve');
      expect(headers['x-studio-timestamp']).toBe('1797600000');
    }
  });

  it('every field is covered: changing tenant, caps, actor, kind, client, body, path or method changes the signature', () => {
    const base = signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, VECTOR.who, VECTOR.at, VECTOR.nonce)['x-studio-signature'];
    const variants = [
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, { ...VECTOR.who, tenant: 'other' }, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, { ...VECTOR.who, caps: ['crm_facebook_ads:view'] }, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, { ...VECTOR.who, actor: 'other' }, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, { ...VECTOR.who, kind: 'client' }, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, { ...VECTOR.who, client: 'c' }, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, '{"decision":"reject"}', VECTOR.who, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, '/api/v1/meta-studio/brand/x', VECTOR.body, VECTOR.who, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, 'GET', VECTOR.path, VECTOR.body, VECTOR.who, VECTOR.at, VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, VECTOR.who, new Date(1797600001 * 1000), VECTOR.nonce),
      signStudioRequest(VECTOR.key, VECTOR.method, VECTOR.path, VECTOR.body, VECTOR.who, VECTOR.at, 'ffff'),
      signStudioRequest('other-key', VECTOR.method, VECTOR.path, VECTOR.body, VECTOR.who, VECTOR.at, VECTOR.nonce),
    ].map((headers) => headers['x-studio-signature']);
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it('a fresh random nonce per request, and no line breaks in signed values', () => {
    const a = signStudioRequest(VECTOR.key, 'GET', '/p', '', VECTOR.who);
    const b = signStudioRequest(VECTOR.key, 'GET', '/p', '', VECTOR.who);
    expect(a['x-studio-nonce']).toMatch(/^[0-9a-f]{32}$/);
    expect(a['x-studio-nonce']).not.toBe(b['x-studio-nonce']);
    expect(() => signStudioRequest(VECTOR.key, 'GET', '/p', '', { ...VECTOR.who, tenant: 'a\nb' })).toThrow('studio_signature_bad_value');
  });

  it('the module flag is OFF by default', () => {
    expect(metaStudioEnabled({})).toBe(false);
    expect(metaStudioEnabled({ PTT_META_AGENT_STUDIO_ROUTES_ENABLED: '1' })).toBe(true);
  });
});
