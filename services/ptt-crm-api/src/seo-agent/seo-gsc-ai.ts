import { gscAccessToken } from './seo-gsc';
import { SeoHttp } from './seo-http';
import { SeoEnv } from './seo-providers';

/** Generative AI Search Console rows start on this calendar date. */
export const GSC_AI_AVAILABLE_FROM = '2026-05-18';

export interface GscAiRow {
  day: string;
  page: string | null;
  clicks: number | null;
  impressions: number | null;
  ctr: number | null;
}

export function gscAiPeriodBeforeAvailability(periodEnd: string): boolean {
  return periodEnd < GSC_AI_AVAILABLE_FROM;
}

export function gscAiQueryStart(periodStart: string): string {
  return periodStart < GSC_AI_AVAILABLE_FROM ? GSC_AI_AVAILABLE_FROM : periodStart;
}

export function parseGscAiRows(body: string, withPage: boolean): GscAiRow[] | null {
  let parsed: { rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number; ctr?: number }> };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    return null;
  }
  const rows = parsed.rows ?? [];
  const out: GscAiRow[] = [];
  for (const row of rows) {
    const day = String(row.keys?.[0] ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const page = withPage ? String(row.keys?.[1] ?? '') : null;
    if (withPage && !page) continue;
    out.push({
      day,
      page,
      clicks: numberOrNull(row.clicks),
      impressions: numberOrNull(row.impressions),
      ctr: numberOrNull(row.ctr),
    });
  }
  return out;
}

export async function queryGscAi(
  env: SeoEnv,
  http: SeoHttp,
  siteUrl: string,
  startDate: string,
  endDate: string,
  dimensions: ['date'] | ['date', 'page'],
  nowMs: number,
): Promise<{ status: number; rows: GscAiRow[] | null; error: string | null }> {
  const token = await gscAccessToken(env, http, nowMs);
  const response = await http({
    url: `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      startDate,
      endDate,
      dimensions,
      rowLimit: 25000,
      scope: 'generativeAi',
    }),
    timeoutMs: 20000,
  });
  if (response.status >= 400) {
    return { status: response.status, rows: null, error: `http_${response.status}` };
  }
  const rows = parseGscAiRows(response.body, dimensions.length === 2);
  if (!rows) return { status: response.status, rows: null, error: 'gsc_ai_invalid_json' };
  return { status: response.status, rows, error: null };
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
