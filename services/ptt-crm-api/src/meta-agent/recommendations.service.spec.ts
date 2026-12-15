import { RecommendationsService } from './recommendations.service';
import { setMetaTenantSession } from '../meta-alerts/meta-tenant-scope';
import { recommendationsImports } from './recommendations.module';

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
        return { rows: [], rowCount: 0 };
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
});
