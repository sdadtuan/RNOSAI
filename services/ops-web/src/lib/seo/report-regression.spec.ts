import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  seoContentAuditDetailEnabled,
  seoGa4ReportEnabled,
  seoGscIndexEnabled,
  seoPsiDesktopEnabled,
  seoReportManualInputsEnabled,
} from './flags';

const root = resolve(__dirname, '../../app/seo');
const snapshot = JSON.parse(readFileSync(resolve(__dirname, 'report-regression.snapshot.json'), 'utf8')) as {
  pages: string[];
  menu: string[];
  weeklyTitle: string;
  monthlyTitle: string;
  excelTitle: string;
  pageHashes: Record<string, string>;
};

function pages(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...pages(path));
    else if (name === 'page.tsx') found.push(relative(root, path));
  }
  return found.sort();
}

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('SEO report regression baseline with flags off', () => {
  it('keeps report flags off by default', () => {
    const keys = [
      'NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED',
      'NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED',
      'NEXT_PUBLIC_SEO_GA4_REPORT_ENABLED',
      'NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED',
      'NEXT_PUBLIC_SEO_CONTENT_AUDIT_DETAIL_ENABLED',
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    expect(seoReportManualInputsEnabled()).toBe(false);
    expect(seoGscIndexEnabled()).toBe(false);
    expect(seoGa4ReportEnabled()).toBe(false);
    expect(seoPsiDesktopEnabled()).toBe(false);
    expect(seoContentAuditDetailEnabled()).toBe(false);
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it('lists the 26 SEO pages and the unchanged menu', () => {
    expect(pages(root)).toEqual(snapshot.pages);
    expect(snapshot.pages).toHaveLength(26);
    const menu = readFileSync(resolve(__dirname, '../seo-uat-batch5-5.ts'), 'utf8');
    for (const href of snapshot.menu) expect(menu).toContain(`href: '${href}'`);
    expect(menu).not.toContain('tab=inputs');
    expect(menu).not.toContain('tab=audit');
  });

  it('keeps weekly, monthly, and Excel export page titles', () => {
    expect(readFileSync(resolve(root, 'agent/reports/page.tsx'), 'utf8')).toContain(snapshot.weeklyTitle);
    expect(readFileSync(resolve(root, 'agent/reports/monthly/page.tsx'), 'utf8')).toContain(snapshot.monthlyTitle);
    expect(readFileSync(resolve(root, 'agent/export/page.tsx'), 'utf8')).toContain(snapshot.excelTitle);
    expect(readFileSync(resolve(root, 'agent/reports/monthly/page.tsx'), 'utf8')).toContain('fetchMonthlyReportStatus');
  });

  it('keeps the technical parent page free of the indexing tab while the flag is off', () => {
    const page = readFileSync(resolve(root, 'technical/page.tsx'), 'utf8');
    expect(page).toContain('seoGscIndexEnabled');
    expect(page).toContain("indexingOn && searchParams.get('tab') === 'indexing'");
    expect(page).toContain('Technical Console');
    expect(page).toContain('fetchSeoTechnicalIssues');
    const menu = readFileSync(resolve(__dirname, '../seo-uat-batch5-5.ts'), 'utf8');
    expect(menu).not.toContain('tab=indexing');
  });

  it('matches the recorded page hashes while the new report flags stay unwired', () => {
    for (const page of snapshot.pages) {
      if (page === 'technical/page.tsx' || page === 'agent/reports/monthly/page.tsx' || page === 'reports/page.tsx' || page === 'bi/page.tsx') continue;
      expect(sha(resolve(root, page))).toBe(snapshot.pageHashes[page]);
    }
  });

  it('keeps the existing GA4 attribution block and hides the channel block while the GA4 flag is off', () => {
    const reports = readFileSync(resolve(root, 'reports/page.tsx'), 'utf8');
    expect(reports).toContain('Organic attribution (28 ngày) · nguồn GA4');
    expect(reports).toContain('fetchSeoAttribution');
    expect(reports).toContain('seoGa4ReportEnabled() && customerId');
    const bi = readFileSync(resolve(root, 'bi/page.tsx'), 'utf8');
    expect(bi).toContain('Organic attribution');
    expect(bi).toContain('seoGa4ReportEnabled()');
    expect(bi).not.toContain('seo_ga4_channel_daily');
  });
});
