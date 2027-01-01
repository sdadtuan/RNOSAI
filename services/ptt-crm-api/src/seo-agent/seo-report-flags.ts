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

/** GĐ2. Default off. Only 1 or true turns it on. */
export function seoCompetitorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_COMPETITOR_ENABLED', env);
}

export function seoKeywordMappingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_KEYWORD_MAPPING_ENABLED', env);
}

export function seoTrendsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_TRENDS_ENABLED', env);
}

export function seoRankDepth100Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_RANK_DEPTH_100_ENABLED', env);
}

/** GĐ3. Default off. Only 1 or true turns it on. */
export function seoGscAiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_GSC_AI_ENABLED', env);
}

/** GĐ3. Default off. Only 1 or true turns it on. */
export function seoAiOverviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_AI_OVERVIEW_ENABLED', env);
}

/** MH14 tab is available when at least one GĐ3 flag is on. */
export function seoAiVisibilityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoGscAiEnabled(env) || seoAiOverviewEnabled(env);
}

/** GĐ4 full monthly report. Default off. Only 1 or true turns it on. */
export function seoReportFullEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return seoReportFlagOn('SEO_REPORT_FULL_ENABLED', env);
}
