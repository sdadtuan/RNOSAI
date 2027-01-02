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

function reportFlagOn(raw: string | undefined): boolean {
  const value = (raw ?? '0').trim().toLowerCase();
  return value === '1' || value === 'true';
}

/** GĐ1-A MH20. Default off. Only 1 or true shows the manual-input tab. */
export function seoReportManualInputsEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED);
}

/** GĐ0-B / GĐ1-B MH04. Default off. */
export function seoGscIndexEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED);
}

/** GĐ1-C MH05. Default off. Only 1 or true shows the GA4 channel block. */
export function seoGa4ReportEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_GA4_REPORT_ENABLED);
}

/** GĐ1-D MH03. Default off. Only 1 or true shows desktop CWV, field CWV, and HTTPS. */
export function seoPsiDesktopEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED);
}

/** GĐ1-E MH07/MH06. Default off. Only 1 or true shows content audit and the period plan. */
export function seoContentAuditDetailEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_CONTENT_AUDIT_DETAIL_ENABLED);
}

/** GĐ2 MH12/MH13. Default off. Only 1 or true shows competitor screens. */
export function seoCompetitorEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_COMPETITOR_ENABLED);
}

/** GĐ2 MH08/MH09. Default off. */
export function seoKeywordMappingEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_KEYWORD_MAPPING_ENABLED);
}

/** GĐ2 MH10. Default off. */
export function seoTrendsEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_TRENDS_ENABLED);
}

/** GĐ2 MH11 Top 100 and depth. Default off. */
export function seoRankDepth100Enabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_RANK_DEPTH_100_ENABLED);
}

/** GĐ3 MH14 GSC AI. Default off. Only 1 or true turns it on. */
export function seoGscAiEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_GSC_AI_ENABLED);
}

/** GĐ3 MH14 AI Overview. Default off. Only 1 or true turns it on. */
export function seoAiOverviewEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_AI_OVERVIEW_ENABLED);
}

/** MH14 tab is visible when at least one GĐ3 flag is on. */
export function seoAiVisibilityTabEnabled(): boolean {
  return seoGscAiEnabled() || seoAiOverviewEnabled();
}

/** GĐ4 MH02 full monthly report. Default off. Only 1 or true turns it on. */
export function seoReportFullEnabled(): boolean {
  return reportFlagOn(process.env.NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED);
}
