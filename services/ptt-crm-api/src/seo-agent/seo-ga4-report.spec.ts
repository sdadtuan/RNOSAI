import { readFileSync } from 'fs';
import { join } from 'path';
import { buildGa4Report, sessionsChangeLabel } from './seo-ga4-report';
import { seoGa4ReportEnabled } from './seo-report-flags';

describe('GĐ1-C GA4 report', () => {
  it('keeps channel totals and property totals when they differ', () => {
    const report = buildGa4Report({
      flagOn: true,
      period: '2026-12',
      channels: [
        { channel: 'Organic Search', sessions: 10, engagedSessions: 8, eventCount: 40, keyEvents: 2 },
        { channel: 'Direct', sessions: 5, engagedSessions: 3, eventCount: 12, keyEvents: 1 },
      ],
      propertyDays: [{ sessions: 20, engagedSessions: 14, eventCount: 60, keyEvents: 4 }],
      previousPropertySessions: 40,
    });
    expect(report.channelTotals?.sessions).toBe(15);
    expect(report.propertyTotals?.sessions).toBe(20);
    expect(report.reconciled).toBe(false);
    expect(report.reconcileNote).toContain('Tổng kênh khác tổng property');
    expect(report.propertyTotals?.engagementRate).toBeCloseTo(14 / 20);
    expect(report.sessionsChangeLabel).toBe('chưa đủ mẫu');
  });

  it('returns Chưa có dữ liệu when GA4 channel rows were never synced', () => {
    const report = buildGa4Report({
      flagOn: true,
      period: '2026-12',
      channels: [],
      propertyDays: [],
      previousPropertySessions: null,
    });
    expect(report.synced).toBe(false);
    expect(report.propertyTotals).toBeNull();
    expect(report.channelTotals).toBeNull();
    expect(report.reason).toBe('Chưa có dữ liệu. Lý do: GA4 chưa đồng bộ.');
    expect(report.propertyTotals?.sessions ?? null).toBeNull();
  });

  it('does not label growth when the previous period is missing, and requires 30 sessions on both periods', () => {
    expect(sessionsChangeLabel(40, null)).toBeNull();
    expect(sessionsChangeLabel(40, 20)).toBe('chưa đủ mẫu');
    expect(sessionsChangeLabel(60, 40)).toBe('+50%');
  });

  it('leaves the GA4 report flag off by default', () => {
    expect(seoGa4ReportEnabled({})).toBe(false);
  });

  it('keeps the screen reader and the monthly report reader on the same GA4 numbers while outbound fetch is blocked', async () => {
    const previous = process.env.SEO_GA4_REPORT_ENABLED;
    process.env.SEO_GA4_REPORT_ENABLED = '1';
    const blocked = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    try {
      const { SeoGa4ReportService } = await import('./seo-ga4-report.service');
      const repo = {
        channelRows: async () => ([
          { channel: 'Organic Search', sessions: 10, engagedSessions: 8, eventCount: 40, keyEvents: 2 },
          { channel: 'Direct', sessions: 5, engagedSessions: 3, eventCount: 12, keyEvents: 1 },
        ]),
        propertyDays: async () => ([{ sessions: 20, engagedSessions: 14, eventCount: 60, keyEvents: 4 }]),
        propertySessions: async () => 40,
      };
      const service = new SeoGa4ReportService(repo as never);
      const screen = await service.readForCustomer('5', '2026-12');
      const report = await service.readForCustomer('5', '2026-12');
      expect(screen.propertyTotals?.sessions).toBe(report.propertyTotals?.sessions);
      expect(screen.channelTotals?.sessions).toBe(15);
      expect(screen.propertyTotals?.sessions).toBe(20);
      expect(screen.reconciled).toBe(false);
    } finally {
      globalThis.fetch = blocked;
      if (previous === undefined) delete process.env.SEO_GA4_REPORT_ENABLED;
      else process.env.SEO_GA4_REPORT_ENABLED = previous;
    }
  });

  it('puts the same GA4 numbers on the monthly snapshot that MH05 reads', async () => {
    const previous = process.env.SEO_GA4_REPORT_ENABLED;
    process.env.SEO_GA4_REPORT_ENABLED = '1';
    try {
      const { SeoMonthlyReportService } = await import('./seo-monthly-report.service');
      const { simulatedMonth } = await import('./seo-monthly-report.fixtures');
      const ga4 = {
        readForCustomer: async () => buildGa4Report({
          flagOn: true,
          period: '2026-12',
          channels: [{ channel: 'Organic Search', sessions: 10, engagedSessions: 8, eventCount: 40, keyEvents: 2 }],
          propertyDays: [{ sessions: 20, engagedSessions: 14, eventCount: 60, keyEvents: 4 }],
          previousPropertySessions: null,
        }),
      };
      const repo = {
        customerSites: async () => ({ name: 'Mẫu', sites: [{ id: 's1', domain: 'example.test', clientId: 'c1', projectId: null }] }),
        loadMonth: async () => simulatedMonth('2026-12'),
      };
      const service = new SeoMonthlyReportService(repo as never, {} as never, {} as never, undefined, ga4 as never);
      const screen = await ga4.readForCustomer();
      const { snapshot } = await service.snapshotFor('5', '2026-12', { restricted: false, allowedClientIds: [] });
      expect(snapshot.ga4?.propertyTotals).toEqual(screen.propertyTotals);
      expect(snapshot.ga4?.channelTotals).toEqual(screen.channelTotals);
      expect(snapshot.ga4?.reconcileNote).toBe(screen.reconcileNote);
    } finally {
      if (previous === undefined) delete process.env.SEO_GA4_REPORT_ENABLED;
      else process.env.SEO_GA4_REPORT_ENABLED = previous;
    }
  });

  it('reads GA4 report data without importing a GA4, GSC, PSI, or LLM client', () => {
    const source = readFileSync(join(__dirname, 'seo-ga4-report.ts'), 'utf8');
    expect(source).not.toMatch(/analyticsdata|seo-gsc|pagespeed|openai|dataforseo/i);
    const monthly = readFileSync(join(__dirname, 'seo-monthly-report.repository.ts'), 'utf8');
    const imports = monthly.split('\n').filter((line) => line.startsWith('import ')).join('\n');
    expect(imports).not.toMatch(/ga4|seo-gsc|pagespeed|openai|dataforseo/i);
  });
});
