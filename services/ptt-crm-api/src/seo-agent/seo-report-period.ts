import { saigonDate } from './seo-gsc';
import { parseMonth } from './seo-monthly-report.util';

/** Previous calendar month in Asia/Saigon, YYYY-MM. */
export function previousSeoReportPeriod(now = new Date()): string {
  const today = saigonDate(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (month === 1) return `${year - 1}-12`;
  return `${year}-${String(month - 1).padStart(2, '0')}`;
}

export interface SeoReportMonthPeriod {
  period: string;
  periodKind: 'month';
  periodStart: string;
  periodEnd: string;
  timezone: 'Asia/Saigon';
}

/** Calendar month bounds for a YYYY-MM report period. Custom periods are not supported in GĐ4. */
export function seoReportMonthPeriod(period: string): SeoReportMonthPeriod | null {
  const month = parseMonth(period);
  if (!month) return null;
  return {
    period: month.month,
    periodKind: 'month',
    periodStart: month.fromDate,
    periodEnd: month.toDate,
    timezone: 'Asia/Saigon',
  };
}

/** Default report period: previous calendar month in Asia/Saigon. */
export function defaultSeoReportMonthPeriod(now = new Date()): SeoReportMonthPeriod {
  return seoReportMonthPeriod(previousSeoReportPeriod(now)) as SeoReportMonthPeriod;
}
