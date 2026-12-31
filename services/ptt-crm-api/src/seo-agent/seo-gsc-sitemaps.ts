import { gscAccessToken } from './seo-gsc';
import { SeoHttp } from './seo-http';
import { SeoEnv } from './seo-providers';

export interface SitemapContent {
  type?: string;
  submitted?: string | number;
}

export interface GscSitemap {
  path: string;
  lastSubmitted: string | null;
  lastDownloaded: string | null;
  isPending: boolean | null;
  isSitemapsIndex: boolean | null;
  errors: number | null;
  warnings: number | null;
  submittedUrls: number | null;
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Sum contents[].submitted. contents[].indexed is ignored; Google no longer supports it. */
export function submittedFromContents(contents: SitemapContent[] | undefined): number | null {
  if (!contents?.length) return null;
  let total = 0;
  let seen = false;
  for (const row of contents) {
    const submitted = num(row.submitted);
    if (submitted == null) continue;
    total += submitted;
    seen = true;
  }
  return seen ? total : null;
}

export function parseSitemapList(body: string): GscSitemap[] {
  const parsed = JSON.parse(body) as { sitemap?: Array<Record<string, unknown>> };
  return (parsed.sitemap ?? []).map((row) => ({
    path: String(row.path ?? ''),
    lastSubmitted: row.lastSubmitted ? String(row.lastSubmitted) : null,
    lastDownloaded: row.lastDownloaded ? String(row.lastDownloaded) : null,
    isPending: typeof row.isPending === 'boolean' ? row.isPending : null,
    isSitemapsIndex: typeof row.isSitemapsIndex === 'boolean' ? row.isSitemapsIndex : null,
    errors: num(row.errors),
    warnings: num(row.warnings),
    submittedUrls: submittedFromContents(row.contents as SitemapContent[] | undefined),
  }));
}

export async function listGscSitemaps(env: SeoEnv, http: SeoHttp, siteUrl: string, nowMs: number): Promise<GscSitemap[]> {
  const token = await gscAccessToken(env, http, nowMs);
  const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/sitemaps`;
  const response = await http({
    url: endpoint,
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    timeoutMs: 20000,
  });
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`gsc_sitemap_http_${response.status}`);
  }
  if (response.status >= 400) throw new Error(`gsc_sitemap_http_${response.status}`);
  return parseSitemapList(response.body);
}
