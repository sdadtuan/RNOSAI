import {
  appendAuditEvent,
  auditLogEnabled,
  auditTimestamp,
  canonicalRecord,
  chainHash,
  GENESIS_HASH,
} from './meta-agent-audit-chain';
import { TENANT_A, USER_A, fakePool } from './meta-agent-testkit-spec';

describe('audit chain (same record and hash as ptt_meta/audit_log.py)', () => {
  const row = {
    seq: 1,
    tenant_id: TENANT_A,
    actor: USER_A,
    action: 'meta_agent.autonomy.set',
    object_ref: 'autonomy:a1:act_000001',
    before: { level: 'L0' },
    after: { level: 'L1' },
    request_id: null,
    created_at: '2026-12-16T08:00:00.123456Z',
    prev_hash: GENESIS_HASH,
  };

  it('gives the hash Python gives for the same row (vector from tests/test_meta_agent_gd2_c20.py)', () => {
    expect(canonicalRecord(row)).toBe(
      '{"action":"meta_agent.autonomy.set","actor":"11111111-0000-4000-8000-00000000000a","after":{"level":"L1"},"before":{"level":"L0"},"created_at":"2026-12-16T08:00:00.123456Z","object_ref":"autonomy:a1:act_000001","prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","request_id":null,"seq":1,"tenant_id":"00000000-0000-4000-8000-00000000000a"}',
    );
    expect(chainHash(GENESIS_HASH, canonicalRecord(row))).toBe(
      '604854b30d318049b61c5e512104bc4c9f461a43065f22dd1491721c92ad3689',
    );
  });

  it('keeps Vietnamese text as written, like ensure_ascii=False', () => {
    expect(canonicalRecord({ ...row, action: 'đổi mức tự chủ' })).toContain('"action":"đổi mức tự chủ"');
  });

  it('writes microseconds like Python', () => {
    expect(auditTimestamp(new Date('2026-12-16T08:00:00.123Z'))).toBe('2026-12-16T08:00:00.123000Z');
  });

  it('the flag is off unless it says 1/true/yes/on', () => {
    expect(auditLogEnabled({})).toBe(false);
    expect(auditLogEnabled({ PTT_META_AGENT_AUDIT_LOG_ENABLED: '0' })).toBe(false);
    expect(auditLogEnabled({ PTT_META_AGENT_AUDIT_LOG_ENABLED: 'on' })).toBe(true);
  });

  it('chains onto the last row of THIS tenant under a tenant advisory lock, and masks PII', async () => {
    const { pool, calls } = fakePool((text) => {
      if (text.includes('FROM meta_agent_audit_log')) return { rows: [{ seq: '7', hash: 'f'.repeat(64) }] };
      return undefined;
    });
    const client = await pool.connect();
    await appendAuditEvent(client as never, TENANT_A, {
      actor: USER_A,
      action: 'meta_agent.pin.add',
      objectRef: 'pin:x',
      before: null,
      after: { note: 'lead@example.invalid' },
    });
    const sql = calls.map((c) => c.text);
    expect(sql[0]).toContain('pg_advisory_xact_lock');
    expect(sql[1]).toContain('WHERE tenant_id = $1::uuid');
    const insert = calls.find((c) => c.text.includes('INSERT INTO meta_agent_audit_log'))!;
    const values = insert.values as unknown[];
    expect(values[1]).toBe(TENANT_A);
    expect(values[2]).toBe(8);
    expect(values[9]).toBe('f'.repeat(64));
    expect(String(values[7])).not.toContain('example.invalid');
    expect(String(values[7])).toContain('[email]');
  });
});
