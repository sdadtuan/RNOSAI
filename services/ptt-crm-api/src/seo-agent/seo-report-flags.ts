/** SEO monthly-report flags. Each one defaults off. Only 1 or true turns it on. */

export function seoReportFlagOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[name] ?? '0').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function seoGscIndexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_GSC_INDEX_ENABLED', env);
}

export function seoGa4ReportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_GA4_REPORT_ENABLED', env);
}

export function seoPsiDesktopEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_PSI_DESKTOP_ENABLED', env);
}

export function seoContentAuditDetailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_CONTENT_AUDIT_DETAIL_ENABLED', env);
}
