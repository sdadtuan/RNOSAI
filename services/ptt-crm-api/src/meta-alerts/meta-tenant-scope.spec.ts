import { MetaAlertsRepository } from './meta-alerts.repository';
import {
  getMetaTenantSession,
  metaTenantClause,
  readMetaTenantScope,
  runWithMetaTenant,
} from './meta-tenant-scope';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';

describe('meta tenant scope', () => {
  it('flag off adds no predicate even if a session tenant is set', () => {
    const scope = runWithMetaTenant(TENANT_B, () => readMetaTenantScope({ PTT_META_AGENT_TENANT_RLS_ENABLED: '0' }));
    expect(scope.enabled).toBe(false);
    expect(metaTenantClause(scope, 'ma.tenant_id', 1)).toEqual({
      text: '',
      values: [],
      nextIndex: 1,
    });
  });

  it('flag on filters by the session tenant, not another id', () => {
    runWithMetaTenant(TENANT_A, () => {
      const scope = readMetaTenantScope({ PTT_META_AGENT_TENANT_RLS_ENABLED: '1' });
      const clause = metaTenantClause(scope, 'ma.tenant_id', 2);
      expect(clause.text).toBe('ma.tenant_id = $2::uuid');
      expect(clause.values).toEqual([TENANT_A]);
      expect(clause.values).not.toContain(TENANT_B);
      expect(getMetaTenantSession()).toBe(TENANT_A);
    });
  });

  it('flag on with no session matches nothing', () => {
    const scope = runWithMetaTenant(null, () => readMetaTenantScope({ PTT_META_AGENT_TENANT_RLS_ENABLED: 'on' }));
    expect(metaTenantClause(scope, 'ma.tenant_id', 1).text).toBe('FALSE');
  });

  it('outside runWithMetaTenant there is no tenant, and the tenant does not leak out of it', () => {
    expect(getMetaTenantSession()).toBeNull();
    runWithMetaTenant(TENANT_A, () => expect(getMetaTenantSession()).toBe(TENANT_A));
    expect(getMetaTenantSession()).toBeNull();
  });

  it('production code cannot bind a tenant to the whole async context any more', async () => {
    const scope = (await import('./meta-tenant-scope')) as Record<string, unknown>;
    expect(scope.setMetaTenantSession).toBeUndefined();
  });
});

describe('meta alerts repository tenant isolation', () => {
  const prev = process.env.PTT_META_AGENT_TENANT_RLS_ENABLED;

  afterEach(() => {
    if (prev === undefined) delete process.env.PTT_META_AGENT_TENANT_RLS_ENABLED;
    else process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = prev;
  });

  function repoWith(pool: { query: jest.Mock; connect: jest.Mock }): MetaAlertsRepository {
    const repo = new MetaAlertsRepository({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
    (repo as unknown as { pool: typeof pool }).pool = pool;
    return repo;
  }

  it('flag off keeps the old query and does not open a transaction', async () => {
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const connect = jest.fn();
    await runWithMetaTenant(TENANT_B, () => repoWith({ query, connect }).listAlerts({}));
    expect(connect).not.toHaveBeenCalled();
    expect(String(query.mock.calls[0][0])).not.toContain('tenant_id');
  });

  it('flag on reads only the session tenant and sets the RLS scope locally', async () => {
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '1';
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
    const pool = { query: jest.fn(), connect: jest.fn(async () => client) };
    await runWithMetaTenant(TENANT_A, () => repoWith(pool).listAlerts({}));
    expect(pool.query).not.toHaveBeenCalled();
    expect(calls.map((call) => call.text)).toEqual([
      'BEGIN',
      "SELECT set_config('app.meta_tenant_rls', 'on', true)",
      "SELECT set_config('app.tenant_id', $1, true)",
      expect.any(String),
      'COMMIT',
    ]);
    expect(calls[2].values).toEqual([TENANT_A]);
    expect(calls[3].text).toContain('ma.tenant_id = $1::uuid');
    expect(calls[3].values?.[0]).toBe(TENANT_A);
    expect(calls[3].values).not.toContain(TENANT_B);
  });

  it('flag on refuses a write that is not the session tenant', async () => {
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '1';
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
    const pool = { query: jest.fn(), connect: jest.fn(async () => client) };
    const alertOfB = '00000000-0000-4000-8000-0000000000b1';
    await runWithMetaTenant(TENANT_A, () => repoWith(pool).acknowledgeAlert(alertOfB));
    const update = calls.find((call) => call.text.includes('UPDATE meta_alerts'));
    expect(update?.text).toContain('ma.tenant_id = $2::uuid');
    expect(update?.values).toEqual([alertOfB, TENANT_A]);
    expect(update?.values).not.toContain(TENANT_B);
  });
});
