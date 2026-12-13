import { createHmac, timingSafeEqual } from 'crypto';

export const WEBHOOK_REPLAY_WINDOW_SEC = 5 * 60;

export type WebhookVerifyResult =
  | { ok: true }
  | { ok: false; reason: 'timestamp' | 'replay' | 'signature' };

/** HMAC-SHA256 of `${timestamp}.${rawBody}`. Timestamp must be within ±5 minutes. */
export function verifyWebhookSignature(input: {
  secret: string;
  timestamp: string;
  rawBody: Buffer | string;
  signatureHex: string;
  nowSec?: number;
}): WebhookVerifyResult {
  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'timestamp' };
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > WEBHOOK_REPLAY_WINDOW_SEC) return { ok: false, reason: 'replay' };
  const body = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody);
  const mac = createHmac('sha256', input.secret).update(`${input.timestamp}.`).update(body).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(input.signatureHex.trim(), 'hex');
  } catch {
    return { ok: false, reason: 'signature' };
  }
  if (provided.length !== mac.length || !timingSafeEqual(provided, mac)) {
    return { ok: false, reason: 'signature' };
  }
  return { ok: true };
}

export function signWebhookBody(secret: string, timestamp: string, rawBody: Buffer | string): string {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}
