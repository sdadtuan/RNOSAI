import { SeoReportFullService } from './seo-report-full.service';

describe('full report approval', () => {
  const previous = process.env.SEO_REPORT_FULL_ENABLED;
  beforeEach(() => { process.env.SEO_REPORT_FULL_ENABLED = '1'; });
  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_FULL_ENABLED;
    else process.env.SEO_REPORT_FULL_ENABLED = previous;
  });

  function row(status: string) {
    return {
      id: 'snap-1', customerId: '5', period: '2026-11', version: 1, status,
      data: { closedAt: '2026-12-01T00:00:00.000Z', values: [], sources: [], narrative: { unverified: [] }, acceptance: [], periodStart: '2026-11-01', periodEnd: '2026-11-30' },
      dataHash: 'abc',
    };
  }

  it('rejects account manager approval and withdrawal', async () => {
    const service = new SeoReportFullService(
      { tablesReady: async () => true, getVersion: async () => row('pending_approval') } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ clientId: 'c1' }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    const scope = { restricted: false, allowedClientIds: [] };
    await expect(service.approve('5', '2026-11', 1, scope, 'am@example.test', 'am')).rejects.toBeTruthy();
    await expect(service.withdraw('5', '2026-11', 1, scope, 'am@example.test', 'am', 'rút')).rejects.toBeTruthy();
  });

  it('rejects a submit that is not a draft', async () => {
    const service = new SeoReportFullService(
      { tablesReady: async () => true, getVersion: async () => row('approved') } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ clientId: 'c1' }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(service.submit('5', '2026-11', 1, { restricted: false, allowedClientIds: [] }, 'seo@example.test'))
      .rejects.toMatchObject({ response: { error: 'invalid_report_status' } });
  });

  it('blocks the official PDF before approval', async () => {
    const service = new SeoReportFullService(
      { tablesReady: async () => true, getVersion: async () => row('draft') } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ clientId: 'c1' }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(service.exportPdf('5', '2026-11', 1, { restricted: false, allowedClientIds: [] }, true))
      .rejects.toMatchObject({ response: { error: 'official_pdf_requires_approval' } });
  });

  it('rejects a customer outside scope on preview', async () => {
    const service = new SeoReportFullService(
      { tablesReady: async () => true } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ clientId: 'c1' }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(service.preview('5', '2026-11', { restricted: true, allowedClientIds: ['other'] }))
      .rejects.toMatchObject({ response: { error: 'client_scope_denied' } });
  });
});
