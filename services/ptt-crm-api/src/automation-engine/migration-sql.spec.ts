import { readFileSync } from 'fs';
import { join } from 'path';

const LIVE_STATUS_CHECK =
  "CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'running'::character varying, 'waiting'::character varying, 'succeeded'::character varying, 'failed'::character varying, 'cancelled'::character varying])::text[])))";

describe('automation engine migration', () => {
  const sql = readFileSync(join(__dirname, '../../../../deploy/sql/automation-engine-w1.sql'), 'utf8');
  const lower = sql.toLowerCase();
  const rollback = readFileSync(join(__dirname, '../../../../deploy/sql/automation-engine-w1-rollback.sql'), 'utf8');

  it('does not change existing workflow rows', () => {
    expect(lower).not.toContain('update automation_workflows');
    expect(lower).not.toContain('delete from automation_workflows');
    expect(lower).not.toContain("status = 'active'");
  });

  it('leaves project_id without a foreign key and documents the pgboss schema', () => {
    expect(lower).toContain('project_id uuid');
    expect(lower).not.toMatch(/references\s+seo_/);
    expect(lower).toContain('schema `pgboss`');
  });

  it('wraps both scripts in a transaction and keeps every live status plus waiting_budget', () => {
    expect(sql.trimStart().includes('BEGIN;') || sql.includes('\nBEGIN;')).toBe(true);
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(rollback.includes('BEGIN;')).toBe(true);
    expect(rollback.trimEnd().endsWith('COMMIT;')).toBe(true);
    for (const value of ['pending', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'waiting_budget']) {
      expect(sql).toContain(`'${value}'::character varying`);
    }
    expect(rollback).toContain(LIVE_STATUS_CHECK);
    const restored = rollback.slice(rollback.indexOf('ADD CONSTRAINT'));
    expect(restored).not.toContain('waiting_budget');
    expect(sql).toContain('idx_automation_cost_ledger_customer_created');
    expect(sql).toContain('idx_automation_cost_ledger_provider_created');
    expect(sql).toContain('idx_automation_approvals_status_expires');
  });
});
