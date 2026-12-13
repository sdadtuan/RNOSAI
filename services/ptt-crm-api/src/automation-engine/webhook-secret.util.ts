import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

export const WEBHOOK_ENC_KEY_ENV = 'AUTOMATION_WEBHOOK_ENC_KEY';

const MISSING_KEY = 'AUTOMATION_WEBHOOK_ENC_KEY is missing; webhook triggers are disabled';

/** No default key. A blank env value disables webhook triggers. */
export function resolveWebhookEncKey(
  env: Record<string, string | undefined>,
): { ok: true; key: string } | { ok: false; error: string } {
  const key = String(env[WEBHOOK_ENC_KEY_ENV] ?? '').trim();
  if (!key) return { ok: false, error: MISSING_KEY };
  return { ok: true, key };
}

function keyBytes(keyMaterial: string): Buffer {
  const key = keyMaterial.trim();
  if (!key) throw new Error(MISSING_KEY);
  return createHash('sha256').update(key, 'utf8').digest();
}

export function hashWebhookSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** AES-256-GCM. The raw secret is never stored in plaintext. */
export function encryptWebhookSecret(secret: string, keyMaterial: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBytes(keyMaterial), iv);
  const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decryptWebhookSecret(payload: string, keyMaterial: string): string {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(keyMaterial), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
