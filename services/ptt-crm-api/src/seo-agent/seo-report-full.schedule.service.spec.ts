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
        withPeriodLock: async (_customerId: string, _period: string, fn: () => Promise<unknown>) => fn(),
      } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    service.closeSnapshot = close as never;
    const result = await service.scheduleDrafts(new Date('2027-01-01T08:00:00+07:00'));
    expect(result).toMatchObject({ created: 0, skipped: 1, period: '2026-12' });
    expect(close).not.toHaveBeenCalled();
  });

  it('creates one draft when two schedule calls run together', async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    let versions = 0;
    let chain = Promise.resolve();
    const service = new SeoReportFullService(
      {
        tablesReady: async () => true,
        listSeoCustomers: async () => ['5'],
        hasAnyVersion: async () => versions > 0,
        withPeriodLock: async (_customerId: string, _period: string, fn: () => Promise<unknown>) => {
          const previous = chain;
          let release: () => void = () => undefined;
          chain = new Promise<void>((resolve) => { release = resolve; });
          await previous;
          try { return await fn(); } finally { release(); }
        },
      } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    service.buildSnapshot = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        schemaVersion: 1, customerId: '5', customerName: 'Khách', period: '2026-12', periodStart: '2026-12-01', periodEnd: '2026-12-31',
        timezone: 'Asia/Saigon', closedAt: '2027-01-01T01:00:00.000Z', sources: [], values: [],
        narrative: { status: 'missing', label: null, text: null, reason: 'nhận xét chưa duyệt', unverified: [] },
        indexRate: { rate: null, display: 'Chưa có dữ liệu', label: null, reason: 'chưa có' },
        contentQuality: { score: null, pages: null, reason: 'chưa có' },
        health: { score: null, existing: null, content: null, note: 'thiếu', weights: { existing: 0.7, content: 0.3 } },
        acceptance: [],
      };
    }) as never;
    (service as unknown as { repo: { closeWithReconciliation: () => Promise<{ id: string }>; ensurePeriod: () => Promise<void> } }).repo.closeWithReconciliation = async () => {
      versions += 1;
      return { id: 'snap' };
    };
    (service as unknown as { repo: { ensurePeriod: () => Promise<void> } }).repo.ensurePeriod = async () => undefined;
    (service as unknown as { assertCustomer: () => Promise<{ name: string }> }).assertCustomer = async () => ({ name: 'Khách' });
    const now = new Date('2027-01-01T08:00:00+07:00');
    const [first, second] = await Promise.all([service.scheduleDrafts(now), service.scheduleDrafts(now)]);
    expect(versions).toBe(1);
    expect(first.created + second.created).toBe(1);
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
