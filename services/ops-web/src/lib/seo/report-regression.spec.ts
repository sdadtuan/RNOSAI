import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  seoAiOverviewEnabled,
  seoAiVisibilityTabEnabled,
  seoCompetitorEnabled,
  seoContentAuditDetailEnabled,
  seoGa4ReportEnabled,
  seoGscAiEnabled,
  seoGscIndexEnabled,
  seoKeywordMappingEnabled,
  seoPsiDesktopEnabled,
  seoRankDepth100Enabled,
  seoReportManualInputsEnabled,
  seoTrendsEnabled,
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
      'NEXT_PUBLIC_SEO_COMPETITOR_ENABLED',
      'NEXT_PUBLIC_SEO_KEYWORD_MAPPING_ENABLED',
      'NEXT_PUBLIC_SEO_TRENDS_ENABLED',
      'NEXT_PUBLIC_SEO_RANK_DEPTH_100_ENABLED',
      'NEXT_PUBLIC_SEO_GSC_AI_ENABLED',
      'NEXT_PUBLIC_SEO_AI_OVERVIEW_ENABLED',
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    expect(seoReportManualInputsEnabled()).toBe(false);
    expect(seoGscIndexEnabled()).toBe(false);
    expect(seoGa4ReportEnabled()).toBe(false);
    expect(seoPsiDesktopEnabled()).toBe(false);
    expect(seoContentAuditDetailEnabled()).toBe(false);
    expect(seoCompetitorEnabled()).toBe(false);
    expect(seoKeywordMappingEnabled()).toBe(false);
    expect(seoTrendsEnabled()).toBe(false);
    expect(seoRankDepth100Enabled()).toBe(false);
    expect(seoGscAiEnabled()).toBe(false);
    expect(seoAiOverviewEnabled()).toBe(false);
    expect(seoAiVisibilityTabEnabled()).toBe(false);
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it('lists the 27 SEO pages and the unchanged menu', () => {
    expect(pages(root)).toEqual(snapshot.pages);
    expect(snapshot.pages).toHaveLength(27);
    const menu = readFileSync(resolve(__dirname, '../seo-uat-batch5-5.ts'), 'utf8');
    for (const href of snapshot.menu) expect(menu).toContain(`href: '${href}'`);
    expect(menu).not.toContain('tab=inputs');
    expect(menu).not.toContain('tab=audit');
    expect(menu).not.toContain('/seo/agent/reports/monthly/preview');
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

  it('matches the recorded page hashes for pages this batch does not change', () => {
    for (const page of snapshot.pages) {
      // technical and monthly were changed in earlier GĐ1 batches. reports and BI are covered by the flag-off render test.
      if (
        page === 'technical/page.tsx'
        || page === 'agent/reports/monthly/page.tsx'
        || page === 'reports/page.tsx'
        || page === 'bi/page.tsx'
        || page === 'content/page.tsx'
        || page === 'content/[id]/page.tsx'
        || page === 'research/page.tsx'
        || page === 'ranks/page.tsx'
        || page === 'authority/page.tsx'
        || page === 'aeo/page.tsx'
      ) continue;
      expect(sha(resolve(root, page))).toBe(snapshot.pageHashes[page]);
    }
  });

  it('keeps research, ranks, and authority on their old tabs while the GĐ2 flags are off', () => {
    const research = readFileSync(resolve(root, 'research/page.tsx'), 'utf8');
    expect(research).toContain("key: 'keywords'");
    expect(research).toContain("key: 'opportunities'");
    expect(research).toContain('mappingOn ? [{ key: \'mapping\'');
    expect(research).toContain('trendsOn ? [{ key: \'trends\'');
    expect(research).toContain("mappingOn ? (sources[k.phrase]?.source || 'Chưa có dữ liệu') : 'N/A'");
    const ranks = readFileSync(resolve(root, 'ranks/page.tsx'), 'utf8');
    expect(ranks).toContain('depthOn && customerId');
    expect(ranks).toContain('competitorOn && customerId');
    const authority = readFileSync(resolve(root, 'authority/page.tsx'), 'utf8');
    expect(authority).toContain('Avg DR');
    expect(authority).toContain("competitorOn && searchParams.get('tab') === 'competitors'");
    const menu = readFileSync(resolve(__dirname, '../seo-uat-batch5-5.ts'), 'utf8');
    expect(menu).not.toContain('tab=mapping');
    expect(menu).not.toContain('tab=trends');
    expect(menu).not.toContain('tab=competitors');
  });

  it('keeps /seo/aeo without the AI visibility tab while both GĐ3 flags are off', () => {
    const page = readFileSync(resolve(root, 'aeo/page.tsx'), 'utf8');
    expect(page).toContain('seoAiVisibilityTabEnabled');
    expect(page).toContain("searchParams.get('tab') === 'ai-visibility'");
    expect(page).toContain('AEO Console');
    expect(page).toContain('fetchSeoAeoConsole');
    const menu = readFileSync(resolve(__dirname, '../seo-uat-batch5-5.ts'), 'utf8');
    expect(menu).not.toContain('tab=ai-visibility');
  });
});
