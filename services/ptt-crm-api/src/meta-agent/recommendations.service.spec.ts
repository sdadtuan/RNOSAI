import { ForbiddenException } from '@nestjs/common';
import { RecommendationsService } from './recommendations.service';
import { setMetaTenantSession } from '../meta-alerts/meta-tenant-scope';
import { recommendationsImports } from './recommendations.module';
import { TENANT_ROLE_TEMPLATES } from '../meta-intelligence/meta-rbac.util';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';

describe('meta recommendations API', () => {
  const prev = process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED;

  afterEach(() => {
    setMetaTenantSession(null);
    if (prev === undefined) delete process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED;
    else process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = prev;
  });

  function service(): { api: RecommendationsService; calls: Array<{ text: string; values?: unknown[] }> } {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const pool = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        const rowCount = text.startsWith('UPDATE') ? 1 : 0;
        return { rows: [], rowCount };
      }),
      connect: jest.fn(),
      end: jest.fn(),
    };
    const api = new RecommendationsService({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
    (api as unknown as { pool: typeof pool }).pool = pool;
    return { api, calls };
  }

  it('does not mount or query when the flag is off', async () => {
    delete process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED;
    expect(recommendationsImports()).toEqual([]);
    const { api, calls } = service();
    setMetaTenantSession(TENANT_A);
    const out = await api.feedback('00000000-0000-4000-8000-0000000000c1', { decision: 'accept' }, ['meta_agent_rec:decide']);
    expect(out).toEqual({ ok: false, error: 'recommendations_disabled' });
    expect(calls).toEqual([]);
  });

  it('lists business columns for the session tenant only, with optional status and client filters', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    setMetaTenantSession(TENANT_A);
    const { api, calls } = service();
    const client = '00000000-0000-4000-8000-0000000000c9';
    const out = await api.list(['meta_agent_rec:view'], { status: 'chờ duyệt', client_id: client });
    expect(out.ok).toBe(true);
    const first = calls[0];
    expect(first.text).toContain('tenant_id = $1::uuid');
    expect(first.text).toContain('status = $2');
    expect(first.text).toContain('client_id = $3::uuid');
    expect(first.values).toEqual([TENANT_A, 'chờ duyệt', client]);
    for (const column of ['action', 'reason', 'expected_impact', 'risk_level', 'expires_at', 'ad_account_id']) {
      expect(first.text).toContain(column);
    }
    expect(first.text).not.toContain('evidence');
    expect(calls.map((call) => call.text).join('\n')).not.toContain('campaign_write_requests');
  });

  it('rejects an unknown status or a bad client id before any query', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    setMetaTenantSession(TENANT_A);
    const { api, calls } = service();
    expect(await api.list(['meta_agent_rec:view'], { status: 'x' })).toEqual({ ok: false, error: 'status_unknown' });
    expect(await api.list(['meta_agent_rec:view'], { client_id: 'not-a-uuid' })).toEqual({
      ok: false,
      error: 'client_id_invalid',
    });
    expect(calls).toEqual([]);
  });

  it('attaches the latest policy result and shows null when that table is missing', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    setMetaTenantSession(TENANT_A);
    const id = '00000000-0000-4000-8000-0000000000c1';
    const make = (policyFails: boolean) => {
      const pool = {
        query: jest.fn(async (text: string) => {
          if (text.includes('meta_policy_evaluations')) {
            if (policyFails) throw new Error('relation does not exist');
            return { rows: [{ recommendation_id: id, decision: 'DENY', explanation: 'vượt trần' }], rowCount: 1 };
          }
          return { rows: [{ id, status: 'chờ duyệt' }], rowCount: 1 };
        }),
        connect: jest.fn(),
        end: jest.fn(),
      };
      const api = new RecommendationsService({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
      (api as unknown as { pool: typeof pool }).pool = pool;
      return api;
    };
    const withPolicy = await make(false).list(['meta_agent_rec:view']);
    expect(withPolicy.rows).toEqual([{ id, status: 'chờ duyệt', policy: { decision: 'DENY', explanation: 'vượt trần' } }]);
    const without = await make(true).list(['meta_agent_rec:view']);
    expect(without.rows).toEqual([{ id, status: 'chờ duyệt', policy: null }]);
  });

  it('accept writes a manual task and never a campaign write', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    setMetaTenantSession(TENANT_A);
    const { api, calls } = service();
    const out = await api.feedback(
      '00000000-0000-4000-8000-0000000000c1',
      { decision: 'accept', decided_by: 'staff-ops' },
      ['meta_agent_rec:decide'],
    );
    expect(out.status).toBe('accepted_manual');
    const joined = JSON.stringify(calls);
    expect(joined).toContain('meta_recommendation_feedback');
    expect(joined).toContain('tenant_id = $2::uuid');
    expect(joined).not.toContain('campaign_write_requests');
    expect(joined).toContain('Q-N2');
  });

  it('reject without a reason does not write', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    setMetaTenantSession(TENANT_A);
    const { api, calls } = service();
    const out = await api.feedback('00000000-0000-4000-8000-0000000000c1', { decision: 'reject' }, ['meta_agent_rec:decide']);
    expect(out.error).toBe('reason_required');
    expect(calls).toEqual([]);
  });

  it('returns 403 when the role cannot decide', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    setMetaTenantSession(TENANT_A);
    const { api } = service();
    expect(TENANT_ROLE_TEMPLATES.client_viewer).toEqual(['client_portal:read']);
    expect(TENANT_ROLE_TEMPLATES.client_viewer).not.toContain('meta_agent_rec:decide');
    expect(TENANT_ROLE_TEMPLATES.approver).toContain('meta_agent_rec:decide');
    expect(TENANT_ROLE_TEMPLATES.admin_tenant).toContain('meta_agent_rec:decide');
    await expect(
      api.feedback('00000000-0000-4000-8000-0000000000c1', { decision: 'accept' }, TENANT_ROLE_TEMPLATES.client_viewer),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks feedback when the row is not in the session tenant', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    setMetaTenantSession(TENANT_A);
    const calls: Array<{ text: string }> = [];
    const pool = {
      query: jest.fn(async (text: string) => {
        calls.push({ text });
        return { rows: [], rowCount: 0 };
      }),
      connect: jest.fn(),
      end: jest.fn(),
    };
    const api = new RecommendationsService({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
    (api as unknown as { pool: typeof pool }).pool = pool;
    await expect(
      api.feedback(
        '00000000-0000-4000-8000-0000000000c1',
        { decision: 'accept', decided_by: 'staff-ops' },
        TENANT_ROLE_TEMPLATES.approver,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(calls.map((call) => call.text).join('\n')).not.toContain('INSERT INTO meta_recommendation_feedback');
  });
});
