import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { crmCpqlEnabled, crmKpiRecommendEnabled, crmRevenueSyncEnabled, crmRuleScoreEnabled, gd4FlagNames } from './meta-agent-flags';
import { CrmRuleScoreEnqueueService } from '../leads/crm-rule-score-enqueue.service';
import { MetaCrmKpiService } from './meta-crm-kpi.service';

describe('GĐ4 4B flags and Nest gates', () => {
  const keys = [
    'PTT_META_AGENT_CRM_CPQL_ENABLED',
    'PTT_META_AGENT_CRM_RULE_SCORE_ENABLED',
    'PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED',
    'PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED',
  ];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('keeps the new flags in the GĐ4 catalog and default OFF', () => {
    const names = gd4FlagNames();
    for (const key of keys) expect(names).toContain(key);
    expect(crmCpqlEnabled()).toBe(false);
    expect(crmRuleScoreEnabled()).toBe(false);
    expect(crmRevenueSyncEnabled()).toBe(false);
    expect(crmKpiRecommendEnabled()).toBe(false);
  });

  it('does not enqueue crm_lead_rule_score when the flag is off', async () => {
    const enqueue = jest.fn();
    const svc = new CrmRuleScoreEnqueueService({ enqueueCrmLeadRuleScoreJob: enqueue } as never);
    await expect(svc.enqueueAfterLeadCreated({ leadId: 9, clientId: null })).resolves.toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('enqueues exactly one rule-score job when the flag is on', async () => {
    process.env.PTT_META_AGENT_CRM_RULE_SCORE_ENABLED = '1';
    const enqueue = jest.fn().mockResolvedValue({ created: true });
    const svc = new CrmRuleScoreEnqueueService({ enqueueCrmLeadRuleScoreJob: enqueue } as never);
    await svc.enqueueAfterLeadCreated({ leadId: 9, clientId: 'c1' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].leadId).toBe(9);
  });

  it('returns 404 for staff CPQL when the flag is off', async () => {
    const svc = new MetaCrmKpiService({} as never, {} as never);
    await expect(svc.cpql(undefined, {})).rejects.toMatchObject({ status: 404 });
  });

  it('returns disabled for portal KPIs when the recommend flag is off', async () => {
    const svc = new MetaCrmKpiService({} as never, {} as never);
    await expect(svc.portalCrmKpis({ client_id: 'b4000000-0000-4000-8000-0000000000ca' } as never, {})).resolves.toEqual({
      ok: false,
      error: 'disabled',
    });
  });

  it('returns 403 when staff tenant cannot be resolved', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    const svc = new MetaCrmKpiService(
      { databaseUrl: 'postgres://unused' } as never,
      { resolve: jest.fn().mockRejectedValue(new ForbiddenException({ error: 'tenant_scope_denied' })) } as never,
    );
    await expect(svc.cpql({} as never, {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns 400 when assigned staff omits client_id', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    const svc = new MetaCrmKpiService(
      { databaseUrl: 'postgres://unused' } as never,
      {
        resolve: jest.fn().mockResolvedValue({
          tenantId: 'b4000000-0000-4000-8000-00000000000a',
          tenantWide: false,
          clientIds: ['b4000000-0000-4000-8000-0000000000ca'],
        }),
      } as never,
    );
    await expect(svc.cpql({} as never, {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns 403 when staff asks for a client outside scope', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    const svc = new MetaCrmKpiService(
      { databaseUrl: 'postgres://unused' } as never,
      {
        resolve: jest.fn().mockResolvedValue({
          tenantId: 'b4000000-0000-4000-8000-00000000000a',
          tenantWide: false,
          clientIds: ['b4000000-0000-4000-8000-0000000000ca'],
        }),
      } as never,
    );
    await expect(
      svc.cpql({} as never, { client_id: 'b4000000-0000-4000-8000-0000000000cb' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns 503 when the CPQL query fails', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    const svc = new MetaCrmKpiService(
      { databaseUrl: 'postgres://unused' } as never,
      {
        resolve: jest.fn().mockResolvedValue({
          tenantId: 'b4000000-0000-4000-8000-00000000000a',
          tenantWide: true,
          clientIds: [],
        }),
      } as never,
    );
    Object.defineProperty(svc, 'db', {
      get: () => ({
        connect: async () => {
          throw new Error('db_down');
        },
        query: async () => {
          throw new Error('db_down');
        },
      }),
    });
    await expect(svc.cpql({} as never, { client_id: 'b4000000-0000-4000-8000-0000000000ca' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
