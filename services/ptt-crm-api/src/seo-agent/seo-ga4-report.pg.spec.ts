import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoGa4ReportRepository } from './seo-ga4-report.repository';
import { SeoGa4ReportService } from './seo-ga4-report.service';

const url = process.env.SEO_REPORT_TEST_DATABASE_URL;

(url ? describe : describe.skip)('GĐ1-C GA4 SQL on a real Postgres', () => {
  let pool: Pool;
  const config = { databaseUrl: url } as AppConfigService;
  let repo: SeoGa4ReportRepository;
  let service: SeoGa4ReportService;
  const previous = process.env.SEO_GA4_REPORT_ENABLED;
  const q = (text: string, values?: unknown[]) => pool.query(text, values);

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 2 });
    await q(`DELETE FROM seo_ga4_channel_daily WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM seo_ga4_property_daily WHERE customer_id IN (5, 6)`);
    await q(
      `INSERT INTO seo_ga4_channel_daily (customer_id, stat_date, channel, sessions, engaged_sessions, engagement_rate, event_count, key_events) VALUES
       (5, '2026-12-01', 'Organic Search', 10, 8, 0.8, 40, 2),
       (5, '2026-12-01', 'Direct', 5, 3, 0.6, 12, 1)`,
    );
    await q(
      `INSERT INTO seo_ga4_property_daily (customer_id, stat_date, sessions, engaged_sessions, engagement_rate, event_count, key_events)
       VALUES (5, '2026-12-01', 20, 14, 0.7, 60, 4)`,
    );
    repo = new SeoGa4ReportRepository(config);
    service = new SeoGa4ReportService(repo);
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.SEO_GA4_REPORT_ENABLED;
    else process.env.SEO_GA4_REPORT_ENABLED = previous;
    await q(`DELETE FROM seo_ga4_channel_daily WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM seo_ga4_property_daily WHERE customer_id IN (5, 6)`);
    await repo.onModuleDestroy();
    await pool.end();
  });

  it('keeps both totals when channel sessions differ from the property total, and does not call the network', async () => {
    process.env.SEO_GA4_REPORT_ENABLED = '1';
    const blocked = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('network blocked')));
    try {
      const screen = await service.readForCustomer('5', '2026-12');
      const report = await service.readForCustomer('5', '2026-12');
      expect(screen.channelTotals?.sessions).toBe(15);
      expect(screen.propertyTotals?.sessions).toBe(20);
      expect(screen.reconciled).toBe(false);
      expect(report.propertyTotals).toEqual(screen.propertyTotals);
      expect(report.channelTotals).toEqual(screen.channelTotals);
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }
  });

  it('returns Chưa có dữ liệu when the customer has no property rows', async () => {
    process.env.SEO_GA4_REPORT_ENABLED = '1';
    const screen = await service.readForCustomer('6', '2026-12');
    expect(screen.synced).toBe(false);
    expect(screen.propertyTotals).toBeNull();
    expect(screen.reason).toBe('Chưa có dữ liệu. Lý do: GA4 chưa đồng bộ.');
  });

  it('hides GA4 report numbers when the flag is off', async () => {
    delete process.env.SEO_GA4_REPORT_ENABLED;
    const screen = await service.readForCustomer('5', '2026-12');
    expect(screen.flagOn).toBe(false);
    expect(screen.propertyTotals).toBeNull();
    expect(screen.channelTotals).toBeNull();
  });
});
