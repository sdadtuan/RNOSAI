import {
  seoContentAuditDetailEnabled,
  seoGa4ReportEnabled,
  seoGscIndexEnabled,
  seoPsiDesktopEnabled,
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
