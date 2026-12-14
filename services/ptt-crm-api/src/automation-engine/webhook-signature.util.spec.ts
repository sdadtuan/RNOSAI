import { signWebhookBody, verifyWebhookSignature } from './webhook-signature.util';

describe('webhook signature', () => {
  const secret = 'test-secret';
  const body = Buffer.from('{"lead":1}');
  const now = 1_700_000_000;

  it('accepts a fresh signature', () => {
    const timestamp = String(now);
    const signatureHex = signWebhookBody(secret, timestamp, body);
    expect(verifyWebhookSignature({ secret, timestamp, rawBody: body, signatureHex, nowSec: now }).ok).toBe(true);
  });

  it('rejects a bad HMAC signature', () => {
    const result = verifyWebhookSignature({
      secret,
      timestamp: String(now),
      rawBody: body,
      signatureHex: signWebhookBody('other', String(now), body),
      nowSec: now,
    });
    expect(result).toEqual({ ok: false, reason: 'signature' });
  });

  it('rejects a replay older than five minutes', () => {
    const timestamp = String(now - 301);
    const result = verifyWebhookSignature({
      secret,
      timestamp,
      rawBody: body,
      signatureHex: signWebhookBody(secret, timestamp, body),
      nowSec: now,
    });
    expect(result).toEqual({ ok: false, reason: 'replay' });
  });
});
