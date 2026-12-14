import {
  ListAuditSink,
  NullAuditSink,
  auditEventForLog,
  getAuditSink,
  recordAudit,
} from './meta-agent-audit.stub';

const FAKE_EMAIL = 'khach.test.a' + '@example.com';
const FAKE_TOKEN = 'EAA' + 'fakeTokenForTestOnly';
const FAKE_PHONE = '090' + '0000001';

describe('meta-agent-audit stub', () => {
  it('discards by default and returns a masked event', () => {
    expect(getAuditSink()).toBeInstanceOf(NullAuditSink);
    const masked = recordAudit({
      action: 'config.touch',
      actor: 'tester',
      objectRef: 'act_000001',
      before: { note: FAKE_EMAIL, token: FAKE_TOKEN },
      after: { phone: FAKE_PHONE },
    });
    expect(masked.before).toEqual({ note: '[email]', token: '[token]' });
    expect(masked.after).toEqual({ phone: '[phone]' });
    const rendered = auditEventForLog(masked);
    expect(rendered).not.toContain(FAKE_EMAIL);
    expect(rendered).not.toContain(FAKE_TOKEN);
    expect(rendered).not.toContain(FAKE_PHONE);
  });

  it('stores only the masked copy in an explicit sink', () => {
    const sink = new ListAuditSink();
    const original = {
      action: 'notify',
      actor: FAKE_EMAIL,
      objectRef: 'Khach Test A',
      tenantId: 'tenant-test',
      before: { access_token: FAKE_TOKEN },
      requestId: 'req-1',
    };
    const masked = recordAudit(original, sink);
    expect(sink.events).toEqual([masked]);
    expect(masked.actor).toBe('[email]');
    expect(masked.objectRef).toBe('Khach Test A');
    expect(masked.before).toEqual({ access_token: '[token]' });
    expect(original.actor).toBe(FAKE_EMAIL);
    expect(JSON.stringify(masked)).not.toContain(FAKE_TOKEN);
  });
});
