import { BudgetProvider } from '../automation-engine/budget-guard.util';
import { readGscServiceAccount } from './seo-gsc';
import { OPENAI_WEB_SEARCH_USD_PER_CALL, openaiEstimateUsd } from './seo-pricing';
import { seoOpenAiConfigured } from './seo-openai-key';

/** Names only. No default values. A missing key is provider_not_configured. */
export const SEO_ENV_KEYS = {
  openai: 'SEO_OPENAI_API_KEY',
  gemini: 'SEO_GEMINI_API_KEY',
  perplexity: 'SEO_PERPLEXITY_API_KEY',
  dataforseoLogin: 'SEO_DATAFORSEO_LOGIN',
  dataforseoPassword: 'SEO_DATAFORSEO_PASSWORD',
  pagespeed: 'SEO_PAGESPEED_API_KEY',
  gscServiceAccount: 'SEO_GSC_SERVICE_ACCOUNT_JSON',
} as const;

export const SEO_NODE_TYPES = [
  'seo_site_crawl',
  'seo_pagespeed',
  'seo_gsc_pull',
  'seo_geo_visibility',
  'seo_onpage_audit',
  'seo_geo_onsite',
  'seo_keyword_research',
  'seo_content_brief',
  'seo_schema_proposal',
  'seo_internal_links',
  'seo_rank_tracking',
  'seo_weekly_report',
  'seo_index_coverage',
  'seo_competitor_links',
  'seo_trends',
  'seo_gsc_ai_pull',
  'seo_ai_overview_check',
] as const;

export type SeoNodeType = (typeof SEO_NODE_TYPES)[number];

export function isSeoNodeType(nodeType: string): nodeType is SeoNodeType {
  return (SEO_NODE_TYPES as readonly string[]).includes(nodeType);
}

export type SeoEnv = Record<string, string | undefined>;

export function envValue(env: SeoEnv, key: string): string {
  return String(env[key] ?? '').trim();
}

export function providerConfigured(env: SeoEnv, provider: BudgetProvider | string): boolean {
  if (provider === 'openai') return seoOpenAiConfigured(env);
  if (provider === 'gemini') return envValue(env, SEO_ENV_KEYS.gemini).length > 0;
  if (provider === 'perplexity') return envValue(env, SEO_ENV_KEYS.perplexity).length > 0;
  if (provider === 'pagespeed') return envValue(env, SEO_ENV_KEYS.pagespeed).length > 0;
  if (provider === 'gsc') return readGscServiceAccount(env) != null;
  if (provider === 'dataforseo') {
    return envValue(env, SEO_ENV_KEYS.dataforseoLogin).length > 0
      && envValue(env, SEO_ENV_KEYS.dataforseoPassword).length > 0;
  }
  if (provider === 'all' || provider === 'other') return true;
  return false;
}

/** Estimates used only after a key exists. They are not invoices. */
export const SEO_ESTIMATE_USD: Record<string, number> = {
  /** One GEO OpenAI call: token estimate plus the web_search tool fee. */
  openai: openaiEstimateUsd(500, 400) + OPENAI_WEB_SEARCH_USD_PER_CALL,
  gemini: 0.01,
  perplexity: 0.01,
  dataforseo: 0.01,
  pagespeed: 0,
  gsc: 0,
  all: 0.05,
  other: 0,
};

/** WF02 reserves PageSpeed once. Desktop adds a second reservation when the flag is on. */
export function pagespeedReserveCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.SEO_PSI_DESKTOP_ENABLED ?? '0').trim().toLowerCase();
  return raw === '1' || raw === 'true' ? 2 : 1;
}

export function requiredProviders(nodeType: string, config: Record<string, unknown>): BudgetProvider[] {
  if (nodeType === 'seo_pagespeed') return ['pagespeed'];
  if (nodeType === 'seo_gsc_pull' || nodeType === 'seo_index_coverage' || nodeType === 'seo_gsc_ai_pull') return ['gsc'];
  if (nodeType === 'seo_onpage_audit') return ['openai'];
  if (nodeType === 'seo_keyword_research') return ['dataforseo'];
  if (nodeType === 'seo_content_brief') return ['dataforseo', 'openai'];
  if (nodeType === 'seo_rank_tracking' || nodeType === 'seo_competitor_links' || nodeType === 'seo_trends' || nodeType === 'seo_ai_overview_check') return ['dataforseo'];
  if (nodeType === 'seo_geo_visibility') {
    const raw = config.engines;
    const engines = Array.isArray(raw) && raw.length
      ? raw.map((item) => String(item))
      : ['openai', 'gemini', 'perplexity'];
    return engines.filter((item): item is BudgetProvider =>
      item === 'openai' || item === 'gemini' || item === 'perplexity');
  }
  const explicit = String(config.provider ?? '').trim();
  if (explicit && explicit !== 'all' && explicit !== 'other') return [explicit as BudgetProvider];
  return [];
}

export function nodeTimeoutMs(config: Record<string, unknown>, fallback = 20000): number {
  const raw = Number(config.timeout_ms ?? fallback);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(raw, 120000);
}
