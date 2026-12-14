import { createSign } from 'crypto';
import { Logger } from '@nestjs/common';
import { SeoEnv } from './seo-providers';
import { SeoHttp } from './seo-http';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const logger = new Logger('SeoGsc');

export interface GscServiceAccount {
  client_email: string;
  private_key: string;
}

export interface GscDateRange {
  start: string;
  end: string;
  queryStart: string;
}

interface CachedToken {
  email: string;
  token: string;
  expiresAtMs: number;
}

let cached: CachedToken | null = null;

export function resetGscTokenCache(): void {
  cached = null;
}

/** Calendar date in Asia/Saigon, YYYY-MM-DD. */
export function saigonDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Saigon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addIsoDays(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Search Console dates are closed through three days ago.
 * start..end is 35 days inclusive. queryStart..end is the last 7 of those days.
 */
export function gscDateRange(now: Date): GscDateRange {
  const end = addIsoDays(saigonDate(now), -3);
  return { start: addIsoDays(end, -34), end, queryStart: addIsoDays(end, -6) };
}

export function readGscServiceAccount(env: SeoEnv): GscServiceAccount | null {
  const raw = String(env['SEO_GSC_SERVICE_ACCOUNT_JSON'] ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { client_email?: unknown; private_key?: unknown };
    const clientEmail = String(parsed.client_email ?? '').trim();
    const privateKey = String(parsed.private_key ?? '');
    if (!clientEmail || !privateKey.includes('PRIVATE KEY')) return null;
    return { client_email: clientEmail, private_key: privateKey };
  } catch {
    return null;
  }
}

export function buildGscJwt(account: GscServiceAccount, nowMs: number): string {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    iss: account.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + 3600,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  signer.end();
  const signature = signer.sign(account.private_key).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

/** Exchanges a service-account JWT. Caches the token until five minutes before expiry. Never logs the key or the token. */
export async function gscAccessToken(env: SeoEnv, http: SeoHttp, nowMs: number): Promise<string> {
  const account = readGscServiceAccount(env);
  if (!account) throw new Error('gsc_service_account_missing');
  if (cached && cached.email === account.client_email && nowMs < cached.expiresAtMs - 5 * 60 * 1000) {
    return cached.token;
  }
  const assertion = buildGscJwt(account, nowMs);
  const response = await http({
    url: TOKEN_URL,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    timeoutMs: 20000,
  });
  if (response.status >= 400) {
    logger.warn(`gsc token exchange failed status=${response.status}`);
    throw new Error(`gsc_token_http_${response.status}`);
  }
  let parsed: { access_token?: string; expires_in?: number };
  try {
    parsed = JSON.parse(response.body) as { access_token?: string; expires_in?: number };
  } catch {
    logger.warn('gsc token exchange returned invalid json');
    throw new Error('gsc_token_invalid');
  }
  const token = String(parsed.access_token ?? '');
  if (!token) {
    logger.warn('gsc token exchange returned no access token');
    throw new Error('gsc_token_invalid');
  }
  const expiresIn = Number(parsed.expires_in ?? 3600);
  cached = {
    email: account.client_email,
    token,
    expiresAtMs: nowMs + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000,
  };
  logger.log('gsc token refreshed');
  return token;
}

export function enumerateDays(start: string, end: string): string[] {
  const days: string[] = [];
  let cursor = start;
  while (cursor <= end && days.length < 400) {
    days.push(cursor);
    cursor = addIsoDays(cursor, 1);
  }
  return days;
}

export function clickDropAlert(daily: Array<{ day: string; clicks: number }>, range: GscDateRange): { deltaPct: number; z: number; recentMean: number; baselineMean: number } | null {
  const baselineDays = enumerateDays(range.start, addIsoDays(range.queryStart, -1));
  const recentDays = enumerateDays(range.queryStart, range.end);
  const byDay = new Map(daily.map((row) => [row.day, row.clicks]));
  const baseline = baselineDays.map((day) => byDay.get(day) ?? 0);
  const recent = recentDays.map((day) => byDay.get(day) ?? 0);
  const baselineMean = mean(baseline);
  const recentMean = mean(recent);
  if (baselineMean < 5) return null;
  const deltaPct = ((recentMean - baselineMean) / baselineMean) * 100;
  const z = zScore(recentMean, baseline);
  if (deltaPct <= -30 || z <= -2) return { deltaPct, z, recentMean, baselineMean };
  return null;
}

export function cannibalizedQueries(rows: Array<{ query: string; page: string; impressions: number }>): string[] {
  const grouped = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const pages = grouped.get(row.query) ?? new Map<string, number>();
    pages.set(row.page, (pages.get(row.page) ?? 0) + row.impressions);
    grouped.set(row.query, pages);
  }
  const hits: Array<{ query: string; impressions: number }> = [];
  for (const [query, pages] of grouped) {
    const strong = [...pages.values()].filter((impressions) => impressions >= 10);
    if (strong.length >= 2) {
      hits.push({ query, impressions: [...pages.values()].reduce((sum, value) => sum + value, 0) });
    }
  }
  return hits.sort((a, b) => b.impressions - a.impressions).map((hit) => hit.query);
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function zScore(recentMean: number, baseline: number[]): number {
  const avg = mean(baseline);
  if (baseline.length < 2) return 0;
  const variance = baseline.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (baseline.length - 1);
  const sd = Math.sqrt(variance);
  if (sd < 1e-9) return 0;
  return (recentMean - avg) / sd;
}

function base64Url(value: string): string {
  return Buffer.from(value).toString('base64url');
}
