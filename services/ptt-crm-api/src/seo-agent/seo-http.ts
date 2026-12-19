import { Logger } from '@nestjs/common';

const httpLogger = new Logger('SeoHttp');

const PAID_HOSTS = new Set([
  'api.openai.com',
  'generativelanguage.googleapis.com',
  'api.perplexity.ai',
  'api.dataforseo.com',
  'www.googleapis.com',
  'searchconsole.googleapis.com',
  'oauth2.googleapis.com',
]);

const BLOCKED_HOST_MARKERS = ['shopee.', 'lazada.', 'tiktok.com', 'tiki.vn', 'google.com', 'google.com.vn'];

export function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
}

/** Google web search hosts: google.com, www.google.com, google.com.vn, google.co.uk, google.de. Never the *.googleapis.com API hosts. */
const GOOGLE_WEB_HOST = /^(?:[a-z0-9-]+\.)?google\.(?:com?|[a-z]{2,3})(?:\.[a-z]{2})?$/;

function isGoogleWebSearch(host: string, pathname: string): boolean {
  if (!GOOGLE_WEB_HOST.test(host)) return false;
  const path = pathname.toLowerCase();
  return path === '/search' || path.startsWith('/search/');
}

export function assertPaidUrl(url: string): void {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  // Allow-listed API hosts are never treated as SERP scraping, whatever the path
  // (e.g. searchconsole.googleapis.com/.../searchAnalytics/query).
  if (PAID_HOSTS.has(host)) return;
  if (isGoogleWebSearch(host, parsed.pathname)) {
    throw new Error('serp_scrape_denied');
  }
  throw new Error('provider_host_denied');
}

export function assertNotMarketplace(url: string): void {
  const host = new URL(url).hostname.toLowerCase();
  if (BLOCKED_HOST_MARKERS.some((marker) => host === marker.replace(/\.$/, '') || host.endsWith(marker) || host.includes(marker))) {
    if (PAID_HOSTS.has(host)) return;
    throw new Error('marketplace_or_serp_denied');
  }
}

export function sameSiteHost(url: string, baseUrl: string): boolean {
  try {
    const site = hostOf(baseUrl);
    const target = hostOf(url);
    return target === site || target.endsWith(`.${site}`);
  } catch {
    return false;
  }
}

export interface SeoHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface SeoHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** manual records a 3xx and does not follow Location. */
  redirect?: 'manual' | 'follow';
}

export type SeoHttp = (req: SeoHttpRequest) => Promise<SeoHttpResponse>;

/** Strips query secrets so a Gemini or PageSpeed key cannot land in a log line. */
export function redactSecrets(value: string): string {
  return value
    .replace(/(^|[?&#\s])((?:key|token|access_token|api_key|apiKey)=)[^&#\s]+/gi, '$1$2redacted')
    .replace(/x-goog-api-key['":\s=]+[^\s'",}]+/gi, 'x-goog-api-key redacted')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-redacted')
    .replace(/\bBearer\s+\S+/gi, 'Bearer redacted');
}

export function redactUrl(url: string): string {
  return redactSecrets(url);
}

export function isPaidHost(url: string): boolean {
  return PAID_HOSTS.has(new URL(url).hostname.toLowerCase());
}

async function readResponse(response: Response): Promise<SeoHttpResponse> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return { status: response.status, headers, body: await response.text() };
}

export async function paidHttp(req: SeoHttpRequest): Promise<SeoHttpResponse> {
  assertPaidUrl(req.url);
  return fetchLogged(req);
}

/** Paid hosts go to the allowlist. Crawl stays on the caller-checked site host. */
export async function dispatchSeoHttp(req: SeoHttpRequest): Promise<SeoHttpResponse> {
  if (isPaidHost(req.url)) return paidHttp(req);
  assertNotMarketplace(req.url);
  return fetchLogged(req);
}

async function fetchLogged(req: SeoHttpRequest): Promise<SeoHttpResponse> {
  try {
    const response = await fetch(req.url, {
      method: req.method ?? 'GET',
      headers: req.headers,
      body: req.body,
      redirect: req.redirect ?? 'follow',
      signal: AbortSignal.timeout(req.timeoutMs),
    });
    return readResponse(response);
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : 'fetch_failed');
    httpLogger.warn(`seo http failed ${redactUrl(req.url)} ${message}`);
    throw new Error(message);
  }
}
