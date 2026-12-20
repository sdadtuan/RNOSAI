import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

const NONCE_LEN = 12;
const KEY_LEN = 32;

export class TokenVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenVaultError';
  }
}

export function vaultConfigured(): boolean {
  return Boolean((process.env.PTT_TOKEN_VAULT_KEY ?? '').trim());
}

export function deriveVaultKey(): Buffer {
  const raw = (process.env.PTT_TOKEN_VAULT_KEY ?? '').trim();
  if (!raw) {
    throw new TokenVaultError('PTT_TOKEN_VAULT_KEY chưa cấu hình');
  }
  return keyFromRaw(raw);
}

function keyFromRaw(raw: string): Buffer {
  try {
    const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4);
    const key = Buffer.from(padded, 'base64url');
    if (key.length === KEY_LEN) {
      return key;
    }
  } catch {
    // fall through to sha256
  }
  return createHash('sha256').update(raw, 'utf8').digest();
}

/** AES-256-GCM blob compatible with ptt_meta/token_crypto.py (nonce || ciphertext+tag). */
export function encryptAccessToken(plaintext: string): Buffer {
  const text = String(plaintext ?? '').trim();
  if (!text) {
    throw new TokenVaultError('Token rỗng');
  }
  const key = deriveVaultKey();
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, enc, tag]);
}

/** Decrypt AES-256-GCM blob from encryptAccessToken / Python token_crypto.encrypt_token. */
export function decryptAccessToken(blob: Buffer | null | undefined): string | null {
  const ring = vaultKeyRing();
  if (ring) {
    return decryptVersioned(blob, ring);
  }
  if (!blob || blob.length <= NONCE_LEN + 16) {
    return null;
  }
  try {
    const key = deriveVaultKey();
    const nonce = blob.subarray(0, NONCE_LEN);
    const encTag = blob.subarray(NONCE_LEN);
    const tag = encTag.subarray(encTag.length - 16);
    const enc = encTag.subarray(0, encTag.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/*
 * GĐ3 D9 (FR-9.13), same format as ptt_meta/token_crypto.py: with PTT_META_AGENT_TOKEN_ROTATION_ENABLED on and
 * PTT_TOKEN_VAULT_KEYS set, a blob may carry its key_id (ENVELOPE_MAGIC || len || key_id || nonce || ct+tag, the
 * header being the associated data). PTT_TOKEN_VAULT_KEY keeps key_id "legacy". This module never writes one.
 */
const ROTATION_FLAG = 'PTT_META_AGENT_TOKEN_ROTATION_ENABLED';
const LEGACY_KEY_ID = 'legacy';
const ENVELOPE_MAGIC = Buffer.from([0x50, 0x54, 0x56, 0x01]);
const KEY_ID = /^[A-Za-z0-9_.-]{1,32}$/;
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export type VaultKeyRing = { keys: Map<string, Buffer>; active: string };

/** null when the D9 flag is off or no ring is configured; a malformed ring holds no key (fail closed). */
export function vaultKeyRing(env: NodeJS.ProcessEnv = process.env): VaultKeyRing | null {
  if (!TRUTHY.has((env[ROTATION_FLAG] ?? '').trim().toLowerCase())) return null;
  const raw = (env.PTT_TOKEN_VAULT_KEYS ?? '').trim();
  if (!raw) return null;
  const keys = new Map<string, Buffer>();
  const legacy = (env.PTT_TOKEN_VAULT_KEY ?? '').trim();
  if (legacy) keys.set(LEGACY_KEY_ID, keyFromRaw(legacy));
  for (const part of raw.split(',')) {
    const at = part.indexOf(':');
    const keyId = (at < 0 ? '' : part.slice(0, at)).trim();
    const value = (at < 0 ? '' : part.slice(at + 1)).trim();
    if (!value || !KEY_ID.test(keyId) || keyId === LEGACY_KEY_ID || keys.has(keyId)) {
      return { keys: new Map(), active: '' };
    }
    keys.set(keyId, keyFromRaw(value));
  }
  const active = (env.PTT_TOKEN_VAULT_ACTIVE_KEY_ID ?? '').trim();
  return keys.has(active) ? { keys, active } : { keys: new Map(), active: '' };
}

function openGcm(key: Buffer, data: Buffer, aad: Buffer | null): string | null {
  if (data.length <= NONCE_LEN + 16) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, NONCE_LEN));
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([decipher.update(data.subarray(NONCE_LEN, data.length - 16)), decipher.final()]);
    return plain.toString('utf8') || null;
  } catch {
    return null;
  }
}

/** key_id of a versioned blob, 'legacy' for a blob without an envelope, null when empty. */
export function blobKeyId(blob: Buffer | null | undefined): string | null {
  if (!blob || blob.length === 0) return null;
  return parseEnvelope(blob)?.keyId ?? LEGACY_KEY_ID;
}

function parseEnvelope(data: Buffer): { keyId: string; header: Buffer; rest: Buffer } | null {
  if (data.length <= ENVELOPE_MAGIC.length || !data.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) {
    return null;
  }
  const size = data[ENVELOPE_MAGIC.length];
  const start = ENVELOPE_MAGIC.length + 1;
  if (size === 0 || data.length < start + size) return null;
  const keyId = data.subarray(start, start + size).toString('latin1');
  const rest = data.subarray(start + size);
  if (!KEY_ID.test(keyId) || keyId === LEGACY_KEY_ID || rest.length <= NONCE_LEN + 16) return null;
  return { keyId, header: data.subarray(0, start + size), rest };
}

/** Decrypt by key_id; a key_id the ring does not hold gives null (no other key is tried). */
export function decryptVersioned(blob: Buffer | null | undefined, ring: VaultKeyRing): string | null {
  if (!blob || blob.length === 0) return null;
  const legacy = ring.keys.get(LEGACY_KEY_ID) ?? null;
  const parsed = parseEnvelope(blob);
  if (parsed) {
    const key = ring.keys.get(parsed.keyId);
    const token = key ? openGcm(key, parsed.rest, parsed.header) : null;
    if (token) return token;
  }
  return legacy ? openGcm(legacy, blob, null) : null;
}

export type TokenStatus = 'unknown' | 'valid' | 'expiring' | 'expired' | 'revoked';

export function computeTokenStatus(input: {
  hasToken: boolean;
  tokenStatus?: string | null;
  tokenExpiresAt?: Date | null;
  revoked?: boolean;
}): TokenStatus {
  if (input.revoked || (input.tokenStatus ?? '').toLowerCase() === 'revoked') {
    return 'revoked';
  }
  if (!input.hasToken) {
    return 'unknown';
  }
  const exp = input.tokenExpiresAt;
  if (exp) {
    const now = Date.now();
    if (exp.getTime() < now) {
      return 'expired';
    }
    if (exp.getTime() < now + 7 * 24 * 60 * 60 * 1000) {
      return 'expiring';
    }
  }
  return 'valid';
}
