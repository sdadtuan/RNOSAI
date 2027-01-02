import { seoFlagOn } from './seo-flag-overlay';

/** GĐ1-A manual inputs. Default off. Enables the API and the MH20 tab. */
export function seoReportManualInputsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoFlagOn('SEO_REPORT_MANUAL_INPUTS_ENABLED', env);
}

export const SEO_REPORT_SOURCE_STATUSES = [
  'ok',
  'chưa đồng bộ',
  'chưa nhập',
  'lỗi nguồn',
  'vượt hạn mức',
  'tắt cờ',
  'vượt ngân sách',
] as const;

export type SeoReportSourceStatus = (typeof SEO_REPORT_SOURCE_STATUSES)[number];

export function isSeoReportPeriod(value: string): boolean {
  return /^\d{4}-\d{2}$/.test(value);
}
