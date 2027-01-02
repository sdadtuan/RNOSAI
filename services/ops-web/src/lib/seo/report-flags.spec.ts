import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setSeoRuntimeFlags } from './runtime-flags';
import { seoReportFullEnabled, seoReportManualInputsEnabled } from './flags';

describe('SEO report manual input flag', () => {
  it('defaults off', () => {
    const previous = process.env.NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED;
    delete process.env.NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED;
    expect(seoReportManualInputsEnabled()).toBe(false);
    if (previous === undefined) delete process.env.NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED;
    else process.env.NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED = previous;
  });

  it('keeps the full monthly report flag off by default', () => {
    const previous = process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED;
    delete process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED;
    expect(seoReportFullEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED = 'yes';
    expect(seoReportFullEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED = '1';
    expect(seoReportFullEnabled()).toBe(false);
    setSeoRuntimeFlags({ SEO_REPORT_FULL_ENABLED: { enabled: true } });
    expect(seoReportFullEnabled()).toBe(true);
    setSeoRuntimeFlags(null);
    if (previous === undefined) delete process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED;
    else process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED = previous;
  });

  it('keeps the monthly page free of a tab bar unless the flag helper is on', () => {
    const page = readFileSync(resolve(__dirname, '../../app/seo/agent/reports/monthly/page.tsx'), 'utf8');
    expect(page).toContain('seoReportManualInputsEnabled');
    expect(page).toContain('inputsOn ?');
    expect(page).toContain('Báo cáo SEO tháng');
    expect(page).toContain('fetchMonthlyReportStatus');
    expect(page).toContain('seoReportFullEnabled');
    expect(page).toContain('Xem trước');
    const menu = readFileSync(resolve(__dirname, '../seo-uat-batch5-5.ts'), 'utf8');
    expect(menu).not.toContain('tab=inputs');
  });
});
