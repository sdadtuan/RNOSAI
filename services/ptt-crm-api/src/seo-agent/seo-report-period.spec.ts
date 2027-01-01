import { defaultSeoReportMonthPeriod, previousSeoReportPeriod, seoReportMonthPeriod } from './seo-report-period';

describe('SEO report month period', () => {
  it('uses the previous calendar month in Asia/Saigon', () => {
    expect(previousSeoReportPeriod(new Date('2027-01-01T00:30:00+07:00'))).toBe('2026-12');
    expect(previousSeoReportPeriod(new Date('2026-12-31T23:30:00+07:00'))).toBe('2026-11');
    expect(previousSeoReportPeriod(new Date('2027-01-01T00:30:00Z'))).toBe('2026-12');
  });

  it('returns calendar bounds and does not hard-code a month', () => {
    expect(seoReportMonthPeriod('2026-12')).toEqual({
      period: '2026-12',
      periodKind: 'month',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      timezone: 'Asia/Saigon',
    });
    expect(seoReportMonthPeriod('2026-02')?.periodEnd).toBe('2026-02-28');
    expect(seoReportMonthPeriod('2026-13')).toBeNull();
    expect(defaultSeoReportMonthPeriod(new Date('2027-03-02T08:00:00+07:00')).period).toBe('2027-02');
  });
});
