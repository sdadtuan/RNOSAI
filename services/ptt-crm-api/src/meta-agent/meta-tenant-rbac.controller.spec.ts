import { MetaTenantRbacController } from './meta-tenant-rbac.controller';
import { MetaTenantRbacService } from './meta-tenant-rbac.service';
import { setMetaTenantSession } from '../meta-alerts/meta-tenant-scope';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';

describe('POST /api/v1/meta/tenant-roles', () => {
  const prev = process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED;

  afterEach(() => {
    setMetaTenantSession(null);
    if (prev === undefined) delete process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED;
    else process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED = prev;
  });

  function api(): { controller: MetaTenantRbacController; calls: Array<{ text: string; values?: unknown[] }> } {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return { rows: [{ caps: ['meta_campaign_write:approve'] }], rowCount: 1 };
      }),
      release: jest.fn(),
    };
    const pool = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return { rows: [{ caps: ['meta_campaign_write:approve'] }], rowCount: 1 };
      }),
      connect: jest.fn(async () => client),
    };
    const service = new MetaTenantRbacService({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
    (service as unknown as { pool: typeof pool }).pool = pool;
    return { controller: new MetaTenantRbacController(service), calls };
  }

  it('flag off does not write an assignment', async () => {
    process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED = '0';
    setMetaTenantSession(TENANT_A);
    const { controller, calls } = api();
    const result = await controller.assign({ user_ref: 'user-1', role_code: 'media_buyer' });
    expect(result).toEqual({ ok: false, error: 'tenant_rbac_disabled' });
    expect(calls).toEqual([]);
  });

  it('flag on assigns and checks only the session tenant', async () => {
    process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED = '1';
    setMetaTenantSession(TENANT_A);
    const { controller, calls } = api();
    const assigned = await controller.assign({ user_ref: 'user-1', role_code: 'media_buyer' });
    expect(assigned.ok).toBe(true);
    const insert = calls.find((call) => call.text.includes('INSERT INTO tenant_role_assignments'));
    expect(insert?.values).toContain(TENANT_A);
    expect(insert?.values).not.toContain(TENANT_B);

    const checked = await controller.check({ user_ref: 'user-1', cap: 'meta_campaign_write:approve_high' });
    expect(checked).toEqual({ ok: true, allowed: false, error: 'role_denied' });
    const select = calls.find((call) => call.text.includes('FROM tenant_role_assignments'));
    expect(select?.values).toEqual(['user-1', TENANT_A]);
  });
});
