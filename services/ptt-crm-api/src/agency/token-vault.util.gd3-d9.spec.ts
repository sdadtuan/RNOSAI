import { readFileSync } from 'fs';
import { join } from 'path';

import { blobKeyId, decryptAccessToken, encryptAccessToken, vaultKeyRing } from './token-vault.util';

type Vector = { name: string; key_id: string; token: string | null; blob: string };
type Fixture = { env: Record<string, string>; vectors: Vector[] };

// Same FAKE vectors as tests/test_meta_agent_gd3_d9_tokens.py (written by ptt_meta/token_crypto.py).
const fixture: Fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../../tests/fixtures/gd3_d9_token_vectors.json'), 'utf8'),
);
const NAMES = [
  'PTT_META_AGENT_TOKEN_ROTATION_ENABLED',
  'PTT_TOKEN_VAULT_KEY',
  'PTT_TOKEN_VAULT_KEYS',
  'PTT_TOKEN_VAULT_ACTIVE_KEY_ID',
];

describe('token-vault.util GĐ3 D9 key ring', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const blob = (name: string): Buffer =>
    Buffer.from(fixture.vectors.find((v) => v.name === name)!.blob, 'base64');

  it('decrypts every Python vector by its key_id with the flag on', () => {
    Object.assign(process.env, fixture.env);
    for (const v of fixture.vectors) {
      expect(blobKeyId(Buffer.from(v.blob, 'base64'))).toBe(v.key_id);
      expect(decryptAccessToken(Buffer.from(v.blob, 'base64'))).toBe(v.token);
    }
  });

  it('flag off: only the legacy blob decrypts, as before D9', () => {
    Object.assign(process.env, fixture.env);
    delete process.env.PTT_META_AGENT_TOKEN_ROTATION_ENABLED;
    expect(vaultKeyRing()).toBeNull();
    expect(decryptAccessToken(blob('legacy'))).toBe('FAKE-legacy-token-0001');
    expect(decryptAccessToken(blob('k1'))).toBeNull();
    expect(decryptAccessToken(blob('k2'))).toBeNull();
  });

  it('flag on without PTT_TOKEN_VAULT_KEYS keeps the legacy path', () => {
    process.env.PTT_META_AGENT_TOKEN_ROTATION_ENABLED = '1';
    process.env.PTT_TOKEN_VAULT_KEY = fixture.env.PTT_TOKEN_VAULT_KEY;
    expect(vaultKeyRing()).toBeNull();
    expect(decryptAccessToken(blob('legacy'))).toBe('FAKE-legacy-token-0001');
  });

  it('a malformed ring decrypts nothing (fail closed)', () => {
    Object.assign(process.env, fixture.env, { PTT_TOKEN_VAULT_ACTIVE_KEY_ID: 'k7' });
    expect(vaultKeyRing()?.keys.size).toBe(0);
    for (const v of fixture.vectors) expect(decryptAccessToken(Buffer.from(v.blob, 'base64'))).toBeNull();
  });

  it('encryptAccessToken still writes the legacy format with the flag on', () => {
    Object.assign(process.env, fixture.env);
    const written = encryptAccessToken('FAKE-written-token');
    expect(blobKeyId(written)).toBe('legacy');
    expect(decryptAccessToken(written)).toBe('FAKE-written-token');
  });

  it('the ring lists key ids and the active one', () => {
    Object.assign(process.env, fixture.env);
    const ring = vaultKeyRing()!;
    expect(ring.active).toBe('k2');
    expect([...ring.keys.keys()].sort()).toEqual(['k1', 'k2', 'legacy']);
  });
});
