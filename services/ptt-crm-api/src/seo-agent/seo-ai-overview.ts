import { hostMatchesBrand } from './seo-nodes';
import { normalizeDomain } from './seo-competitor-profiles.service';
import { DATAFORSEO_USD_PER_AI_OVERVIEW_TASK } from './seo-pricing';
import { SEO_ENV_KEYS, SeoEnv } from './seo-providers';
import { SeoHttp } from './seo-http';

export const AI_OVERVIEW_LOCATION = 2704;
export const AI_OVERVIEW_LANGUAGE = 'vi';
export const AI_OVERVIEW_DEVICE = 'desktop';
export const AI_OVERVIEW_QUERY_CAP = 20;

export interface AiOverviewParse {
  hasAiOverview: boolean;
  text: string;
  citedUrls: string[];
  citedDomains: string[];
  costUsd: number | null;
}

export interface BrandMatchInput {
  text: string;
  citedUrls: string[];
  brandNames: string[];
  brandDomains: string[];
  competitors: Array<{ name: string; domain: string }>;
}

export function parseAiOverviewSerp(body: string): AiOverviewParse | null {
  let parsed: {
    cost?: number;
    tasks?: Array<{
      status_code?: number;
      cost?: number;
      result?: Array<{ items?: unknown[] }>;
    }>;
  };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    return null;
  }
  const task = parsed.tasks?.[0];
  if (!task || Number(task.status_code) !== 20000) return null;
  const result = task.result;
  if (!Array.isArray(result) || !result.length) return null;
  const items = result[0]?.items;
  if (!Array.isArray(items) || !items.length) return null;
  const blocks = items.filter((item) => item && typeof item === 'object' && String((item as { type?: unknown }).type) === 'ai_overview');
  if (!blocks.length) {
    return { hasAiOverview: false, text: '', citedUrls: [], citedDomains: [], costUsd: costOf(task?.cost ?? parsed.cost) };
  }
  const texts: string[] = [];
  const urls: string[] = [];
  for (const block of blocks) collectOverview(block, texts, urls);
  const citedUrls = unique(urls);
  return {
    hasAiOverview: true,
    text: texts.join('\n'),
    citedUrls,
    citedDomains: unique(citedUrls.map((url) => normalizeDomain(url)).filter(Boolean)),
    costUsd: costOf(task?.cost ?? parsed.cost),
  };
}

export function matchAiOverviewBrands(input: BrandMatchInput): {
  brandMentioned: boolean;
  brandCited: boolean;
  competitorsMentioned: string[];
} {
  const text = input.text.toLowerCase();
  const domains = input.brandDomains.map((domain) => normalizeDomain(domain)).filter(Boolean);
  const brandMentioned = input.brandNames.some((name) => name.trim() && text.includes(name.trim().toLowerCase()))
    || domains.some((domain) => text.includes(domain));
  const brandCited = input.citedUrls.some((url) => hostMatchesBrand(url, domains.length ? domains : input.brandDomains));
  const competitorsMentioned: string[] = [];
  for (const competitor of input.competitors) {
    const nameHit = competitor.name.trim() && text.includes(competitor.name.trim().toLowerCase());
    const domain = normalizeDomain(competitor.domain);
    const domainHit = Boolean(domain) && (text.includes(domain) || input.citedUrls.some((url) => hostMatchesBrand(url, [domain])));
    if (nameHit || domainHit) competitorsMentioned.push(competitor.name || domain);
  }
  return { brandMentioned, brandCited, competitorsMentioned };
}

export async function fetchAiOverviewSerp(
  env: SeoEnv,
  http: SeoHttp,
  query: string,
): Promise<{ status: number; body: string }> {
  const login = String(env[SEO_ENV_KEYS.dataforseoLogin] ?? '');
  const password = String(env[SEO_ENV_KEYS.dataforseoPassword] ?? '');
  const response = await http({
    url: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify([{
      keyword: query,
      location_code: AI_OVERVIEW_LOCATION,
      language_code: AI_OVERVIEW_LANGUAGE,
      device: AI_OVERVIEW_DEVICE,
      load_async_ai_overview: true,
    }]),
    timeoutMs: 20000,
  });
  return { status: response.status, body: response.body };
}

export function aiOverviewReserveUsd(): number {
  return DATAFORSEO_USD_PER_AI_OVERVIEW_TASK;
}

function collectOverview(node: unknown, texts: string[], urls: string[]): void {
  if (!node || typeof node !== 'object') return;
  const row = node as Record<string, unknown>;
  for (const key of ['text', 'markdown', 'title', 'snippet']) {
    if (typeof row[key] === 'string' && row[key]) texts.push(String(row[key]));
  }
  if (typeof row.url === 'string' && row.url) urls.push(row.url);
  for (const key of ['items', 'references', 'links']) {
    const nested = row[key];
    if (Array.isArray(nested)) {
      for (const child of nested) collectOverview(child, texts, urls);
    }
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function costOf(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
