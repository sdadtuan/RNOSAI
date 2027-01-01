import { SeoReportFullService } from './seo-report-full.service';

describe('sample page acceptance checklist', () => {
  const previous = process.env.SEO_REPORT_FULL_ENABLED;
  beforeEach(() => { process.env.SEO_REPORT_FULL_ENABLED = '1'; });
  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_FULL_ENABLED;
    else process.env.SEO_REPORT_FULL_ENABLED = previous;
  });

  it('rejects an account manager approval', async () => {
    const service = new SeoReportFullService(
      { tablesReady: async () => true, tableReady: async () => true } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ clientId: 'c1' }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(service.decideAcceptance('id', 'approved', { restricted: false, allowedClientIds: [] }, 'am@example.test', 'am'))
      .rejects.toBeTruthy();
  });

  it('rejects a malformed sample URL', async () => {
    const service = new SeoReportFullService(
      { tablesReady: async () => true } as never,
      { customerSites: async () => ({ name: 'Khách', sites: [{ clientId: 'c1' }] }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(service.saveAcceptance(
      { customer_id: '5', period: '2026-11', url: 'khong-phai-url', check_item: 'title', passed: true },
      { restricted: false, allowedClientIds: [] },
      'seo@example.test',
    )).rejects.toMatchObject({ response: { error: 'invalid_url' } });
  });
});
