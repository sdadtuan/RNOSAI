import { SeoReportFullRepository } from './seo-report-full.repository';
import { SeoReportFullService } from './seo-report-full.service';

describe('full report snapshot close', () => {
  const previous = process.env.SEO_REPORT_FULL_ENABLED;

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_FULL_ENABLED;
    else process.env.SEO_REPORT_FULL_ENABLED = previous;
  });

  function service(repo: Partial<{ tablesReady: () => Promise<boolean>; insertSnapshot: jest.Mock; ensurePeriod: jest.Mock; nextVersion: jest.Mock }>) {
    return new SeoReportFullService(
      repo as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ id: 's', domain: 'example.test', clientId: 'c1', projectId: null }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
  }

  it('does not write when the flag is off', async () => {
    delete process.env.SEO_REPORT_FULL_ENABLED;
    const insertSnapshot = jest.fn();
    const result = await service({ tablesReady: async () => true, insertSnapshot }).closeSnapshot('5', '2026-11', { restricted: false, allowedClientIds: [] }, 'seo@example.test');
    expect(result).toMatchObject({ enabled: false });
    expect(insertSnapshot).not.toHaveBeenCalled();
  });

  it('returns a clear status when GĐ4 tables are missing', async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    const insertSnapshot = jest.fn();
    const result = await service({ tablesReady: async () => false, insertSnapshot }).closeSnapshot('5', '2026-11', { restricted: false, allowedClientIds: [] }, 'seo@example.test');
    expect(result).toMatchObject({ enabled: true, schemaReady: false, reason: 'bảng GĐ4 chưa có' });
    expect(insertSnapshot).not.toHaveBeenCalled();
  });

  it('closes a snapshot while network calls are blocked', async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    const original = global.fetch;
    global.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    const insertSnapshot = jest.fn(async (input: { data: unknown; dataHash: string; version: number }) => ({
      id: 'snap', version: input.version, data: input.data, dataHash: input.dataHash, status: 'draft',
    }));
    const svc = new SeoReportFullService(
      {
        tablesReady: async () => true,
        ensurePeriod: async () => undefined,
        closeWithReconciliation: insertSnapshot,
        withPeriodLock: async function (this: unknown, _c: string, _p: string, fn: (tx: unknown) => Promise<unknown>) { return fn(this); },
        listAcceptance: async () => [],
      } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ id: 's', domain: 'example.test', clientId: 'c1', projectId: null }] }) } as never,
      { context: async () => ({ snapshot: null, narrativeValid: false, state: { kind: 'none' } }) } as never,
      { readForCustomer: async () => null } as never,
      { readForCustomer: async () => null } as never,
      { readForCustomer: async () => null } as never,
      { readManualInputsForReport: async () => [] } as never,
      { readProfilesForReport: async () => ({ reason: 'chưa nhập' }) } as never,
      { readBacklinksForReport: async () => ({ reason: 'lỗi nguồn' }) } as never,
      { readMetricsForReport: async () => ({ reason: 'tắt cờ' }) } as never,
      { readMappingForReport: async () => ({ reason: 'chưa có mapping' }) } as never,
      { readTrendsForReport: async () => ({ reason: 'chưa có Trends' }) } as never,
      { readDepthForReport: async () => ({ reason: 'tắt cờ' }) } as never,
      { readAiVisibilityForReport: async () => ({ gscAi: { siteImpressions: null, reason: 'tắt cờ' } }) } as never,
    );
    try {
      const result = await svc.closeSnapshot('5', '2026-11', { restricted: false, allowedClientIds: [] }, 'seo@example.test', new Date('2026-12-01T01:00:00Z'));
      expect(result).toMatchObject({ enabled: true, schemaReady: true });
      expect(insertSnapshot).toHaveBeenCalled();
    } finally {
      global.fetch = original;
    }
  });

  it('does not keep a snapshot when reconciliation cannot be stored', async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    const closeWithReconciliation = jest.fn(async () => { throw new Error('reconciliation write failed'); });
    const svc = new SeoReportFullService(
      {
        tablesReady: async () => true,
        ensurePeriod: async () => undefined,
        closeWithReconciliation,
        withPeriodLock: async function (this: unknown, _c: string, _p: string, fn: (tx: unknown) => Promise<unknown>) { return fn(this); },
        listAcceptance: async () => [],
      } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ id: 's', domain: 'example.test', clientId: 'c1', projectId: null }] }) } as never,
      { context: async () => ({ snapshot: null, narrativeValid: false, state: { kind: 'none' } }) } as never,
      { readForCustomer: async () => null } as never,
      { readForCustomer: async () => null } as never,
      { readForCustomer: async () => null } as never,
      { readManualInputsForReport: async () => [] } as never,
      { readProfilesForReport: async () => ({ reason: 'chưa nhập' }) } as never,
      { readBacklinksForReport: async () => ({ reason: 'lỗi nguồn' }) } as never,
      { readMetricsForReport: async () => ({ reason: 'tắt cờ' }) } as never,
      { readMappingForReport: async () => ({ reason: 'chưa có mapping' }) } as never,
      { readTrendsForReport: async () => ({ reason: 'chưa có Trends' }) } as never,
      { readDepthForReport: async () => ({ reason: 'tắt cờ' }) } as never,
      { readAiVisibilityForReport: async () => ({ gscAi: { siteImpressions: null, reason: 'tắt cờ' } }) } as never,
    );
    await expect(svc.closeSnapshot('5', '2026-11', { restricted: false, allowedClientIds: [] }, 'seo@example.test')).rejects.toThrow('reconciliation write failed');
    expect(closeWithReconciliation).toHaveBeenCalled();
  });

  it('releases the connection when ending the locked transaction fails', async () => {
    const release = jest.fn();
    const client = {
      release,
      query: jest.fn(async (sql: string) => {
        if (sql === 'ROLLBACK') throw new Error('connection lost');
        return { rows: [] };
      }),
    };
    const repo = new SeoReportFullRepository({ databaseUrl: 'postgresql://unused' } as never);
    (repo as unknown as { pool: unknown }).pool = { connect: async () => client };
    await expect(repo.withPeriodLock('5', '2026-11', async () => { throw new Error('work failed'); })).rejects.toThrow('work failed');
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['5', '2026-11']);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('rejects a customer outside the staff scope', async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    await expect(service({ tablesReady: async () => true }).assertCustomer('5', { restricted: true, allowedClientIds: ['other'] }))
      .rejects.toMatchObject({ response: { error: 'client_scope_denied' } });
  });
});
