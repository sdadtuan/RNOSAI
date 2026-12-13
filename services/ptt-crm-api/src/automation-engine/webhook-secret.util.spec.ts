import { encryptWebhookSecret, resolveWebhookEncKey, decryptWebhookSecret } from './webhook-secret.util';

describe('webhook secret key', () => {
  it('disables webhook triggers when AUTOMATION_WEBHOOK_ENC_KEY is missing', () => {
    const missing = resolveWebhookEncKey({});
    const blank = resolveWebhookEncKey({ AUTOMATION_WEBHOOK_ENC_KEY: '   ' });
    expect(missing.ok).toBe(false);
    expect(blank.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toBe('AUTOMATION_WEBHOOK_ENC_KEY is missing; webhook triggers are disabled');
    }
    expect(() => encryptWebhookSecret('s3cret', '')).toThrow(/AUTOMATION_WEBHOOK_ENC_KEY is missing/);
  });

  it('encrypts with the supplied env key and does not invent a default key', () => {
    const resolved = resolveWebhookEncKey({ AUTOMATION_WEBHOOK_ENC_KEY: 'unit-test-key' });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const enc = encryptWebhookSecret('s3cret', resolved.key);
    expect(enc).not.toContain('s3cret');
    expect(decryptWebhookSecret(enc, resolved.key)).toBe('s3cret');
    expect(enc).not.toContain('unit-test-key');
  });
});
