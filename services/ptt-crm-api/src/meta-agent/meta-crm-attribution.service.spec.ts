import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { MetaCrmAttributionService } from './meta-crm-attribution.service';

describe('MetaCrmAttributionService', () => {
  const previous = process.env.PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED;

  afterEach(() => {
    if (previous === undefined) delete process.env.PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED;
    else process.env.PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED = previous;
  });

  it('returns 404 when the flag is off and does not resolve the principal', async () => {
    process.env.PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED = '0';
    const resolve = jest.fn();
    const svc = new MetaCrmAttributionService({ databaseUrl: 'postgres://unused' } as never, { resolve } as never);
    await expect(svc.coverage({} as never, {})).rejects.toBeInstanceOf(NotFoundException);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('returns 403 when the principal cannot be resolved', async () => {
    process.env.PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED = '1';
    const svc = new MetaCrmAttributionService(
      { databaseUrl: 'postgres://unused' } as never,
      { resolve: jest.fn().mockRejectedValue(new ForbiddenException({ error: 'tenant_scope_denied' })) } as never,
    );
    await expect(svc.coverage({} as never, {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns 503 when the coverage query fails', async () => {
    process.env.PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED = '1';
    const svc = new MetaCrmAttributionService(
      { databaseUrl: 'postgres://unused' } as never,
      {
        resolve: jest.fn().mockResolvedValue({
          tenantId: 'a4000000-0000-4000-8000-00000000000a',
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
    await expect(svc.coverage({} as never, {})).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
