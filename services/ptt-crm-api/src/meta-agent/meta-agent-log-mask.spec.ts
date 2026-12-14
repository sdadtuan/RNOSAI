import { maskText, maskValue } from './meta-agent-log-mask';

const FAKE_EMAIL = 'khach.test.a' + '@example.com';
const FAKE_PHONE = '090' + '0000001';
const FAKE_PHONE_INTL = '+84' + '900000001';
const FAKE_TOKEN = 'EAA' + 'fakeTokenForTestOnly';
const FAKE_SK = 'sk' + '-fakeTestKeyOnly';
const FAKE_BEARER = 'Bearer ' + 'fake.jwt-test';
const FAKE_SECRET = 'not-a-real-secret';
const FAKE_KEY =
  '-----BEGIN ' + 'PRIVATE KEY-----\nFAKE-NOT-A-KEY\n-----END ' + 'PRIVATE KEY-----';

describe('meta-agent-log-mask', () => {
  it('leaves fixture ids alone', () => {
    expect(maskText('Khach Test A act_000001')).toBe('Khach Test A act_000001');
  });

  it('masks email, phone and tokens', () => {
    const masked = maskText(
      `${FAKE_EMAIL} ${FAKE_PHONE} ${FAKE_PHONE_INTL} ${FAKE_TOKEN} ${FAKE_SK} ${FAKE_BEARER}`,
    );
    for (const secret of [FAKE_EMAIL, FAKE_PHONE, FAKE_PHONE_INTL, FAKE_TOKEN, FAKE_SK, 'fake.jwt-test']) {
      expect(masked).not.toContain(secret);
    }
    expect(masked).toContain('[email]');
    expect(masked).toContain('[phone]');
    expect(masked).toContain('[token]');
  });

  it('masks assignments and private keys without dropping neighbouring fields', () => {
    const masked = maskText(`access_token=${FAKE_TOKEN}&fields=id password=${FAKE_SECRET} ${FAKE_KEY}`);
    expect(masked).not.toContain(FAKE_TOKEN);
    expect(masked).not.toContain(FAKE_SECRET);
    expect(masked).not.toContain('FAKE-NOT-A-KEY');
    expect(masked).toContain('access_token=[redacted]');
    expect(masked).toContain('password=[redacted]');
    expect(masked).toContain('[private-key]');
    expect(masked).toContain('fields=id');
  });

  it('masks nested notification payloads', () => {
    const masked = maskValue({
      actor: 'Khach Test A',
      note: FAKE_EMAIL,
      nested: [{ phone: FAKE_PHONE, n: 1, ok: true }],
    }) as {
      actor: string;
      note: string;
      nested: Array<{ phone: string; n: number; ok: boolean }>;
    };
    expect(masked.actor).toBe('Khach Test A');
    expect(masked.note).toBe('[email]');
    expect(masked.nested[0]?.phone).toBe('[phone]');
    expect(masked.nested[0]?.n).toBe(1);
    expect(masked.nested[0]?.ok).toBe(true);
    expect(maskValue(null)).toBeNull();
  });
});
