import { SeoHttp } from './seo-http';
import { SEO_ENV_KEYS, SeoEnv } from './seo-providers';

export interface BacklinkSummary {
  backlinks: number | null;
  referringDomains: number | null;
  referringDomainsDofollow: number | null;
  dofollowRatio: number | null;
  domainRank: number | null;
  domainRankScale: string | null;
  costUsd: number | null;
  missing: boolean;
}

export function domainRankLabel(source: string): string {
  if (source === 'ahrefs_csv') return 'DR (Ahrefs, nhập CSV)';
  if (source === 'manual_csv') return 'Domain Rank (nhập CSV)';
  return 'Domain Rank (DataForSEO)';
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse a DataForSEO Backlinks summary payload. Missing fields stay null. Never invent zero. */
export function parseBacklinkSummary(body: string): BacklinkSummary {
  let json: {
    tasks?: Array<{
      result?: Array<Record<string, unknown>>;
      cost?: number;
    }>;
  };
  try {
    json = JSON.parse(body) as typeof json;
  } catch {
    return emptySummary();
  }
  const task = json.tasks?.[0];
  const result = task?.result?.[0];
  if (!result) return emptySummary();
  const referring = num(result.referring_domains);
  const nofollow = num(result.referring_domains_nofollow);
  const dofollow = referring != null && nofollow != null ? referring - nofollow : num(result.referring_domains_dofollow);
  const ratio = referring != null && referring > 0 && dofollow != null ? dofollow / referring : null;
  const rank = num(result.rank);
  return {
    backlinks: num(result.backlinks),
    referringDomains: referring,
    referringDomainsDofollow: dofollow,
    dofollowRatio: ratio,
    domainRank: rank,
    domainRankScale: rank == null ? null : String(result.rank_scale ?? 'dataforseo'),
    costUsd: num(task?.cost ?? result.cost),
    missing: num(result.backlinks) == null && referring == null && rank == null,
  };
}

function emptySummary(): BacklinkSummary {
  return {
    backlinks: null,
    referringDomains: null,
    referringDomainsDofollow: null,
    dofollowRatio: null,
    domainRank: null,
    domainRankScale: null,
    costUsd: null,
    missing: true,
  };
}

export async function fetchBacklinkSummary(input: {
  domain: string;
  env: SeoEnv;
  http: SeoHttp;
}): Promise<{ status: number; summary: BacklinkSummary; error?: string }> {
  const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
  const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
  if (!login || !password) return { status: 0, summary: emptySummary(), error: 'provider_not_configured' };
  const response = await input.http({
    url: 'https://api.dataforseo.com/v3/backlinks/summary/live',
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify([{ target: input.domain, include_subdomains: true }]),
    timeoutMs: 20000,
  });
  if (response.status >= 400) return { status: response.status, summary: emptySummary(), error: `http_${response.status}` };
  return { status: response.status, summary: parseBacklinkSummary(response.body) };
}
