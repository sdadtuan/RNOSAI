import {
  seoCompetitorEnabled,
  seoContentAuditDetailEnabled,
  seoGa4ReportEnabled,
  seoGscIndexEnabled,
  seoKeywordMappingEnabled,
  seoPsiDesktopEnabled,
  seoRankDepth100Enabled,
  seoTrendsEnabled,
} from './seo-report-flags';

describe('SEO report flags', () => {
  const names = [
    'SEO_GSC_INDEX_ENABLED',
    'SEO_GA4_REPORT_ENABLED',
    'SEO_PSI_DESKTOP_ENABLED',
    'SEO_CONTENT_AUDIT_DETAIL_ENABLED',
  ] as const;

  it('defaults every report flag off', () => {
    const env = {} as NodeJS.ProcessEnv;
    expect(seoGscIndexEnabled(env)).toBe(false);
    expect(seoGa4ReportEnabled(env)).toBe(false);
    expect(seoPsiDesktopEnabled(env)).toBe(false);
    expect(seoContentAuditDetailEnabled(env)).toBe(false);
    expect(seoCompetitorEnabled(env)).toBe(false);
    expect(seoKeywordMappingEnabled(env)).toBe(false);
    expect(seoTrendsEnabled(env)).toBe(false);
    expect(seoRankDepth100Enabled(env)).toBe(false);
  });

  it('turns GĐ2 flags on only for 1 or true', () => {
    expect(seoCompetitorEnabled({ SEO_COMPETITOR_ENABLED: '1' })).toBe(true);
    expect(seoKeywordMappingEnabled({ SEO_KEYWORD_MAPPING_ENABLED: 'true' })).toBe(true);
    expect(seoTrendsEnabled({ SEO_TRENDS_ENABLED: 'yes' })).toBe(false);
    expect(seoRankDepth100Enabled({ SEO_RANK_DEPTH_100_ENABLED: '0' })).toBe(false);
  });

  it('turns a flag on only for 1 or true', () => {
    for (const name of names) {
      expect(seoGscIndexEnabled({ [name]: '1' })).toBe(name === 'SEO_GSC_INDEX_ENABLED');
      expect(seoGa4ReportEnabled({ [name]: 'true' })).toBe(name === 'SEO_GA4_REPORT_ENABLED');
      expect(seoPsiDesktopEnabled({ [name]: 'yes' })).toBe(false);
      expect(seoContentAuditDetailEnabled({ [name]: '0' })).toBe(false);
    }
  });
});
