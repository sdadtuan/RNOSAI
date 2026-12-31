import { gscAccessToken } from './seo-gsc';
import { SeoHttp } from './seo-http';
import { SeoEnv } from './seo-providers';

export const GSC_INSPECT_DAILY_QUOTA = 2000;
export const GSC_INSPECT_PER_MINUTE = 600;

export interface UrlInspection {
  url: string;
  verdict: string | null;
  coverageState: string | null;
  indexingState: string | null;
  robotsTxtState: string | null;
  pageFetchState: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
  lastCrawlTime: string | null;
  crawledAs: string | null;
  sitemapUrls: string[];
  indexed: boolean;
}

export function isIndexedCoverage(verdict: string | null, coverageState: string | null): boolean {
  if ((verdict ?? '').toUpperCase() === 'PASS') return true;
  const coverage = (coverageState ?? '').toLowerCase();
  return coverage.includes('indexed') && !coverage.includes('not indexed');
}

export function parseUrlInspection(url: string, body: string): UrlInspection {
  const parsed = JSON.parse(body) as {
    inspectionResult?: {
      indexStatusResult?: Record<string, unknown>;
    };
  };
  const index = parsed.inspectionResult?.indexStatusResult ?? {};
  const sitemap = index.sitemap;
  const sitemapUrls = Array.isArray(sitemap) ? sitemap.map((item) => String(item)) : [];
  const verdict = index.verdict == null ? null : String(index.verdict);
  const coverageState = index.coverageState == null ? null : String(index.coverageState);
  return {
    url,
    verdict,
    coverageState,
    indexingState: index.indexingState == null ? null : String(index.indexingState),
    robotsTxtState: index.robotsTxtState == null ? null : String(index.robotsTxtState),
    pageFetchState: index.pageFetchState == null ? null : String(index.pageFetchState),
    googleCanonical: index.googleCanonical == null ? null : String(index.googleCanonical),
    userCanonical: index.userCanonical == null ? null : String(index.userCanonical),
    lastCrawlTime: index.lastCrawlTime == null ? null : String(index.lastCrawlTime),
    crawledAs: index.crawledAs == null ? null : String(index.crawledAs),
    sitemapUrls,
    indexed: isIndexedCoverage(verdict, coverageState),
  };
}

export async function inspectGscUrl(
  env: SeoEnv,
  http: SeoHttp,
  siteUrl: string,
  inspectionUrl: string,
  nowMs: number,
): Promise<UrlInspection> {
  const token = await gscAccessToken(env, http, nowMs);
  const response = await http({
    url: 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ inspectionUrl, siteUrl }),
    timeoutMs: 20000,
  });
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`gsc_inspect_http_${response.status}`);
  }
  if (response.status >= 400) throw new Error(`gsc_inspect_http_${response.status}`);
  return parseUrlInspection(inspectionUrl, response.body);
}

export interface InspectionJobState {
  urls: string[];
  nextIndex: number;
  usedOnQuotaDate: number;
  quotaDate: string | null;
  status: 'pending' | 'running' | 'paused_quota' | 'done' | 'error';
}

export interface InspectionRunResult {
  job: InspectionJobState;
  inspected: UrlInspection[];
  sourceStatus: 'ok' | 'vượt hạn mức' | 'lỗi nguồn';
  reason: string;
}

export const GSC_INSPECT_PACE_MS = Math.ceil(60_000 / GSC_INSPECT_PER_MINUTE);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Inspect from nextIndex. Stops at the daily quota and keeps the cursor for the next day. Does not re-inspect a URL already passed. */
export async function runInspectionBatch(input: {
  job: InspectionJobState;
  quotaDate: string;
  inspect: (url: string) => Promise<UrlInspection>;
  perRunLimit?: number;
  paceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  afterEach?: (job: InspectionJobState, row: UrlInspection) => Promise<void>;
}): Promise<InspectionRunResult> {
  const job: InspectionJobState = {
    ...input.job,
    urls: [...input.job.urls],
  };
  if (job.quotaDate !== input.quotaDate) {
    job.quotaDate = input.quotaDate;
    job.usedOnQuotaDate = 0;
  }
  const inspected: UrlInspection[] = [];
  const limit = input.perRunLimit ?? GSC_INSPECT_DAILY_QUOTA;
  const paceMs = input.paceMs ?? GSC_INSPECT_PACE_MS;
  const wait = input.sleep ?? sleep;
  job.status = 'running';
  while (job.nextIndex < job.urls.length && inspected.length < limit) {
    if (job.usedOnQuotaDate >= GSC_INSPECT_DAILY_QUOTA) {
      job.status = 'paused_quota';
      return { job, inspected, sourceStatus: 'vượt hạn mức', reason: 'Đã dùng 2.000 lượt URL Inspection trong ngày.' };
    }
    if (inspected.length > 0 && paceMs > 0) await wait(paceMs);
    const url = job.urls[job.nextIndex];
    let row: UrlInspection;
    try {
      row = await input.inspect(url);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'gsc_inspect_failed';
      job.status = 'error';
      return { job, inspected, sourceStatus: 'lỗi nguồn', reason: message };
    }
    inspected.push(row);
    job.nextIndex += 1;
    job.usedOnQuotaDate += 1;
    if (input.afterEach) await input.afterEach(job, row);
  }
  if (job.nextIndex >= job.urls.length) {
    job.status = 'done';
    return { job, inspected, sourceStatus: 'ok', reason: '' };
  }
  if (job.usedOnQuotaDate >= GSC_INSPECT_DAILY_QUOTA) {
    job.status = 'paused_quota';
    return { job, inspected, sourceStatus: 'vượt hạn mức', reason: 'Đã dùng 2.000 lượt URL Inspection trong ngày.' };
  }
  job.status = 'pending';
  return { job, inspected, sourceStatus: 'ok', reason: 'Còn URL chưa kiểm trong kỳ này.' };
}

export function summarizeInspections(rows: Array<{ url: string; indexed: boolean; coverageState: string | null; inspectedAt: string }>) {
  const latest = new Map<string, { indexed: boolean; coverageState: string | null; inspectedAt: string }>();
  for (const row of rows) {
    const prev = latest.get(row.url);
    if (!prev || row.inspectedAt > prev.inspectedAt) latest.set(row.url, row);
  }
  const values = [...latest.values()];
  const indexed = values.filter((row) => row.indexed).length;
  const notIndexed = values.length - indexed;
  const byReason: Record<string, number> = {};
  for (const row of values) {
    if (row.indexed) continue;
    const reason = row.coverageState || 'Chưa có coverage_state';
    byReason[reason] = (byReason[reason] ?? 0) + 1;
  }
  const reasonTotal = Object.values(byReason).reduce((sum, count) => sum + count, 0);
  return {
    inspected: values.length,
    indexed,
    notIndexed,
    indexRate: values.length ? indexed / values.length : null,
    byReason,
    reasonTotal,
  };
}
