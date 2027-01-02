import { seoRuntimeFlagOn } from './runtime-flags';

export function seoHubEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_HUB_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoClientWorkspaceEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_CLIENT_WORKSPACE_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoResearchEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_RESEARCH_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoContentEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_CONTENT_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoTechnicalEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_TECHNICAL_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoReportsEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_REPORTS_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoGovernanceEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_GOVERNANCE_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoStrategyEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_STRATEGY_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoAeoEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_AEO_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoAuthorityEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_AUTHORITY_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoRanksEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_RANKS_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoAutomationsEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_AUTOMATIONS_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoFreshnessEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_FRESHNESS_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoExperimentsEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_EXPERIMENTS_ENABLED ?? '0';
  return raw.trim().toLowerCase() !== '0' && raw.trim().toLowerCase() !== 'false';
}

export function seoBiEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_BI_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoCmsEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_CMS_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

export function seoGateAEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_PTT_SEO_GATE_A_ENABLED ?? '1';
  return raw.trim().toLowerCase() !== '0';
}

/** GĐ1-A MH20. Default off. */
export function seoReportManualInputsEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_REPORT_MANUAL_INPUTS_ENABLED');
}

/** GĐ0-B / GĐ1-B MH04. Default off. */
export function seoGscIndexEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_GSC_INDEX_ENABLED');
}

/** GĐ1-C MH05. Default off. */
export function seoGa4ReportEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_GA4_REPORT_ENABLED');
}

/** GĐ1-D MH03. Default off. */
export function seoPsiDesktopEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_PSI_DESKTOP_ENABLED');
}

/** GĐ1-E MH07/MH06. Default off. */
export function seoContentAuditDetailEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_CONTENT_AUDIT_DETAIL_ENABLED');
}

/** GĐ2 MH12/MH13. Default off. */
export function seoCompetitorEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_COMPETITOR_ENABLED');
}

/** GĐ2 MH08/MH09. Default off. */
export function seoKeywordMappingEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_KEYWORD_MAPPING_ENABLED');
}

/** GĐ2 MH10. Default off. */
export function seoTrendsEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_TRENDS_ENABLED');
}

/** GĐ2 MH11 Top 100 and depth. Default off. */
export function seoRankDepth100Enabled(): boolean {
  return seoRuntimeFlagOn('SEO_RANK_DEPTH_100_ENABLED');
}

/** GĐ3 MH14 GSC AI. Default off. */
export function seoGscAiEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_GSC_AI_ENABLED');
}

/** GĐ3 MH14 AI Overview. Default off. */
export function seoAiOverviewEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_AI_OVERVIEW_ENABLED');
}

/** MH14 tab is visible when at least one GĐ3 flag is on. */
export function seoAiVisibilityTabEnabled(): boolean {
  return seoGscAiEnabled() || seoAiOverviewEnabled();
}

/** GĐ4 MH02 full monthly report. Default off. */
export function seoReportFullEnabled(): boolean {
  return seoRuntimeFlagOn('SEO_REPORT_FULL_ENABLED');
}
