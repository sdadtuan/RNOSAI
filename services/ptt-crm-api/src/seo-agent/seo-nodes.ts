import { BudgetDecision, BudgetProvider, evaluateBudget, BudgetCap, BudgetSpend } from '../automation-engine/budget-guard.util';
import {
  isSitemapIndex,
  parsePage,
  robotsDisallowAll,
  scoreGeoOnsite,
  scoreTechnical,
  sitemapLocs,
} from './seo-audit.rules';
import { normalizeContentBrief } from './seo-brief.util';
import { clusterKeywords, KeywordRow } from './seo-cluster.util';
import { detectBrandMention } from './seo-geo.util';
import { sameSiteHost, SeoHttp } from './seo-http';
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
  competitors: Array<{ name: string; aliases?: string[]; domains?: string[] }>;
  ownerAuthorized: boolean;
  maxUrls: number;
  name?: string;
}

export interface SeoWorkStore {
  pages: Array<{ url: string; title?: string; h1?: string; excerpt?: string; inlinks: number; isOrphan: boolean; embedding?: number[] | null; textExcerpt?: string }>;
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
  budget: (provider: BudgetProvider, costUsd: number) => BudgetDecision;
  now?: Date;
}

function blocked(decision: BudgetDecision, provider: string): SeoNodeResult {
  const reason = decision.allow ? '' : decision.reason;
  const tier = decision.allow ? '' : decision.tier;
  return { status: 'waiting_budget', error: reason, output: { provider, reason, tier }, costs: [] };
}

function missing(provider: string): SeoNodeResult {
  return { status: 'provider_not_configured', error: 'provider_not_configured', output: { provider }, costs: [] };
}

function gate(input: ExecuteSeoInput): SeoNodeResult | null {
  const providers = requiredProviders(input.nodeType, input.config);
  for (const provider of providers) {
    const cost = Number(input.config.estimated_cost_usd ?? SEO_ESTIMATE_USD[provider] ?? 0);
    const decision = input.budget(provider, Number.isFinite(cost) ? cost : 0);
    if (!decision.allow) return blocked(decision, provider);
    if (!providerConfigured(input.env, provider)) return missing(provider);
  }
  return null;
}

async function siteGet(input: ExecuteSeoInput, url: string): Promise<{ status: number; headers: Record<string, string>; body: string } | SeoNodeResult> {
  if (!input.site || !sameSiteHost(url, input.site.baseUrl)) {
    return { status: 'error', error: 'crawl_host_denied', output: { url }, costs: [] };
  }
  return input.http({ url, method: 'GET', timeoutMs: nodeTimeoutMs(input.config), headers: { 'user-agent': 'PTT-SEO-Agent' } });
}

export async function executeSeoNode(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const denied = gate(input);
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
    return { status: 'error', error: 'not_implemented', output: {}, costs: [] };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : 'seo_node_failed', output: {}, costs: [] };
  }
}

async function runCrawl(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const base = site.baseUrl.replace(/\/$/, '');
  const robotsRes = await siteGet(input, `${base}/robots.txt`);
  if ('error' in robotsRes && robotsRes.status === 'error') return robotsRes;
  const robots = robotsRes as { status: number; body: string };
  const robotsTxt = robots.status === 200 ? robots.body : '';
  const blockedRobots = robotsDisallowAll(robotsTxt);
  if (blockedRobots && !site.ownerAuthorized) {
    const scored = scoreTechnical([], base, robotsTxt);
    return { status: 'ok', output: { score: scored.score, issues: scored.issues, pages: [], skipped: 'robots_disallow' }, costs: [] };
  }
  const sitemapUrl = site.sitemapUrl || `${base}/sitemap.xml`;
  const root = await siteGet(input, sitemapUrl);
  if ('error' in root && root.status === 'error') return root;
  const rootBody = (root as { body: string }).body || '';
  const childUrls = isSitemapIndex(rootBody) ? sitemapLocs(rootBody).slice(0, 50) : [sitemapUrl];
  const urls = new Set<string>();
  if (!isSitemapIndex(rootBody)) sitemapLocs(rootBody).forEach((url) => urls.add(url));
  for (const child of childUrls) {
    if (!isSitemapIndex(rootBody) && child === sitemapUrl) continue;
    const childRes = await siteGet(input, child);
    if ('error' in childRes && childRes.status === 'error') return childRes;
    if (!('body' in childRes)) continue;
    if (isSitemapIndex(childRes.body)) continue;
    sitemapLocs(childRes.body).forEach((url) => urls.add(url));
  }
  const pages = [];
  for (const url of [...urls].slice(0, site.maxUrls || 500)) {
    const pageRes = await siteGet(input, url);
    if ('error' in pageRes && pageRes.status === 'error') return pageRes;
    if (!('body' in pageRes)) continue;
    pages.push(parsePage(url, pageRes.status, pageRes.headers, pageRes.body, blockedRobots));
  }
  const scored = scoreTechnical(pages, base, robotsTxt);
  return {
    status: 'ok',
    output: {
      score: scored.score,
      capped: scored.capped,
      pages_checked: pages.length,
      issues: scored.issues,
      pages: pages.map((page) => ({ url: page.url, status: page.status, title: page.title, canonical: page.canonical, noindex: page.noindex, wordCount: page.wordCount })),
      seo_approval_title: `Audit kỹ thuật ${site.domain}`,
      seo_approval_summary: `${scored.issues.length} vấn đề, điểm ${scored.score}`,
    },
    costs: [],
  };
}

async function runPagespeed(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const key = String(input.env[SEO_ENV_KEYS.pagespeed] || '');
  const target = encodeURIComponent(input.store.knownPages[0] || site.baseUrl);
  const response = await input.http({
    url: `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${target}&strategy=mobile&key=${encodeURIComponent(key)}`,
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
  const json = JSON.parse(response.body) as { lighthouseResult?: { categories?: { performance?: { score?: number } }; audits?: Record<string, { numericValue?: number }> } };
  const perf = json.lighthouseResult?.categories?.performance?.score;
  const audits = json.lighthouseResult?.audits || {};
  return {
    status: 'ok',
    output: {
      perf_score: perf == null ? null : Math.round(perf * 1000) / 10,
      lcp_ms: audits['largest-contentful-paint']?.numericValue ?? null,
      cls: audits['cumulative-layout-shift']?.numericValue ?? null,
      inp_ms: audits['interaction-to-next-paint']?.numericValue ?? null,
      seo_approval_title: `CWV ${site.domain}`,
    },
    costs: [{ provider: 'pagespeed', costUsd: 0 }],
  };
}

async function runGsc(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  if (!site.gscProperty) return { status: 'error', error: 'gsc_property_missing', output: {}, costs: [] };
  const token = String(input.env[SEO_ENV_KEYS.gsc] || '');
  const response = await input.http({
    url: `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site.gscProperty)}/searchAnalytics/query`,
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ startDate: '2000-01-01', endDate: '2000-01-07', dimensions: ['query', 'page'], rowLimit: 100 }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
  const json = JSON.parse(response.body) as { rows?: Array<{ keys: string[]; clicks: number; impressions: number; ctr: number; position: number }> };
  const rows = json.rows || [];
  return {
    status: 'ok',
    output: { rows: rows.length, sample: rows.slice(0, 20), seo_approval_title: `GSC ${site.domain}` },
    costs: [{ provider: 'gsc', costUsd: 0 }],
  };
}

async function runGeo(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const engines = requiredProviders(input.nodeType, input.config);
  const prompts = input.store.prompts.slice(0, 80);
  const results = [];
  const costs: SeoNodeResult['costs'] = [];
  for (const prompt of prompts) {
    for (const engine of engines) {
      const answer = await askEngine(input, engine, prompt.promptText);
      if (typeof answer !== 'string') return answer;
      const hit = detectBrandMention({
        answer,
        brandNames: site.brandNames,
        brandDomains: site.brandDomains,
        competitors: site.competitors,
        citations: extractUrls(answer),
      });
      results.push({ promptId: prompt.id, engine, ...hit });
      costs.push({ provider: engine, costUsd: SEO_ESTIMATE_USD[engine] || 0 });
    }
  }
  return {
    status: 'ok',
    output: { results, seo_approval_title: `GEO ${site.domain}`, seo_approval_summary: `${results.length} câu trả lời` },
    costs,
  };
}

function extractUrls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s)]+/g)].map((match) => match[0]);
}

async function askEngine(input: ExecuteSeoInput, engine: BudgetProvider, prompt: string): Promise<string | SeoNodeResult> {
  const timeoutMs = nodeTimeoutMs(input.config);
  if (engine === 'openai') {
    const response = await input.http({
      url: 'https://api.openai.com/v1/chat/completions',
      method: 'POST',
      headers: { authorization: `Bearer ${input.env[SEO_ENV_KEYS.openai]}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }] }),
      timeoutMs,
    });
    if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: { provider: engine }, costs: [] };
    const json = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }> };
    return json.choices?.[0]?.message?.content || '';
  }
  if (engine === 'gemini') {
    const key = encodeURIComponent(String(input.env[SEO_ENV_KEYS.gemini] || ''));
    const response = await input.http({
      url: `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${key}`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      timeoutMs,
    });
    if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: { provider: engine }, costs: [] };
    const json = JSON.parse(response.body) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return json.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }
  const response = await input.http({
    url: 'https://api.perplexity.ai/chat/completions',
    method: 'POST',
    headers: { authorization: `Bearer ${input.env[SEO_ENV_KEYS.perplexity]}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'sonar', messages: [{ role: 'user', content: prompt }] }),
    timeoutMs,
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: { provider: engine }, costs: [] };
  const json = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }> };
  return json.choices?.[0]?.message?.content || '';
}

async function runOnpage(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const page = input.store.pages[0];
  const response = await input.http({
    url: 'https://api.openai.com/v1/chat/completions',
    method: 'POST',
    headers: { authorization: `Bearer ${input.env[SEO_ENV_KEYS.openai]}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: `Trả JSON {"issues":[{"code":"","severity":"medium","message":"","suggestion":""}]} cho trang ${page?.url || input.site!.baseUrl}. Không bảo đã sửa trang.` }],
    }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
  const json = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }> };
  const text = json.choices?.[0]?.message?.content || '';
  let parsed: { issues?: Array<Record<string, string>> };
  try { parsed = JSON.parse(text); } catch { return { status: 'error', error: 'llm_invalid_json', output: {}, costs: [{ provider: 'openai', costUsd: 0.02 }] }; }
  const issues = (parsed.issues || []).map((issue) => ({ ...issue, source: 'llm', status: 'proposed' }));
  return {
    status: 'ok',
    output: { issues, published: false, seo_approval_title: `On-page ${input.site!.domain}` },
    costs: [{ provider: 'openai', costUsd: 0.02 }],
  };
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
    output: { score: scored.score, issues: scored.issues, checks: scored.checks, seo_approval_title: `GEO on-site ${site.domain}` },
    costs: [],
  };
}

async function runKeywords(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const keywords = input.store.seeds.map((seed) => seed.keyword).slice(0, 200);
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  const response = await input.http({
    url: 'https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live',
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify([{ keywords, location_code: 2704, language_code: 'vi' }]),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
  const json = JSON.parse(response.body) as { tasks?: Array<{ result?: Array<{ keyword: string; search_volume: number; keyword_difficulty?: number }> }> };
  const metrics = new Map((json.tasks?.[0]?.result || []).map((row) => [row.keyword, row]));
  let embeddings: number[][] = [];
  let method: 'embedding' | 'lexical' = 'lexical';
  const costs: SeoNodeResult['costs'] = [{ provider: 'dataforseo', costUsd: 0.01 }];
  if (providerConfigured(input.env, 'openai')) {
    const embedDecision = input.budget('openai', 0.002);
    if (!embedDecision.allow) return blocked(embedDecision, 'openai');
    const embed = await input.http({
      url: 'https://api.openai.com/v1/embeddings',
      method: 'POST',
      headers: { authorization: `Bearer ${input.env[SEO_ENV_KEYS.openai]}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-3-small', dimensions: 256, input: keywords }),
      timeoutMs: nodeTimeoutMs(input.config),
    });
    if (embed.status >= 400) return { status: 'error', error: `http_${embed.status}`, output: {}, costs };
    const embedJson = JSON.parse(embed.body) as { data?: Array<{ embedding: number[] }> };
    embeddings = (embedJson.data || []).map((row) => row.embedding);
    method = 'embedding';
    costs.push({ provider: 'openai', costUsd: 0.002 });
  }
  const rows: KeywordRow[] = input.store.seeds.map((seed, index) => ({
    keyword: seed.keyword,
    industry: seed.industry,
    impressions: seed.impressions,
    bestPage: seed.bestPage,
    searchVolume: metrics.get(seed.keyword)?.search_volume ?? null,
    keywordDifficulty: metrics.get(seed.keyword)?.keyword_difficulty ?? null,
    embedding: embeddings[index] || null,
    brandNames: site.brandNames,
    domain: site.domain,
    baseUrl: site.baseUrl,
  }));
  const clusters = clusterKeywords(rows);
  if (method === 'lexical') clusters.forEach((cluster) => { cluster.method = cluster.method; });
  return {
    status: 'ok',
    output: { clusters, method: clusters[0]?.method || method, seo_approval_title: `Cụm từ khoá ${site.domain}` },
    costs,
  };
}

async function runBrief(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const keyword = input.store.seeds[0]?.keyword || site.domain;
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  const serp = await input.http({
    url: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify([{ keyword, location_code: 2704, language_code: 'vi', device: 'desktop', depth: 10 }]),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (serp.status >= 400) return { status: 'error', error: `http_${serp.status}`, output: {}, costs: [] };
  const serpJson = JSON.parse(serp.body);
  const llm = await input.http({
    url: 'https://api.openai.com/v1/chat/completions',
    method: 'POST',
    headers: { authorization: `Bearer ${input.env[SEO_ENV_KEYS.openai]}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{
        role: 'user',
        content: `Viết JSON {"brief":{"outline":[],"faq":[],"entities":[],"internal_links":[]},"draft_md":""} cho từ khoá "${keyword}". Link nội bộ chỉ lấy từ danh sách trang. Đánh dấu [CẦN XÁC MINH]. Không nói đã đăng.`,
      }],
    }),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (llm.status >= 400) return { status: 'error', error: `http_${llm.status}`, output: {}, costs: [{ provider: 'dataforseo', costUsd: 0.01 }] };
  const llmJson = JSON.parse(llm.body) as { choices?: Array<{ message?: { content?: string } }> };
  let raw: unknown;
  try { raw = JSON.parse(llmJson.choices?.[0]?.message?.content || ''); } catch {
    return { status: 'error', error: 'llm_invalid_json', output: {}, costs: [{ provider: 'dataforseo', costUsd: 0.01 }, { provider: 'openai', costUsd: 0.04 }] };
  }
  const draft = normalizeContentBrief({ targetKeyword: keyword, raw, knownPages: input.store.knownPages, serpSnapshot: serpJson });
  return {
    status: 'ok',
    output: { ...draft, published: false, seo_approval_title: `Brief: ${keyword}`, seo_approval_summary: 'Bản nháp cần xác minh. Không đăng.' },
    costs: [{ provider: 'dataforseo', costUsd: 0.01 }, { provider: 'openai', costUsd: 0.04 }],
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
    output: { proposals: built.proposals, notes: built.notes, published: false, seo_approval_title: `Schema ${site.domain}` },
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
    output: { suggestions, published: false, seo_approval_title: `Link nội bộ ${input.site!.domain}`, seo_approval_summary: `${suggestions.length} gợi ý` },
    costs: [],
  };
}

async function runRanks(input: ExecuteSeoInput): Promise<SeoNodeResult> {
  const site = input.site!;
  const keywords = input.store.seeds.map((seed) => seed.keyword).slice(0, 50);
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  const response = await input.http({
    url: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify(keywords.map((keyword) => ({ keyword, location_code: 2704, language_code: 'vi', device: 'desktop', depth: 30 }))),
    timeoutMs: nodeTimeoutMs(input.config),
  });
  if (response.status >= 400) return { status: 'error', error: `http_${response.status}`, output: {}, costs: [] };
  const json = JSON.parse(response.body) as { tasks?: Array<{ data?: { keyword?: string }; result?: Array<{ items?: Array<{ type?: string; rank_absolute?: number; url?: string }>; cost?: number }> }> };
  const host = site.domain.replace(/^www\./, '');
  const rows = (json.tasks || []).map((task) => {
    const items = task.result?.[0]?.items || [];
    const hit = items.find((item) => item.type === 'organic' && String(item.url || '').includes(host));
    return { keyword: task.data?.keyword, rank: hit?.rank_absolute ?? null, url: hit?.url ?? null, cost: task.result?.[0]?.cost ?? null };
  });
  const cost = rows.reduce((sum, row) => sum + (Number(row.cost) || 0), 0) || 0.02;
  return {
    status: 'ok',
    output: { rows, source: 'dataforseo', seo_approval_title: `Thứ hạng ${site.domain}` },
    costs: [{ provider: 'dataforseo', costUsd: cost }],
  };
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
