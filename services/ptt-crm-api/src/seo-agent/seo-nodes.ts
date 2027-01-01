import { BudgetDecision, BudgetProvider, evaluateBudget, BudgetCap, BudgetSpend } from '../automation-engine/budget-guard.util';
import {
  AuditIssue,
  isSitemapIndex,
  normUrl,
  ParsedPage,
  parsePage,
  robotsDisallowAll,
  scoreGeoOnsite,
  scoreTechnical,
  sitemapLocs,
} from './seo-audit.rules';
import { PersistIssue, PersistPage, SeoPersist } from './seo-persist';
import { normalizeContentBrief } from './seo-brief.util';
import { clusterKeywords, KeywordRow } from './seo-cluster.util';
import { detectBrandMention } from './seo-geo.util';
import { costFromUsage, DATAFORSEO_USD_PER_DEPTH_100_TASK, DATAFORSEO_USD_PER_TASK, GEMINI_USD_PER_1K, openaiEstimateUsd, OPENAI_WEB_SEARCH_USD_PER_CALL, PERPLEXITY_USD_PER_CALL, SEO_EMBEDDING_DIMS, SEO_MODEL_EMBEDDING, SEO_MODEL_GEMINI, SEO_MODEL_OPENAI, SEO_MODEL_PERPLEXITY } from './seo-pricing';
import { cannibalizedQueries, clickDropAlert, gscAccessToken, gscDateRange, resetGscTokenCache } from './seo-gsc';
import { listGscSitemaps } from './seo-gsc-sitemaps';
import { seoContentAuditDetailEnabled, seoGscIndexEnabled, seoPsiDesktopEnabled, seoRankDepth100Enabled } from './seo-report-flags';
import { contentAuditFromHtml } from './seo-content-audit';
import { httpsFromCrawl } from './seo-https.util';
import { hostOf, redactSecrets, sameSiteHost, SeoHttp } from './seo-http';
import { roundMs, toDecimalOrNull, toIntOrNull, toIntOrZero } from './seo-number.util';
import { seoOpenAiAuthHeader } from './seo-openai-key';
import { sanitizeRankAbsolute } from './seo-rank-write';
import { isSerpBlockedError, serpFallbackResult, translateSeoJobError } from './seo-serp-fallback';
import { findFabricatedNumbers, withZeroFabricationGuard } from './seo-zero-fabricate';
import { suggestInternalLinks } from './seo-links.util';
import { nodeTimeoutMs, providerConfigured, requiredProviders, SEO_ENV_KEYS, SEO_ESTIMATE_USD, SeoEnv } from './seo-providers';
import { buildWeeklyReport, isoWeekBounds, previousSaigonIsoWeek, WeeklyReportInput } from './seo-report.util';
import { buildSchemaProposals, EntityProfile } from './seo-schema.util';

export interface SeoSiteContext {
  id: string;
  domain: string;
  baseUrl: string;
  sitemapUrl: string | null;
  gscProperty: string | null;
  industry: string | null;
  brandNames: string[];
  brandDomains: string[];
  competitors: Array<{ name: string; aliases?: string[]; domains?: string[]; domain?: string }>;
  ownerAuthorized: boolean;
  maxUrls: number;
  name?: string;
  urlPattern?: string | null;
  /** Extra child-sitemap hosts stored for this site, besides its registrable domain. */
  sitemapHosts?: string[];
}

export interface SeoWorkStore {
  pages: Array<{ url: string; title?: string; metaDesc?: string; h1?: string; excerpt?: string; inlinks: number; isOrphan: boolean; isKey?: boolean; embedding?: number[] | null; textExcerpt?: string }>;
  prompts: Array<{ id: string; promptText: string }>;
  seeds: Array<{ keyword: string; industry?: string | null; impressions?: number | null; bestPage?: string | null }>;
  entity: EntityProfile | null;
  auditCodes: string[];
  issues: WeeklyReportInput['issues'];
  ranks: WeeklyReportInput['ranks'];
  geo: WeeklyReportInput['geo'];
  proposalsPending: number;
  customerName: string;
  knownPages: string[];
  gscDaily?: Array<{ day: string; clicks: number; impressions: number; ctr: number | null; position: number | null }>;
  pageMetrics?: Array<{ url: string; perfScore: number | null; lcpMs: number | null; cls: number | null; cruxAvailable: boolean }>;
  rankKeywords?: Array<{ id: string; keyword: string; targetUrl: string | null; device: string; depth: number; locationCode: number; languageCode: string }>;
  clusters?: Array<{ id: string; clusterKey: string; label: string; mainKeyword: string; intent: string | null; keywords: unknown; targetUrl: string | null; status: string; priorityScore: number | null }>;
  ledgerSpendWeekUsd?: number;
  technicalScore?: number | null;
  gscQueries?: Array<{ query: string; impressions: number; page?: string | null }>;
  freshKeywords?: string[];
  /** Volume and difficulty already stored for freshKeywords, used when WF12 does not refetch. */
  cachedMetrics?: Array<{ keyword: string; searchVolume: number | null; keywordDifficulty: number | null }>;
  cachedEmbeddings?: Array<{ refKey: string; embedding: number[]; contentHash: string | null }>;
  measuredToday?: string[];
}

export interface SeoNodeResult {
  status: 'ok' | 'error' | 'provider_not_configured' | 'waiting_budget';
  error?: string;
  output: Record<string, unknown>;
  costs: Array<{ provider: BudgetProvider; costUsd: number }>;
}

export interface ExecuteSeoInput {
  nodeType: string;
  config: Record<string, unknown>;
  site: SeoSiteContext | null;
  store: SeoWorkStore;
  env: SeoEnv;
  http: SeoHttp;
  budget: (provider: BudgetProvider, costUsd: number) => BudgetDecision | Promise<BudgetDecision>;
  now?: Date;
  /** Injected so crawl and PageSpeed pacing tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

function blocked(decision: BudgetDecision, provider: string): SeoNodeResult {
  const reason = decision.allow ? '' : decision.reason;
  const tier = decision.allow ? '' : decision.tier;
  return { status: 'waiting_budget', error: reason, output: { provider, reason, tier }, costs: [] };
}

function missing(provider: string): SeoNodeResult {
  return { status: 'provider_not_configured', error: 'provider_not_configured', output: { provider }, costs: [] };
}

async function gateProvider(input: ExecuteSeoInput, provider: BudgetProvider): Promise<SeoNodeResult | null> {
  const configured = Number(input.config.estimated_cost_usd);
  const fallback = Number(SEO_ESTIMATE_USD[provider] ?? 0);
  let cost = Number.isFinite(configured) && configured > 0 ? configured : fallback;
  if (input.nodeType === 'seo_geo_visibility' && provider === 'openai') cost = Math.max(cost, fallback);
  const decision = await Promise.resolve(input.budget(provider, Number.isFinite(cost) ? cost : 0));
  if (!decision.allow) return blocked(decision, provider);
  if (!providerConfigured(input.env, provider)) return missing(provider);
  return null;
}

async function gate(input: ExecuteSeoInput): Promise<SeoNodeResult | null> {
  const providers = requiredProviders(input.nodeType, input.config);
  if (input.nodeType === 'seo_geo_visibility') {
    const allowed: BudgetProvider[] = [];
    let denied: SeoNodeResult | null = null;
    for (const provider of providers) {
      const outcome = await gateProvider(input, provider);
      if (outcome) denied = outcome;
      else allowed.push(provider);
    }
    if (!allowed.length) return denied ?? missing('openai');
    input.config.engines = allowed;
    return null;
  }
  for (const provider of providers) {
    const outcome = await gateProvider(input, provider);
    if (outcome) return outcome;
  }
  return null;
}

function readJson<T>(body: string): T | null {
  try { return JSON.parse(body) as T; } catch { return null; }
}

async function budgetFor(input: ExecuteSeoInput, provider: BudgetProvider, costUsd: number): Promise<BudgetDecision> {
  return Promise.resolve(input.budget(provider, costUsd));
}

const CRAWL_USER_AGENT = 'PTT-SEO-Agent/1.0 (+https://pttads.vn)';
const CRAWL_URL_TIMEOUT_MS = 20_000;
const MULTI_TLDS = new Set(['co.uk', 'com.vn', 'com.au', 'co.jp', 'com.br', 'co.nz', 'com.sg', 'co.th', 'com.my']);

/** eTLD+1 for the common multi-part suffixes we see. Other hosts use the last two labels. */
export function registrableDomain(host: string): string {
  const labels = host.replace(/^www\./, '').toLowerCase().split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tail2 = labels.slice(-2).join('.');
  if (MULTI_TLDS.has(tail2)) return labels.slice(-3).join('.');
  return tail2;
}

function childSitemapAllowed(url: string, site: SeoSiteContext): boolean {
  let host = '';
  try { host = hostOf(url); } catch { return false; }
  if (registrableDomain(host) === registrableDomain(hostOf(site.baseUrl))) return true;
  const extra = (site.sitemapHosts || []).map((item) => item.replace(/^www\./, '').toLowerCase());
  return extra.includes(host);
}

async function pause(input: ExecuteSeoInput, ms: number): Promise<void> {
  const sleep = input.sleep ?? ((value: number) => new Promise((resolve) => { setTimeout(resolve, value); }));
  await sleep(ms);
}

async function fetchText(input: ExecuteSeoInput, url: string, followRedirects: boolean): Promise<{ status: number; headers: Record<string, string>; body: string; fetchError: string | null }> {
  let current = url;
  for (let hop = 0; hop < 6; hop += 1) {
    const response = await crawlFetch(input, current);
    const redirect = response.status >= 300 && response.status < 400;
    if (!followRedirects || !redirect || hop === 5) return response;
    const location = response.headers.location || response.headers.Location;
    if (!location) return response;
    let next = location;
    try { next = new URL(location, current).toString(); } catch { return response; }
    if (!sameSiteHost(next, input.site!.baseUrl)) return response;
    current = next;
  }
  return crawlFetch(input, current);
}

async function crawlFetch(input: ExecuteSeoInput, url: string): Promise<{ status: number; headers: Record<string, string>; body: string; fetchError: string | null }> {
  try {
    const response = await input.http({
      url,
      method: 'GET',
      timeoutMs: CRAWL_URL_TIMEOUT_MS,
      redirect: 'manual',
      headers: { 'user-agent': CRAWL_USER_AGENT },
    });
    return { status: response.status, headers: response.headers || {}, body: response.body || '', fetchError: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'fetch_failed';
    return { status: 0, headers: {}, body: '', fetchError: message.slice(0, 200) };
  }
}

async function siteGet(input: ExecuteSeoInput, url: string): Promise<{ status: number; headers: Record<string, string>; body: string } | SeoNodeResult> {
  if (!input.site || !sameSiteHost(url, input.site.baseUrl)) {
    return { status: 'error', error: 'crawl_host_denied', output: { url }, costs: [] };
  }
  return input.http({ url, method: 'GET', timeoutMs: nodeTimeoutMs(input.config), headers: { 'user-agent': 'PTT-SEO-Agent' } });
}

export async function executeSeoNode(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const denied = await gate(input);
  if (denied) return denied;
  if (!input.site && input.nodeType !== 'seo_weekly_report') {
    return { status: 'error', error: 'site_not_configured', output: {}, costs: [] };
  }
  try {
    if (input.nodeType === 'seo_site_crawl') return await runCrawl(input);
    if (input.nodeType === 'seo_pagespeed') return await runPagespeed(input);
    if (input.nodeType === 'seo_gsc_pull') return await runGsc(input);
    if (input.nodeType === 'seo_geo_visibility') return await runGeo(input);
    if (input.nodeType === 'seo_onpage_audit') return await runOnpage(input);
    if (input.nodeType === 'seo_geo_onsite') return await runGeoOnsite(input);
    if (input.nodeType === 'seo_keyword_research') return await runKeywords(input);
    if (input.nodeType === 'seo_content_brief') return await runBrief(input);
    if (input.nodeType === 'seo_schema_proposal') return runSchema(input);
    if (input.nodeType === 'seo_internal_links') return runLinks(input);
    if (input.nodeType === 'seo_rank_tracking') return await runRanks(input);
    if (input.nodeType === 'seo_weekly_report') return runReport(input);
    if (input.nodeType === 'seo_index_coverage') return await runIndexCoverage(input);
    return { status: 'error', error: 'not_implemented', output: {}, costs: [] };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'seo_node_failed';
    if (isSerpBlockedError(message)) {
      return serpFallbackResult(message, (input.store.ranks || []).map((row) => ({ keyword: row.keyword, previous: row.rank })));
    }
    const translated = /invalid input syntax for type integer/i.test(message) ? translateSeoJobError(message) : message;
    return { status: 'error', error: translated, output: { error_code: message, message_vi: translateSeoJobError(message) }, costs: [] };
  }
}

function scrubFabricatedNumbers(text: string, context: unknown): string {
  let out = String(text ?? '');
  for (const token of findFabricatedNumbers(out, context)) {
    out = out.split(token).join('chưa có dữ liệu');
  }
  return out;
}

/** WF16. Lists submitted sitemap URLs. The workflow runner persists inspections and resumes the job. */
async function runIndexCoverage(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  if (!seoGscIndexEnabled()) {
    return { status: 'error', error: 'seo_gsc_index_disabled', output: { flag: 'SEO_GSC_INDEX_ENABLED' }, costs: [] };
  }
  const site = input.site;
  if (!site?.gscProperty) return { status: 'error', error: 'gsc_property_missing', output: {}, costs: [] };
  const sitemaps = await listGscSitemaps(input.env, input.http, site.gscProperty, Date.now());
  const submitted = sitemaps.reduce<number | null>((sum, row) => {
    if (row.submittedUrls == null) return sum;
    return (sum ?? 0) + row.submittedUrls;
  }, null);
  return {
    status: 'ok',
    output: { sitemap_count: sitemaps.length, submitted_urls: submitted, inspected_by: 'seo-agent-node.runner' },
    costs: [{ provider: 'gsc', costUsd: 0 }],
  };
}

async function runCrawl(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const base = site.baseUrl.replace(/\/$/, '');
  const notes: string[] = [];
  const robotsRes = await fetchText(input, `${base}/robots.txt`, true);
  const robotsTxt = robotsRes.status === 200 ? robotsRes.body : '';
  const blockedRobots = robotsDisallowAll(robotsTxt);
  if (blockedRobots && !site.ownerAuthorized) {
    const scored = scoreTechnical([], base, robotsTxt);
    return { status: 'ok', output: { score: scored.score, issues: scored.issues, pages: [], skipped: 'robots_disallow', persist: crawlPersist(base, [], scored, { skipped: 'robots_disallow', notes }) }, costs: [] };
  }
  const sitemapUrl = site.sitemapUrl || `${base}/sitemap.xml`;
  const root = await fetchText(input, sitemapUrl, true);
  const rootBody = root.status === 200 ? root.body : '';
  if (root.status !== 200) notes.push(`sitemap ${sitemapUrl} status ${root.status}`);
  const childUrls = isSitemapIndex(rootBody) ? sitemapLocs(rootBody).slice(0, 50) : [];
  const urls = new Set<string>();
  if (!isSitemapIndex(rootBody)) sitemapLocs(rootBody).forEach((url) => urls.add(url));
  for (const child of childUrls) {
    if (!childSitemapAllowed(child, site)) {
      notes.push(`child sitemap skipped foreign host ${child}`);
      continue;
    }
    const childRes = await fetchText(input, child, true);
    if (childRes.status !== 200 || childRes.fetchError) {
      notes.push(`child sitemap skipped ${child} status ${childRes.status}`);
      continue;
    }
    if (isSitemapIndex(childRes.body)) continue;
    sitemapLocs(childRes.body).forEach((url) => urls.add(url));
  }
  if (!urls.size) {
    return {
      status: 'ok',
      output: {
        skipped: 'sitemap_unreachable',
        score: null,
        pages_checked: 0,
        issues: [],
        notes,
        pages: [],
        seo_approval_title: `Audit kỹ thuật ${site.domain}`,
        seo_approval_summary: 'sitemap_unreachable',
      },
      costs: [],
    };
  }
  const pages: ParsedPage[] = [];
  const htmlByUrl = new Map<string, string>();
  const list = [...urls].slice(0, site.maxUrls || 500);
  for (let index = 0; index < list.length; index += 1) {
    if (index > 0 && index % 5 === 0) await pause(input, 1000);
    const url = list[index];
    let fetched: { status: number; headers: Record<string, string>; body: string; fetchError: string | null };
    if (!sameSiteHost(url, site.baseUrl)) {
      notes.push(`page skipped foreign host ${url}`);
      continue;
    }
    fetched = await crawlFetch(input, url);
    const page = parsePage(url, fetched.status, fetched.headers, fetched.body, blockedRobots);
    page.fetchError = fetched.fetchError || '';
    pages.push(page);
    htmlByUrl.set(url, fetched.body);
  }
  const scored = scoreTechnical(pages, base, robotsTxt);
  const contentStats = seoContentAuditDetailEnabled(input.env)
    ? pages.map((page) => contentAuditFromHtml(page.url, htmlByUrl.get(page.url) || ''))
    : undefined;
  return {
    status: 'ok',
    output: {
      score: scored.score,
      capped: scored.capped,
      pages_checked: pages.length,
      issues: scored.issues,
      notes,
      pages: pages.map((page) => ({ url: page.url, status: page.status, title: page.title, canonical: page.canonical, noindex: page.noindex, wordCount: page.wordCount, redirectTo: page.status >= 300 && page.status < 400 ? page.location : '' })),
      persist: crawlPersist(base, pages, scored, { notes, ...(contentStats ? { contentStats } : {}) }),
      seo_approval_title: `Audit kỹ thuật ${site.domain}`,
      seo_approval_summary: `${scored.issues.length} vấn đề, điểm ${scored.score}`,
    },
    costs: [],
  };
}

function pagespeedTargets(site: SeoSiteContext, store: SeoWorkStore): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  const add = (url: string) => {
    const key = url.replace(/\/$/, '');
    if (!key || seen.has(key)) return;
    seen.add(key);
    urls.push(url);
  };
  add(site.baseUrl);
  for (const page of store.pages) {
    if (page.isKey) add(page.url);
  }
  return urls.slice(0, 60);
}

function readCrux(json: {
  loadingExperience?: { metrics?: Record<string, { percentile?: number }> };
  originLoadingExperience?: { metrics?: Record<string, { percentile?: number }> };
}): { lcp: number | null; inp: number | null; cls: number | null; available: boolean } {
  const metrics = json.loadingExperience?.metrics ?? json.originLoadingExperience?.metrics;
  if (!metrics) return { lcp: null, inp: null, cls: null, available: false };
  const lcp = metrics.LARGEST_CONTENTFUL_PAINT_MS?.percentile;
  const inp = metrics.INTERACTION_TO_NEXT_PAINT?.percentile ?? metrics.INTERACTION_TO_NEXT_PAINT_MS?.percentile;
  const clsRaw = metrics.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile;
  // lcp and inp go to INT columns, cls to NUMERIC(8,4).
  return {
    lcp: roundMs(lcp),
    inp: roundMs(inp),
    cls: clsRaw == null ? null : toDecimalOrNull(clsRaw / 100, 4),
    available: true,
  };
}

async function runPagespeed(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const key = String(input.env[SEO_ENV_KEYS.pagespeed] || '');
  const targets = pagespeedTargets(site, input.store);
  const rows: Extract<SeoPersist, { kind: 'page_metrics' }>['rows'] = [];
  const fetchErrors: Array<{ url: string; status: number }> = [];
  const strategies = seoPsiDesktopEnabled(input.env) ? ['mobile', 'desktop'] : ['mobile'];
  let calls = 0;
  for (let index = 0; index < targets.length; index += 1) {
    const pageUrl = targets[index];
    for (const strategy of strategies) {
      if (calls > 0) await pause(input, 2000);
      calls += 1;
      let response: { status: number; body: string };
      try {
        response = await input.http({
          url: `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(pageUrl)}&strategy=${strategy}&key=${encodeURIComponent(key)}`,
          timeoutMs: nodeTimeoutMs(input.config),
        });
      } catch {
        fetchErrors.push({ url: pageUrl, status: 0 });
        continue;
      }
      if (response.status >= 400) {
        fetchErrors.push({ url: pageUrl, status: response.status });
        continue;
      }
      let json: {
        lighthouseResult?: { categories?: { performance?: { score?: number } }; audits?: Record<string, { numericValue?: number }> };
        loadingExperience?: { metrics?: Record<string, { percentile?: number }> };
        originLoadingExperience?: { metrics?: Record<string, { percentile?: number }> };
      };
      try { json = JSON.parse(response.body); } catch {
        fetchErrors.push({ url: pageUrl, status: response.status });
        continue;
      }
      const perf = json.lighthouseResult?.categories?.performance?.score;
      const audits = json.lighthouseResult?.audits || {};
      const crux = readCrux(json);
      rows.push({
        url: pageUrl,
        strategy,
        perfScore: perf == null ? null : Math.round(perf * 1000) / 10,
        // Lighthouse numericValue is fractional (e.g. 1970.0098 ms). lcp_ms and inp_ms are INT, cls is NUMERIC(8,4).
        lcpMs: roundMs(audits['largest-contentful-paint']?.numericValue),
        inpMs: roundMs(audits['interaction-to-next-paint']?.numericValue),
        cls: toDecimalOrNull(audits['cumulative-layout-shift']?.numericValue, 4),
        cruxLcp: crux.lcp,
        cruxInp: crux.inp,
        cruxCls: crux.cls,
        cruxAvailable: crux.available,
      });
    }
  }
  const first = rows[0];
  return {
    status: 'ok',
    output: {
      perf_score: first?.perfScore ?? null,
      lcp_ms: first?.lcpMs ?? null,
      cls: first?.cls ?? null,
      inp_ms: first?.inpMs ?? null,
      fetch_errors: fetchErrors,
      persist: { kind: 'page_metrics', rows },
      seo_approval_title: `CWV ${site.domain}`,
    },
    costs: [{ provider: 'pagespeed', costUsd: 0 }],
  };
}

function gscSkipped(domain: string): SeoNodeResult {
  return {
    status: 'ok',
    output: {
      skipped: 'gsc_property_not_verified',
      rows: 0,
      sample: [],
      persist: { kind: 'gsc', daily: [], queries: [] },
      seo_approval_title: `GSC ${domain}`,
    },
    costs: [{ provider: 'gsc', costUsd: 0 }],
  };
}

async function runGsc(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  if (!site.gscProperty) return gscSkipped(site.domain);
  const now = input.now ?? new Date();
  const range = gscDateRange(now);
  let token = '';
  try {
    token = await gscAccessToken(input.env, input.http, now.getTime());
  } catch (err) {
    const message = err instanceof Error ? err.message : 'gsc_token_failed';
    if (message.startsWith('gsc_token_http_403')) return gscSkipped(site.domain);
    return { status: 'error', error: message, output: {}, costs: [] };
  }
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site.gscProperty)}/searchAnalytics/query`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const dailyResponse = await input.http({
    url: endpoint,
    method: 'POST',
    headers,
    body: JSON.stringify({ startDate: range.start, endDate: range.end, dimensions: ['date'], rowLimit: 25000, dataState: 'all' }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (dailyResponse.status === 401) resetGscTokenCache();
  if (dailyResponse.status === 403) return gscSkipped(site.domain);
  if (dailyResponse.status >= 400) return { status: 'error', error: `http_${dailyResponse.status}`, output: {}, costs: [] };
  const dailyJson = readJson<{ rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }> }>(dailyResponse.body);
  if (!dailyJson) return { status: 'error', error: 'gsc_invalid_json', output: {}, costs: [] };
  const daily = (dailyJson.rows || []).map((row) => ({
    day: String(row.keys?.[0] || ''),
    clicks: row.clicks ?? 0,
    impressions: row.impressions ?? 0,
    ctr: row.ctr ?? null,
    position: row.position ?? null,
  })).filter((row) => row.day);
  const queryRows: Array<{ keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }> = [];
  for (let page = 0; page < 5; page += 1) {
    const response = await input.http({
      url: endpoint,
      method: 'POST',
      headers,
      body: JSON.stringify({
        startDate: range.queryStart,
        endDate: range.end,
        dimensions: ['query', 'page'],
        rowLimit: 25000,
        startRow: page * 25000,
      }),
      timeoutMs: nodeTimeoutMs(input.config),
    });
    if (response.status === 401) resetGscTokenCache();
    if (response.status === 403) return gscSkipped(site.domain);
    if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
    const json = readJson<{ rows?: typeof queryRows }>(response.body);
    if (!json) return { status: 'error', error: 'gsc_invalid_json', output: {}, costs: [] };
    const rows = json.rows || [];
    queryRows.push(...rows);
    if (rows.length < 25000) break;
  }
  const queries = queryRows.filter((row) => row.keys?.[0] && row.keys?.[1]).map((row) => ({
    windowStart: range.queryStart,
    windowEnd: range.end,
    query: String(row.keys?.[0]),
    page: String(row.keys?.[1]),
    clicks: row.clicks ?? 0,
    impressions: row.impressions ?? 0,
    ctr: row.ctr ?? null,
    position: row.position ?? null,
  }));
  const drop = clickDropAlert(daily.map((row) => ({ day: row.day, clicks: row.clicks })), range);
  const cannibal = cannibalizedQueries(queries.map((row) => ({ query: row.query, page: row.page, impressions: row.impressions })));
  return {
    status: 'ok',
    output: {
      rows: queries.length,
      sample: queries.slice(0, 20),
      clickDrop: drop,
      cannibalization: cannibal.length ? { queries: cannibal } : null,
      persist: { kind: 'gsc', daily, queries },
      seo_approval_title: `GSC ${site.domain}`,
    },
    costs: [{ provider: 'gsc', costUsd: 0 }],
  };
}

async function runGeo(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const engines = requiredProviders(input.nodeType, input.config);
  const prompts = input.store.prompts.slice(0, 80);
  const competitors = normaliseCompetitors(site.competitors);
  const results: Array<Record<string, unknown>> = [];
  const costs: SeoNodeResult['costs'] = [];
  let capReached = false;
  for (const engine of engines) {
    for (let index = 0; index < prompts.length; index += 1) {
      const prompt = prompts[index];
      const estimate = engine === 'openai' ? SEO_ESTIMATE_USD.openai : engine === 'gemini' ? GEMINI_USD_PER_1K : PERPLEXITY_USD_PER_CALL;
      const decision = await budgetFor(input, engine, estimate);
      const allDecision = await budgetFor(input, 'all', estimate);
      if (!decision.allow || !allDecision.allow) {
        capReached = true;
        break;
      }
      if (index > 0) await pause(input, 1000);
      const answer = await askEngine(input, engine, prompt.promptText);
      const safeAnswer = scrubFabricatedNumbers(answer.text, { prompt: prompt.promptText, site: site.domain, brands: site.brandNames });
      const hit = detectBrandMention({
        answer: safeAnswer,
        brandNames: site.brandNames,
        brandDomains: site.brandDomains,
        competitors,
        citations: answer.citations,
        citationTitles: answer.titles,
        apiError: answer.error || undefined,
      });
      let sentiment: string | null = null;
      if (!answer.error && hit.brandMentioned) {
        const sentimentBudget = await budgetFor(input, 'openai', openaiEstimateUsd(120, 16));
        if (sentimentBudget.allow && providerConfigured(input.env, 'openai')) {
          sentiment = await readSentiment(input, safeAnswer);
          if (sentiment) costs.push({ provider: 'openai', costUsd: openaiEstimateUsd(120, 16) });
        }
      }
      results.push({ promptId: prompt.id, engine, ...hit, citationTitles: answer.titles, sentiment, webSearchUsed: answer.webSearch && !answer.error, error: answer.error, estCostUsd: answer.costUsd });
      if (!answer.error) costs.push({ provider: engine, costUsd: answer.costUsd });
    }
  }
  const negative = results.filter((row) => row.sentiment === 'negative').length;
  const mentioned = results.filter((row) => row.brandMentioned === true).length;
  return {
    status: capReached ? 'waiting_budget' : 'ok',
    error: capReached ? 'waiting_budget' : undefined,
    output: {
      results,
      capReached,
      negativeCount: negative,
      negativeSpike: negative >= 3 || (mentioned > 0 && negative / mentioned > 0.3),
      persist: {
        kind: 'geo_results',
        rows: results.map((row) => ({
          promptId: row.promptId ? String(row.promptId) : null,
          engine: String(row.engine),
          brandMentioned: row.brandMentioned === true,
          brandPosition: row.brandPosition == null ? null : Number(row.brandPosition),
          ownDomainCited: row.ownDomainCited === true,
          citationUrls: (row.citationUrls as string[]) || [],
          citationDomains: (row.citationDomains as string[]) || [],
          citationTitles: (row.citationTitles as string[]) || [],
          competitorsMentioned: (row.competitorsMentioned as string[]) || [],
          answerExcerpt: row.answerExcerpt ? String(row.answerExcerpt) : null,
          sentiment: row.sentiment == null ? null : String(row.sentiment),
          webSearchUsed: row.webSearchUsed === true,
          error: row.error ? String(row.error) : null,
          estCostUsd: row.estCostUsd == null ? null : Number(row.estCostUsd),
        })),
      },
      seo_approval_title: `GEO ${site.domain}`,
      seo_approval_summary: `${results.length} câu trả lời`,
    },
    costs,
  };
}

function normaliseCompetitors(list: Array<{ name: string; aliases?: string[]; domains?: string[]; domain?: string }>): Array<{ name: string; aliases?: string[]; domains?: string[] }> {
  return (list || []).map((item) => ({
    name: item.name,
    aliases: item.aliases || [],
    domains: item.domains?.length ? item.domains : item.domain ? [item.domain] : [],
  }));
}

function extractUrls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s)]+/g)].map((match) => match[0]);
}

async function askEngine(input: ExecuteSeoInput, engine: BudgetProvider, prompt: string): Promise<{ text: string; citations: string[]; titles: string[]; costUsd: number; webSearch: boolean; error: string | null }> {
  const timeoutMs = nodeTimeoutMs(input.config);
  const empty = { text: '', citations: [] as string[], titles: [] as string[], costUsd: 0, webSearch: false, error: null as string | null };
  try {
    if (engine === 'openai') {
      const response = await input.http({
        url: 'https://api.openai.com/v1/responses',
        method: 'POST',
        headers: { authorization: seoOpenAiAuthHeader(input.env), 'content-type': 'application/json' },
        body: JSON.stringify({
          model: SEO_MODEL_OPENAI,
          input: withZeroFabricationGuard(prompt),
          tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'VN' } }],
        }),
        timeoutMs,
      });
      if (response.status >= 400) return { ...empty, error: `[API_ERROR] http_${response.status}` };
      const json = readJson<{ usage?: { input_tokens?: number; output_tokens?: number }; output_text?: string; choices?: Array<{ message?: { content?: string } }>; output?: Array<{ content?: Array<{ text?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> }> }> }>(response.body);
      if (!json) return { ...empty, error: '[API_ERROR] invalid_json' };
      const text = readModelText(json);
      const cited = openAiCitations(json);
      return {
        text,
        citations: cited.urls.length ? cited.urls : extractUrls(text),
        titles: cited.titles,
        costUsd: costFromUsage(json.usage, openaiEstimateUsd(500, 400)) + OPENAI_WEB_SEARCH_USD_PER_CALL,
        webSearch: true,
        error: null,
      };
    }
    if (engine === 'gemini') {
      const response = await input.http({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${SEO_MODEL_GEMINI}:generateContent`,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': String(input.env[SEO_ENV_KEYS.gemini] || '') },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
        }),
        timeoutMs,
      });
      if (response.status >= 400) return { ...empty, error: `[API_ERROR] http_${response.status}` };
      const json = readJson<{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> } }> }>(response.body);
      if (!json) return { ...empty, error: '[API_ERROR] invalid_json' };
      const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('\n') || '';
      const chunks = json.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const citations = chunks.map((chunk) => chunk.web?.uri || '').filter(Boolean);
      const titles = chunks.map((chunk) => chunk.web?.title || '').filter(Boolean);
      return { text, citations: citations.length ? citations : extractUrls(text), titles, costUsd: GEMINI_USD_PER_1K, webSearch: true, error: null };
    }
    const response = await input.http({
      url: 'https://api.perplexity.ai/chat/completions',
      method: 'POST',
      headers: { authorization: `Bearer ${input.env[SEO_ENV_KEYS.perplexity]}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: SEO_MODEL_PERPLEXITY, messages: [{ role: 'user', content: prompt }] }),
      timeoutMs,
    });
    if (response.status >= 400) return { ...empty, error: `[API_ERROR] http_${response.status}` };
    const json = readJson<{ citations?: string[]; choices?: Array<{ message?: { content?: string } }> }>(response.body);
    if (!json) return { ...empty, error: '[API_ERROR] invalid_json' };
    const text = json.choices?.[0]?.message?.content || '';
    return { text, citations: json.citations?.length ? json.citations : extractUrls(text), titles: [], costUsd: PERPLEXITY_USD_PER_CALL, webSearch: true, error: null };
  } catch (err) {
    return { ...empty, error: `[API_ERROR] ${redactSecrets(err instanceof Error ? err.message : 'engine_failed')}` };
  }
}

function openAiCitations(json: { output?: Array<{ content?: Array<{ annotations?: Array<{ type?: string; url?: string; title?: string }> }> }> }): { urls: string[]; titles: string[] } {
  const urls: string[] = [];
  const titles: string[] = [];
  for (const item of json.output || []) {
    for (const content of item.content || []) {
      for (const note of content.annotations || []) {
        if (note.type !== 'url_citation' || !note.url) continue;
        urls.push(note.url);
        if (note.title) titles.push(note.title);
      }
    }
  }
  return { urls, titles };
}

function readModelText(json: { output_text?: string; choices?: Array<{ message?: { content?: string } }>; output?: Array<{ content?: Array<{ text?: string }> }> }): string {
  if (json.output_text) return json.output_text;
  if (json.choices?.[0]?.message?.content) return json.choices[0].message.content;
  const parts: string[] = [];
  for (const item of json.output || []) {
    for (const content of item.content || []) if (content.text) parts.push(content.text);
  }
  return parts.join('\n');
}

async function readSentiment(input: ExecuteSeoInput, answer: string): Promise<string | null> {
  const response = await input.http({
    url: 'https://api.openai.com/v1/chat/completions',
    method: 'POST',
    headers: { authorization: seoOpenAiAuthHeader(input.env), 'content-type': 'application/json' },
    body: JSON.stringify({
      model: SEO_MODEL_OPENAI,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: withZeroFabricationGuard(`Trả JSON {"sentiment":"positive|neutral|negative"} cho đoạn: ${answer.slice(0, 500)}`) }],
    }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return null;
  try {
    const json = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }> };
    const parsed = JSON.parse(json.choices?.[0]?.message?.content || '{}') as { sentiment?: string };
    return parsed.sentiment === 'positive' || parsed.sentiment === 'neutral' || parsed.sentiment === 'negative' ? parsed.sentiment : null;
  } catch {
    return null;
  }
}

async function runOnpage(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const pages = input.store.pages
    .filter((page) => (page.textExcerpt || page.excerpt || '').trim())
    .slice(0, 60);
  if (!pages.length) {
    return { status: 'ok', output: { skipped: 'run_wf01_first', issues: [], pages: [], published: false }, costs: [] };
  }
  const issues: Array<Record<string, string>> = [];
  const costs: SeoNodeResult['costs'] = [];
  let blockedAt: BudgetDecision | null = null;
  for (let index = 0; index < pages.length; index += 5) {
    const chunk = pages.slice(index, index + 5);
    const estimate = openaiEstimateUsd(chunk.length * 400, 500);
    const decision = await budgetFor(input, 'openai', estimate);
    if (!decision.allow) {
      blockedAt = decision;
      break;
    }
    const response = await input.http({
      url: 'https://api.openai.com/v1/chat/completions',
      method: 'POST',
      headers: { authorization: seoOpenAiAuthHeader(input.env), 'content-type': 'application/json' },
      body: JSON.stringify({
        model: SEO_MODEL_OPENAI,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: withZeroFabricationGuard(onpagePrompt(chunk, input.store)) }],
      }),
      timeoutMs: nodeTimeoutMs(input.config),
    });
    const spent = costFromUsage(undefined, estimate);
    costs.push({ provider: 'openai', costUsd: spent });
    if (response.status >= 400) {
      issues.push({ url: chunk[0].url, code: 'LLM_HTTP', severity: 'low', message: `http_${response.status}`, suggestion: '', source: 'llm', status: 'proposed' });
      continue;
    }
    const json = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    costs[costs.length - 1].costUsd = costFromUsage(json.usage, estimate);
    let parsed: { issues?: Array<Record<string, string>> };
    try { parsed = JSON.parse(json.choices?.[0]?.message?.content || ''); } catch {
      issues.push({ url: chunk[0].url, code: 'LLM_INVALID_JSON', severity: 'low', message: 'Không đọc được JSON', suggestion: '', source: 'llm', status: 'proposed' });
      continue;
    }
    for (const issue of parsed.issues || []) {
      issues.push({
        url: String(issue.url || chunk[0].url),
        code: String(issue.code || 'LLM'),
        severity: String(issue.severity || 'medium'),
        message: scrubFabricatedNumbers(String(issue.message || ''), chunk),
        suggestion: scrubFabricatedNumbers(String(issue.suggestion || ''), chunk),
        source: 'llm',
        status: 'proposed',
      });
    }
  }
  const grouped = new Map<string, Array<Record<string, string>>>();
  for (const issue of issues) {
    const list = grouped.get(issue.url) || [];
    list.push(issue);
    grouped.set(issue.url, list);
  }
  const outputPages = [...grouped.entries()].map(([url, pageIssues]) => ({ url, issues: pageIssues }));
  return {
    status: blockedAt ? 'waiting_budget' : 'ok',
    error: blockedAt && !blockedAt.allow ? blockedAt.reason : undefined,
    output: {
      issues,
      pages: outputPages,
      published: false,
      capReached: Boolean(blockedAt),
      provider: 'openai',
      reason: blockedAt && !blockedAt.allow ? blockedAt.reason : undefined,
      persist: {
        kind: 'onpage',
        issues: issues.map((issue) => ({
          url: issue.url,
          category: 'onpage',
          code: issue.code,
          severity: issue.severity,
          message: issue.message,
          suggestion: issue.suggestion || null,
          source: 'llm',
          status: 'proposed',
        })),
      },
      seo_approval_title: `On-page ${input.site!.domain}`,
    },
    costs,
  };
}

function onpagePrompt(pages: SeoWorkStore['pages'], store: SeoWorkStore): string {
  const keyword = store.rankKeywords?.[0]?.keyword || store.clusters?.[0]?.mainKeyword || store.seeds[0]?.keyword || '';
  const body = pages.map((page) => [page.url, page.title || '', page.metaDesc || '', page.h1 || '', keyword, (page.textExcerpt || page.excerpt || '').slice(0, 1200)].join('\n')).join('\n---\n');
  return [
    'Đánh giá on-page. Trả JSON {"issues":[{"url":"","code":"","severity":"medium","message":"","suggestion":""}]}.',
    'Năm tiêu chí: title/meta/H1 so với từ khoá và intent; thông tin riêng so với thông tin chung; câu trả lời trực tiếp; sự kiện kiểm chứng được; E-E-A-T.',
    'Không bịa nội dung trang. Không nói đã sửa trang.',
    body,
  ].join('\n');
}

async function runGeoOnsite(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const base = site.baseUrl.replace(/\/$/, '');
  const home = await siteGet(input, `${base}/`);
  if ('error' in home && home.status === 'error') return home;
  const robots = await siteGet(input, `${base}/robots.txt`);
  if ('error' in robots && robots.status === 'error') return robots;
  const llms = await siteGet(input, `${base}/llms.txt`);
  if ('error' in llms && llms.status === 'error') return llms;
  const homeRes = home as { status: number; headers: Record<string, string>; body: string };
  const robotsRes = robots as { status: number; body: string };
  const llmsRes = llms as { status: number; body: string };
  const scored = scoreGeoOnsite(base, homeRes.body || '', robotsRes.body || '', robotsRes.status, llmsRes.body || '', llmsRes.status, homeRes.headers?.['x-robots-tag']);
  return {
    status: 'ok',
    output: {
      score: scored.score,
      issues: scored.issues,
      checks: scored.checks,
      persist: {
        kind: 'geo_onsite',
        score: scored.score,
        pagesChecked: 1,
        summary: { checks: scored.checks },
        issues: scored.issues.map(toPersistIssue),
      },
      seo_approval_title: `GEO on-site ${site.domain}`,
    },
    costs: [],
  };
}

async function runKeywords(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const fresh = new Set((input.store.freshKeywords || []).map((item) => item.toLowerCase()));
  const seen = new Set<string>();
  const inputs: KeywordRow[] = [];
  for (const seed of input.store.seeds) {
    const key = seed.keyword.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    inputs.push({ keyword: seed.keyword, industry: seed.industry, impressions: seed.impressions, bestPage: seed.bestPage, brandNames: site.brandNames, domain: site.domain, baseUrl: site.baseUrl });
  }
  for (const query of input.store.gscQueries || []) {
    if (Number(query.impressions) < 5) continue;
    const key = query.query.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    inputs.push({ keyword: query.query, impressions: query.impressions, bestPage: query.page, brandNames: site.brandNames, domain: site.domain, baseUrl: site.baseUrl, source: 'gsc' });
  }
  const limited = inputs.slice(0, 1000);
  const missing = limited.filter((row) => !fresh.has(row.keyword.toLowerCase())).slice(0, 700);
  const keywords = missing.map((row) => row.keyword);
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  const metrics = new Map<string, { search_volume: number; keyword_difficulty?: number }>();
  let difficulty = new Map<string, number>();
  const costs: SeoNodeResult['costs'] = [];
  if (keywords.length) {
  const response = await input.http({
    url: 'https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live',
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify([{ keywords, location_code: 2704, language_code: 'vi' }]),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
  const json = readJson<{ cost?: number; tasks?: Array<{ cost?: number; result?: Array<{ keyword: string; search_volume: number; keyword_difficulty?: number }> }> }>(response.body);
  if (!json) return { status: 'error', error: 'dataforseo_invalid_json', output: {}, costs: [{ provider: 'dataforseo', costUsd: DATAFORSEO_USD_PER_TASK }] };
  for (const row of json.tasks?.[0]?.result || []) {
    metrics.set(row.keyword, row);
    metrics.set(row.keyword.toLowerCase(), row);
  }
  const volumeCost = Number(json.tasks?.[0]?.cost ?? json.cost ?? DATAFORSEO_USD_PER_TASK);
  costs.push({ provider: 'dataforseo', costUsd: volumeCost });
  let difficultyCost = 0;
  if (keywords.length) {
    const kdBudget = await budgetFor(input, 'dataforseo', DATAFORSEO_USD_PER_TASK);
    if (kdBudget.allow) {
      const kd = await input.http({
        url: 'https://api.dataforseo.com/v3/dataforseo_labs/google/bulk_keyword_difficulty/live',
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
        body: JSON.stringify([{ keywords, location_code: 2704, language_code: 'vi' }]),
        timeoutMs: nodeTimeoutMs(input.config),
      });
      if (kd.status < 400) {
        const kdJson = readJson<{ cost?: number; tasks?: Array<{ cost?: number; result?: Array<{ items?: Array<{ keyword: string; keyword_difficulty: number }> }> }> }>(kd.body);
        if (kdJson) {
          difficultyCost = Number(kdJson.tasks?.[0]?.cost ?? kdJson.cost ?? DATAFORSEO_USD_PER_TASK);
          const items = kdJson.tasks?.[0]?.result?.[0]?.items || kdJson.tasks?.[0]?.result || [];
          difficulty = new Map();
          for (const item of items as Array<{ keyword: string; keyword_difficulty: number }>) {
            if (!item.keyword) continue;
            difficulty.set(item.keyword, item.keyword_difficulty);
            difficulty.set(item.keyword.toLowerCase(), item.keyword_difficulty);
          }
        } else {
          difficultyCost = DATAFORSEO_USD_PER_TASK;
        }
      }
      costs.push({ provider: 'dataforseo', costUsd: difficultyCost });
    }
  }
  }
  const cached = new Map((input.store.cachedEmbeddings || []).map((row) => [row.refKey, row]));
  const embedByKeyword = new Map<string, number[]>();
  for (const keyword of keywords) {
    const hit = cached.get(keyword);
    if (hit?.embedding?.length) embedByKeyword.set(keyword, hit.embedding);
  }
  let method: 'embedding' | 'lexical' = embedByKeyword.size ? 'embedding' : 'lexical';
  const uncached = keywords.filter((keyword) => !embedByKeyword.has(keyword));
  if (uncached.length && providerConfigured(input.env, 'openai')) {
    const embedDecision = await budgetFor(input, 'openai', openaiEstimateUsd(uncached.length * 8, 0));
    if (!embedDecision.allow) {
      return { status: 'waiting_budget', error: embedDecision.reason, output: { provider: 'openai', reason: embedDecision.reason, tier: embedDecision.tier }, costs };
    }
    const embed = await input.http({
      url: 'https://api.openai.com/v1/embeddings',
      method: 'POST',
      headers: { authorization: seoOpenAiAuthHeader(input.env), 'content-type': 'application/json' },
      body: JSON.stringify({ model: SEO_MODEL_EMBEDDING, dimensions: SEO_EMBEDDING_DIMS, input: uncached }),
      timeoutMs: nodeTimeoutMs(input.config),
    });
    if (embed.status >= 400) return { status: 'error', error: `http_${embed.status}`, output: {}, costs };
    const embedJson = readJson<{ data?: Array<{ embedding: number[] }> }>(embed.body) || { data: [] };
    (embedJson.data || []).forEach((row, index) => { if (uncached[index]) embedByKeyword.set(uncached[index], row.embedding); });
    method = 'embedding';
    costs.push({ provider: 'openai', costUsd: openaiEstimateUsd(uncached.length * 8, 0) || 0.002 });
  }
  const pattern = site.urlPattern || '/{slug}';
  const cachedMetrics = new Map((input.store.cachedMetrics || []).map((row) => [row.keyword.toLowerCase(), row]));
  const fetched = new Set(keywords.map((keyword) => keyword.toLowerCase()));
  const rows: KeywordRow[] = limited.map((row) => {
    const freshMetric = metrics.get(row.keyword) || metrics.get(row.keyword.toLowerCase());
    const stored = cachedMetrics.get(row.keyword.toLowerCase());
    return {
      ...row,
      searchVolume: freshMetric?.search_volume ?? stored?.searchVolume ?? null,
      keywordDifficulty: difficulty.get(row.keyword) ?? difficulty.get(row.keyword.toLowerCase()) ?? freshMetric?.keyword_difficulty ?? stored?.keywordDifficulty ?? null,
      embedding: embedByKeyword.get(row.keyword) || null,
      brandNames: site.brandNames,
      domain: site.domain,
      baseUrl: site.baseUrl,
    };
  });
  const clusters = clusterKeywords(rows, { commercial: pattern, transactional: pattern, informational: '/blog/{slug}', brand: pattern });
  if (method === 'lexical') clusters.forEach((cluster) => { cluster.method = cluster.method; });
  const freshRows = rows.filter((row) => {
    const key = row.keyword.toLowerCase();
    if (!fetched.has(key)) return false;
    const metric = metrics.get(row.keyword) || metrics.get(key);
    return metric != null && metric.search_volume != null && Number.isFinite(Number(metric.search_volume));
  });
  return {
    status: 'ok',
    output: {
      clusters,
      method: clusters[0]?.method || method,
      persist: {
        kind: 'keywords',
        metrics: freshRows.map((row) => ({
          keyword: row.keyword,
          locationCode: 2704,
          languageCode: 'vi',
          searchVolume: row.searchVolume ?? null,
          keywordDifficulty: row.keywordDifficulty ?? null,
        })),
        embeddings: rows.filter((row) => fetched.has(row.keyword.toLowerCase()) && row.embedding && row.embedding.length && !cached.get(row.keyword)?.embedding?.length).map((row) => ({
          kind: 'keyword' as const,
          refKey: row.keyword,
          model: 'text-embedding-3-small',
          dims: row.embedding?.length || 256,
          embedding: row.embedding || [],
          contentHash: row.keyword,
        })),
        clusters: clusters.map((cluster) => ({
          clusterKey: cluster.clusterKey,
          label: cluster.label,
          intent: cluster.intent,
          mainKeyword: cluster.mainKeyword,
          keywordCount: cluster.keywordCount,
          keywords: cluster.keywords,
          totalVolume: cluster.totalVolume,
          targetUrl: cluster.targetUrl,
          action: cluster.action,
          priorityScore: cluster.priorityScore,
          method: cluster.method,
        })),
      },
      seo_approval_title: `Cụm từ khoá ${site.domain}`,
    },
    costs,
  };
}

async function runBrief(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const requested = input.config.cluster_id ? String(input.config.cluster_id) : '';
  const cluster = requested
    ? (input.store.clusters || []).find((item) => item.id === requested)
    : (input.store.clusters || [])[0];
  if (!cluster) {
    return { status: 'ok', output: { skipped: 'no_cluster', published: false }, costs: [] };
  }
  const keyword = cluster.mainKeyword;
  const pages = (input.store.knownPages.length ? input.store.knownPages : input.store.pages.map((page) => page.url)).slice(0, 60);
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  const serpBudget = await budgetFor(input, 'dataforseo', DATAFORSEO_USD_PER_TASK);
  if (!serpBudget.allow) return blocked(serpBudget, 'dataforseo');
  const serp = await input.http({
    url: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify([{ keyword, location_code: 2704, language_code: 'vi', device: 'desktop', depth: 10 }]),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (serp.status >= 400) return { status: 'error', error: `http_${serp.status}`, output: {}, costs: [] };
  const serpJson = readJson<{ cost?: number; tasks?: Array<{ cost?: number }> }>(serp.body);
  if (!serpJson) return { status: 'error', error: 'serp_invalid_json', output: {}, costs: [{ provider: 'dataforseo', costUsd: DATAFORSEO_USD_PER_TASK }] };
  const serpCost = Number(serpJson.tasks?.[0]?.cost ?? serpJson.cost ?? DATAFORSEO_USD_PER_TASK);
  const briefEstimate = openaiEstimateUsd(800, 600);
  const briefBudget = await budgetFor(input, 'openai', briefEstimate);
  if (!briefBudget.allow) {
    return { status: 'waiting_budget', error: briefBudget.reason, output: { provider: 'openai', reason: briefBudget.reason, tier: briefBudget.tier }, costs: [{ provider: 'dataforseo', costUsd: serpCost }] };
  }
  const serpSlice = JSON.stringify(serpJson).slice(0, 1500);
  const briefCall = await input.http({
    url: 'https://api.openai.com/v1/chat/completions',
    method: 'POST',
    headers: { authorization: seoOpenAiAuthHeader(input.env), 'content-type': 'application/json' },
    body: JSON.stringify({
      model: SEO_MODEL_OPENAI,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: withZeroFabricationGuard(`Viết JSON {"brief":{"title":"","meta":"","h1":"","outline":[],"faq":[],"entities":[],"internal_links":[],"gaps":[],"to_verify":[]}} cho "${keyword}". Trang thật: ${pages.join(', ')}. SERP: ${serpSlice}. Link nội bộ chỉ từ trang thật.`) }],
    }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (briefCall.status >= 400) return { status: 'error', error: `http_${briefCall.status}`, output: {}, costs: [{ provider: 'dataforseo', costUsd: serpCost }] };
  const briefJson = readJson<{ choices?: Array<{ message?: { content?: string } }> }>(briefCall.body);
  let briefRaw: Record<string, unknown>;
  try { briefRaw = JSON.parse(briefJson?.choices?.[0]?.message?.content || '') as Record<string, unknown>; }
  catch { return { status: 'error', error: 'brief_invalid_json', output: {}, costs: [{ provider: 'dataforseo', costUsd: serpCost }, { provider: 'openai', costUsd: briefEstimate }] }; }
  if (!briefRaw || typeof briefRaw !== 'object') {
    return { status: 'error', error: 'brief_invalid_json', output: {}, costs: [{ provider: 'dataforseo', costUsd: serpCost }, { provider: 'openai', costUsd: briefEstimate }] };
  }
  const draftEstimate = openaiEstimateUsd(800, 900);
  const draftBudget = await budgetFor(input, 'openai', draftEstimate);
  if (!draftBudget.allow) {
    return { status: 'waiting_budget', error: draftBudget.reason, output: { provider: 'openai', reason: draftBudget.reason, tier: draftBudget.tier }, costs: [{ provider: 'dataforseo', costUsd: serpCost }, { provider: 'openai', costUsd: briefEstimate }] };
  }
  const draftCall = await input.http({
    url: 'https://api.openai.com/v1/chat/completions',
    method: 'POST',
    headers: { authorization: seoOpenAiAuthHeader(input.env), 'content-type': 'application/json' },
    body: JSON.stringify({
      model: SEO_MODEL_OPENAI,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: withZeroFabricationGuard(`Viết JSON {"draft_md":""} cho "${keyword}" từ brief ${JSON.stringify(briefRaw)} và SERP ${serpSlice}. Trang thật: ${pages.join(', ')}. Đánh dấu [CẦN XÁC MINH] cho link ngoài danh sách. Không nói đã đăng.`) }],
    }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (draftCall.status >= 400) return { status: 'error', error: `http_${draftCall.status}`, output: {}, costs: [{ provider: 'dataforseo', costUsd: serpCost }, { provider: 'openai', costUsd: briefEstimate }] };
  const draftJson = readJson<{ choices?: Array<{ message?: { content?: string } }> }>(draftCall.body);
  let draftRaw: Record<string, unknown>;
  try { draftRaw = JSON.parse(draftJson?.choices?.[0]?.message?.content || '') as Record<string, unknown>; }
  catch { return { status: 'error', error: 'draft_invalid_json', output: {}, costs: [{ provider: 'dataforseo', costUsd: serpCost }, { provider: 'openai', costUsd: briefEstimate + draftEstimate }] }; }
  const merged = { ...briefRaw, ...draftRaw };
  const briefContext = { keyword, pages, serp: serpJson };
  if (typeof merged.draft_md === 'string') merged.draft_md = scrubFabricatedNumbers(merged.draft_md, briefContext);
  const draft = normalizeContentBrief({ targetKeyword: keyword, raw: merged, knownPages: pages, serpSnapshot: serpJson });
  return {
    status: 'ok',
    output: {
      ...draft,
      clusterId: cluster.id,
      published: false,
      persist: {
        kind: 'brief',
        clusterId: cluster.id,
        brief: draft.brief,
        draftMd: draft.draftMd,
        serpSummary: (draft.serpSnapshot && typeof draft.serpSnapshot === 'object') ? draft.serpSnapshot as Record<string, unknown> : { raw: draft.serpSnapshot ?? null },
      },
      seo_approval_title: `Brief: ${keyword}`,
      seo_approval_summary: 'Bản nháp cần xác minh. Không đăng.',
    },
    costs: [{ provider: 'dataforseo', costUsd: serpCost }, { provider: 'openai', costUsd: briefEstimate + draftEstimate }],
  };
}

function runSchema(input: ExecuteSeoInput): SeoNodeResult {
  const site = input.site!;
  const built = buildSchemaProposals({
    baseUrl: site.baseUrl,
    siteName: site.name || site.domain,
    brandNames: site.brandNames,
    codes: input.store.auditCodes,
    profile: input.store.entity,
  });
  return {
    status: 'ok',
    output: {
      proposals: built.proposals,
      notes: built.notes,
      published: false,
      persist: {
        kind: 'schema',
        proposals: built.proposals.map((proposal) => ({
          schemaType: proposal.schemaType,
          jsonld: proposal.jsonld,
          validation: proposal.validation as unknown as Record<string, unknown>,
          reason: { text: proposal.reason, codes: input.store.auditCodes },
        })),
      },
      seo_approval_title: `Schema ${site.domain}`,
    },
    costs: [],
  };
}

function runLinks(input: ExecuteSeoInput): SeoNodeResult {
  const suggestions = suggestInternalLinks(input.store.pages.map((page) => ({
    url: page.url,
    title: page.title,
    h1: page.h1,
    excerpt: page.excerpt || page.textExcerpt,
    inlinks: page.inlinks,
    isOrphan: page.isOrphan,
    embedding: page.embedding,
  })));
  return {
    status: 'ok',
    output: {
      suggestions,
      published: false,
      persist: {
        kind: 'links',
        suggestions: suggestions.map((item) => ({
          targetUrl: item.orphanUrl,
          sourceUrl: item.sourceUrl,
          anchorText: item.anchorText,
          relevance: item.similarity,
        })),
      },
      seo_approval_title: `Link nội bộ ${input.site!.domain}`,
      seo_approval_summary: `${suggestions.length} gợi ý`,
    },
    costs: [],
  };
}

async function runRanks(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const measured = new Set((input.store.measuredToday || []).map((item) => item.toLowerCase()));
  const RANK_SEED_CAP = 100;
  const tracked = (input.store.rankKeywords?.length ? input.store.rankKeywords : input.store.seeds.slice(0, RANK_SEED_CAP).map((seed) => ({
    id: seed.keyword,
    keyword: seed.keyword,
    targetUrl: null as string | null,
    device: 'desktop',
    depth: 30,
    locationCode: 2704,
    languageCode: 'vi',
  }))).filter((row) => !measured.has(row.keyword.toLowerCase()));
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  const depth100 = seoRankDepth100Enabled(input.env as NodeJS.ProcessEnv);
  const depth100Keywords = new Set((input.store.rankKeywords || []).slice(0, 20).map((row) => row.keyword));
  const previous = new Map(input.store.ranks.map((row) => [row.keyword, row.rank]));
  const rows: Array<Record<string, unknown>> = [];
  const costs: SeoNodeResult['costs'] = [];
  const day = saigonDay(input.now ?? new Date());
  for (let index = 0; index < tracked.length; index += 1) {
    const row = tracked[index];
    const depth = depth100 && depth100Keywords.has(row.keyword) ? 100 : (toIntOrNull(row.depth) ?? 30);
    const reserveUsd = depth >= 100 ? DATAFORSEO_USD_PER_DEPTH_100_TASK : DATAFORSEO_USD_PER_TASK;
    const decision = await budgetFor(input, 'dataforseo', reserveUsd);
    if (!decision.allow) {
      return { status: 'waiting_budget', error: decision.allow ? undefined : decision.reason, output: { provider: 'dataforseo', rows, persist: rankPersist(rows, day) }, costs };
    }
    if (index > 0) await pause(input, 1000);
    let response;
    try {
      response = await input.http({
        url: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
        body: JSON.stringify([{ keyword: row.keyword, location_code: toIntOrNull(row.locationCode) ?? 2704, language_code: row.languageCode, device: row.device, depth }]),
        timeoutMs: nodeTimeoutMs(input.config),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'seo_node_failed';
      if (isSerpBlockedError(message)) {
        return serpFallbackResult(message, tracked.map((item) => ({
          keyword: item.keyword,
          previous: previous.get(item.keyword) ?? null,
        })));
      }
      return { status: 'error', error: translateSeoJobError(message), output: { error_code: message, message_vi: translateSeoJobError(message) }, costs };
    }
    if (response.status >= 400) continue;
    const json = readJson<{ tasks?: Array<{ data?: { keyword?: string }; result?: Array<{ items?: Array<{ type?: string; rank_absolute?: number; url?: string }>; cost?: number }> }> }>(response.body);
    if (!json) {
      costs.push({ provider: 'dataforseo', costUsd: DATAFORSEO_USD_PER_TASK });
      continue;
    }
    const task = json.tasks?.[0];
    const items = task?.result?.[0]?.items || [];
    const organic = items.filter((item) => item.type === 'organic');
    const hit = organic.find((item) => hostMatchesBrand(String(item.url || ''), site.brandDomains.length ? site.brandDomains : [site.domain]));
    const cost = Number(task?.result?.[0]?.cost ?? DATAFORSEO_USD_PER_TASK);
    costs.push({ provider: 'dataforseo', costUsd: cost });
    rows.push({
      keyword: row.keyword,
      rank: sanitizeRankAbsolute(hit?.rank_absolute ?? null),
      url: hit?.url ?? null,
      previous: previous.get(row.keyword) ?? null,
      cost,
      device: row.device,
      targetMatch: hit?.url ? sameTarget(String(hit.url), row.targetUrl) : false,
      top10: organic.slice(0, 10).map((item) => item.url).filter(Boolean),
      serpFeatures: [...new Set(items.map((item) => item.type).filter(Boolean))],
      depthUsed: depth100 ? (depth100Keywords.has(row.keyword) ? 100 : (toIntOrNull(row.depth) ?? 30)) : null,
    });
  }
  const cost = costs.reduce((sum, row) => sum + row.costUsd, 0);
  return {
    status: 'ok',
    output: {
      rows,
      source: 'dataforseo',
      persist: rankPersist(rows, day),
      seo_approval_title: `Thứ hạng ${site.domain}`,
    },
    costs: cost ? [{ provider: 'dataforseo', costUsd: cost }] : [],
  };
}

function rankPersist(rows: Array<Record<string, unknown>>, day: string): SeoPersist {
  return {
    kind: 'ranks',
    rows: rows.map((row) => ({
      keyword: String(row.keyword || ''),
      checkDate: day,
      rankAbsolute: sanitizeRankAbsolute(row.rank),
      foundUrl: row.url == null ? null : String(row.url),
      costUsd: row.cost == null ? null : Number(row.cost),
      device: String(row.device || 'desktop'),
      targetMatch: row.targetMatch === true,
      top10: (row.top10 as string[]) || [],
      serpFeatures: (row.serpFeatures as string[]) || [],
      depthUsed: row.depthUsed == null ? null : Number(row.depthUsed),
    })),
  };
}

function saigonDay(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function hostMatchesBrand(url: string, domains: string[]): boolean {
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return false; }
  return domains.some((domain) => {
    const brand = domain.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase();
    return host === brand || host.endsWith(`.${brand}`);
  });
}

function sameTarget(found: string, target: string | null): boolean {
  if (!target) return false;
  const norm = (value: string) => {
    try {
      const url = new URL(value);
      return `${url.hostname.replace(/^www\./, '').toLowerCase()}${url.pathname.replace(/\/$/, '')}`;
    } catch { return value.toLowerCase(); }
  };
  return norm(found) === norm(target);
}

function runReport(input: ExecuteSeoInput): SeoNodeResult {
  const bounds = isoWeekBounds(previousSaigonIsoWeek(input.now ?? new Date()));
  const report = buildWeeklyReport({
    customerName: input.store.customerName || input.site?.domain || 'Khách hàng',
    domain: input.site?.domain || 'site',
    periodFrom: bounds.from,
    periodTo: bounds.to,
    issues: input.store.issues,
    ranks: input.store.ranks,
    geo: input.store.geo,
    proposalsPending: input.store.proposalsPending,
  });
  return { status: 'ok', output: { ...report, week: bounds.iso, seo_approval_title: report.title }, costs: [] };
}

function toPersistIssue(issue: AuditIssue): PersistIssue {
  return {
    url: issue.url || null,
    category: issue.category,
    code: issue.code,
    severity: issue.severity,
    message: issue.message,
    suggestion: issue.suggestion || null,
    source: issue.source || 'rule',
    status: 'open',
  };
}

function crawlPersist(
  base: string,
  pages: ParsedPage[],
  scored: { score: number; issues: AuditIssue[]; capped: boolean },
  extra: Record<string, unknown> & { contentStats?: Extract<SeoPersist, { kind: 'crawl' }>['contentStats'] } = {},
): SeoPersist {
  const inl: Record<string, number> = {};
  pages.forEach((page) => page.internalLinks.forEach((link) => {
    if (normUrl(link) !== normUrl(page.url)) inl[normUrl(link)] = (inl[normUrl(link)] || 0) + 1;
  }));
  const home = normUrl(base);
  const stored: PersistPage[] = pages.map((page) => {
    const inlinks = inl[normUrl(page.url)] || 0;
    return {
      url: page.url,
      statusCode: toIntOrNull(page.status),
      indexable: page.status === 200 && !page.noindex,
      canonical: page.canonical || null,
      title: page.title || null,
      metaDesc: page.metaDesc || null,
      h1: page.h1 || null,
      h1Count: toIntOrNull(page.h1Count),
      wordCount: toIntOrNull(page.wordCount),
      inlinks: toIntOrZero(inlinks),
      isOrphan: page.status === 200 && inlinks === 0 && normUrl(page.url) !== home,
      textExcerpt: page.textExcerpt || null,
      contentHash: page.contentHash || null,
      schemaTypes: page.schemaTypes || [],
      hreflang: page.hreflang || [],
      redirectTo: page.status >= 300 && page.status < 400 ? (page.location || null) : null,
      fetchError: page.fetchError || null,
    };
  });
  return {
    kind: 'crawl',
    pages: stored,
    https: stored.map((page) => ({ url: page.url, https: httpsFromCrawl(page.url, page.redirectTo), redirectTo: page.redirectTo })),
    ...(extra.contentStats ? { contentStats: extra.contentStats } : {}),
    score: scored.score,
    pagesChecked: pages.length,
    summary: { capped: scored.capped, ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'contentStats')) },
    issues: scored.issues.map(toPersistIssue),
  };
}

export function budgetFromCaps(input: {
  provider: BudgetProvider;
  costUsd: number;
  customerId: string | null;
  projectId: string | null;
  caps: BudgetCap[];
  spend: { global: BudgetSpend; customer: BudgetSpend | null; project: BudgetSpend | null };
}): BudgetDecision {
  return evaluateBudget(input);
}
