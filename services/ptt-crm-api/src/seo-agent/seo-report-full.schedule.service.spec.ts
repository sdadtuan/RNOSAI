import { SeoReportFullService } from './seo-report-full.service';

describe('draft schedule idempotency', () => {
  const previous = process.env.SEO_REPORT_FULL_ENABLED;
  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_FULL_ENABLED;
    else process.env.SEO_REPORT_FULL_ENABLED = previous;
  });

  it('does not create a second draft when the period already has a version', async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    const close = jest.fn();
    const service = new SeoReportFullService(
      {
        tablesReady: async () => true,
        listSeoCustomers: async () => ['5'],
        hasAnyVersion: async () => true,
      } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    service.closeSnapshot = close as never;
    const result = await service.scheduleDrafts(new Date('2027-01-01T08:00:00+07:00'));
    expect(result).toMatchObject({ created: 0, skipped: 1, period: '2026-12' });
    expect(close).not.toHaveBeenCalled();
  });

  it('does nothing when the flag is off', async () => {
    delete process.env.SEO_REPORT_FULL_ENABLED;
    const service = new SeoReportFullService(
      { listSeoCustomers: async () => ['5'] } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(service.scheduleDrafts(new Date('2027-01-01T08:00:00+07:00'))).resolves.toMatchObject({ enabled: false, created: 0 });
  });
});
