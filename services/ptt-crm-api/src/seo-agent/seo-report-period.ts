import { saigonDate } from './seo-gsc';

/** Previous calendar month in Asia/Saigon, YYYY-MM. */
export function previousSeoReportPeriod(now = new Date()): string {
  const today = saigonDate(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (month === 1) return `${year - 1}-12`;
  return `${year}-${String(month - 1).padStart(2, '0')}`;
}
