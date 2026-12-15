import { NotFoundException } from '@nestjs/common';
import { MetaAlertsController } from './meta-alerts.controller';
import { MetaAlertsRepository } from './meta-alerts.repository';
import { MetaAlertsService } from './meta-alerts.service';
import { setMetaTenantSession } from './meta-tenant-scope';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';
const ALERT_OF_B = '00000000-0000-4000-8000-0000000000b1';

describe('GET/PATCH /api/v1/meta/alerts tenant isolation', () => {
  const prevAlerts = process.env.PTT_META_ALERTS_ENABLED;
  const prevRls = process.env.PTT_META_AGENT_TENANT_RLS_ENABLED;

  afterEach(() => {
    setMetaTenantSession(null);
    if (prevAlerts === undefined) delete process.env.PTT_META_ALERTS_ENABLED;
    else process.env.PTT_META_ALERTS_ENABLED = prevAlerts;
    if (prevRls === undefined) delete process.env.PTT_META_AGENT_TENANT_RLS_ENABLED;
    else process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = prevRls;
  });

  function controller(): {
    api: MetaAlertsController;
    calls: Array<{ text: string; values?: unknown[] }>;
  } {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
    const pool = {
      query: jest.fn(async () => ({ rows: [{ ok: 1 }], rowCount: 1 })),
      connect: jest.fn(async () => client),
    };
    const repo = new MetaAlertsRepository({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
    (repo as unknown as { pool: typeof pool }).pool = pool;
    return { api: new MetaAlertsController(new MetaAlertsService(repo)), calls };
  }

  it('flag on: tenant A cannot read or acknowledge tenant B through the controller', async () => {
    process.env.PTT_META_ALERTS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '1';
    setMetaTenantSession(TENANT_A);
    const { api, calls } = controller();

    const listed = await api.list('00000000-0000-4000-8000-0000000000c1');
    expect(listed.ok).toBe(true);
    expect(listed.alerts).toEqual([]);
    const select = calls.find((call) => call.text.includes('FROM meta_alerts'));
    expect(select?.text).toContain('ma.tenant_id = $2::uuid');
    expect(select?.values).toContain(TENANT_A);
    expect(select?.values).not.toContain(TENANT_B);
    const scope = calls.find((call) => call.text.includes("set_config('app.tenant_id'"));
    expect(scope?.values).toEqual([TENANT_A]);

    await expect(api.acknowledge(ALERT_OF_B)).rejects.toBeInstanceOf(NotFoundException);
    const update = calls.find((call) => call.text.includes('UPDATE meta_alerts'));
    expect(update?.text).toContain('ma.tenant_id = $2::uuid');
    expect(update?.values).toEqual([ALERT_OF_B, TENANT_A]);
    expect(update?.values).not.toContain(TENANT_B);
  });
});
