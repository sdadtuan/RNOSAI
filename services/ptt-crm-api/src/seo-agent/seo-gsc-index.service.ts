import { Injectable } from '@nestjs/common';
import { saigonDate } from './seo-gsc';
import { GSC_INSPECT_PACE_MS, inspectGscUrl, runInspectionBatch, summarizeInspections } from './seo-gsc-inspection';
import { listGscSitemaps } from './seo-gsc-sitemaps';
import { SeoGscIndexRepository } from './seo-gsc-index.repository';
import { SeoHttp } from './seo-http';
import { ictDate, parseMonth } from './seo-monthly-report.util';
import { seoGscIndexEnabled } from './seo-report-flags';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoEnv } from './seo-providers';

export interface IndexingScreen {
  customerId: string;
  period: string;
  flagOn: boolean;
  sitemapUrlCount: number | null;
  submittedUrlCount: number | null;
  inspectedUrlCount: number | null;
  indexedUrlCount: number | null;
  indexRate: number | null;
  inspectionRatio: number | null;
  notIndexedByReason: Record<string, number>;
  knownUrlCount: number | null;
  knownUrlReason: string | null;
  sourceStatus: string;
  sourceReason: string;
  daily: Array<{ day: string; inspected: number; indexed: number }>;
  rows: Array<{ url: string; coverageState: string | null; indexed: boolean; inspectedAt: string }>;
  sitemapCompare: Array<{ source: string; urlCount: number | null; asOf: string | null }>;
}

@Injectable()
export class SeoGscIndexService {
  constructor(
    private readonly repo: SeoGscIndexRepository,
    private readonly inputs: SeoReportInputsRepository,
  ) {}

  async readForCustomer(customerId: string, period: string, status?: string): Promise<IndexingScreen> {
    const month = parseMonth(period);
    if (!month) {
      return emptyScreen(customerId, period, 'kỳ không hợp lệ');
    }
    if (!seoGscIndexEnabled()) {
      return emptyScreen(customerId, period, 'tắt cờ', 'tắt cờ');
    }
    const inspections = await this.repo.inspectionsForPeriod(customerId, month.fromDate, month.toDate);
    const summary = summarizeInspections(inspections);
    const sitemaps = await this.repo.latestSitemaps(customerId, month.toDate);
    const submitted = sitemaps.reduce<number | null>((sum, row) => {
      if (row.submittedUrls == null) return sum;
      return (sum ?? 0) + row.submittedUrls;
    }, null);
    const crawl = await this.repo.crawlUrlCount(customerId);
    const crawlCount = crawl.count;
    const approved = await this.approvedKnownUrls(customerId, period);
    const stored = (await this.inputs.listSourceStatus(customerId, period)).find((row) => row.source === 'gsc_url_inspection');
    const dailyMap = new Map<string, { inspected: number; indexed: number }>();
    for (const row of inspections) {
      const day = ictDate(row.inspectedAt);
      const current = dailyMap.get(day) ?? { inspected: 0, indexed: 0 };
      current.inspected += 1;
      if (row.indexed) current.indexed += 1;
      dailyMap.set(day, current);
    }
    const rows = inspections
      .filter((row) => !status || (status === 'indexed' ? row.indexed : !row.indexed))
      .map((row) => ({ url: row.url, coverageState: row.coverageState, indexed: row.indexed, inspectedAt: row.inspectedAt }));
    const missing = summary.inspected === 0;
    const sitemapUrlCount = submitted ?? (crawlCount > 0 ? crawlCount : null);
    return {
      customerId,
      period,
      flagOn: true,
      sitemapUrlCount,
      submittedUrlCount: submitted,
      inspectedUrlCount: missing ? null : summary.inspected,
      indexedUrlCount: missing ? null : summary.indexed,
      indexRate: missing ? null : summary.indexRate,
      inspectionRatio: missing || crawlCount <= 0 ? null : summary.inspected / crawlCount,
      notIndexedByReason: summary.byReason,
      knownUrlCount: approved,
      knownUrlReason: approved == null ? 'Chưa có dữ liệu. Lý do: chưa nhập file Page indexing đã duyệt.' : null,
      sourceStatus: missing ? (stored?.status || 'chưa đồng bộ') : (stored?.status || 'ok'),
      sourceReason: missing ? (stored?.reason || 'Chưa có kết quả URL Inspection trong kỳ.') : (stored?.reason || ''),
      daily: [...dailyMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, value]) => ({ day, ...value })),
      rows,
      sitemapCompare: [
        { source: 'XML sitemap (WF01)', urlCount: crawlCount > 0 ? crawlCount : null, asOf: crawl.asOf },
        { source: 'Sitemaps API', urlCount: submitted, asOf: sitemaps[0]?.fetchedAt ?? null },
        { source: 'URL Inspection', urlCount: missing ? null : summary.inspected, asOf: inspections.at(-1)?.inspectedAt ?? null },
      ],
    };
  }

  /** Same numbers the monthly report uses for KPI 11 and KPI 12. Reads CRM only. */
  async reportKpis(customerId: string, period: string): Promise<{ sitemapPages: number | null; indexedPages: number | null }> {
    const screen = await this.readForCustomer(customerId, period);
    return { sitemapPages: screen.sitemapUrlCount, indexedPages: screen.indexedUrlCount };
  }

  async runJob(input: {
    customerId: string;
    period: string;
    env: SeoEnv;
    http: SeoHttp;
    now?: Date;
  }): Promise<{ status: string; inspected: number; reason: string }> {
    if (!seoGscIndexEnabled()) return { status: 'tắt cờ', inspected: 0, reason: 'SEO_GSC_INDEX_ENABLED đang tắt.' };
    const site = await this.repo.siteForCustomer(input.customerId);
    if (!site?.gscProperty) return { status: 'chưa đồng bộ', inspected: 0, reason: 'Site chưa có GSC property.' };
    const now = input.now ?? new Date();
    const quotaDate = saigonDate(now);
    try {
      const sitemaps = await listGscSitemaps(input.env, input.http, site.gscProperty, now.getTime());
      await this.repo.saveSitemaps(input.customerId, site.siteId, sitemaps, now);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'gsc_sitemap_failed';
      await this.writeSource(input.customerId, input.period, 'lỗi nguồn', reason);
      return { status: 'lỗi nguồn', inspected: 0, reason };
    }
    const crawled = await this.repo.sitemapUrlsFromCrawl(site.siteId);
    let job = await this.repo.loadJob(site.siteId);
    if (!job || job.period !== input.period || job.status === 'done') {
      job = {
        customerId: input.customerId,
        period: input.period,
        urls: crawled,
        nextIndex: 0,
        usedOnQuotaDate: 0,
        quotaDate,
        status: 'pending',
      };
    }
    const result = await runInspectionBatch({
      job,
      quotaDate,
      perRunLimit: 2000,
      paceMs: GSC_INSPECT_PACE_MS,
      inspect: (url) => inspectGscUrl(input.env, input.http, site.gscProperty as string, url, now.getTime()),
      afterEach: async (state, row) => {
        await this.repo.saveInspections(input.customerId, site.siteId, [row], now);
        await this.repo.saveJob(site.siteId, input.customerId, input.period, state);
      },
    });
    await this.repo.saveJob(site.siteId, input.customerId, input.period, result.job);
    await this.writeSource(input.customerId, input.period, result.sourceStatus, result.reason);
    return { status: result.sourceStatus, inspected: result.inspected.length, reason: result.reason };
  }

  private async writeSource(customerId: string, period: string, status: string, reason: string): Promise<void> {
    const allowed = new Set(['ok', 'chưa đồng bộ', 'chưa nhập', 'lỗi nguồn', 'vượt hạn mức', 'tắt cờ']);
    await this.inputs.upsertSourceStatus({
      customerId,
      period,
      source: 'gsc_url_inspection',
      status: allowed.has(status) ? status : 'lỗi nguồn',
      reason,
    });
  }

  private async approvedKnownUrls(customerId: string, period: string): Promise<number | null> {
    const rows = await this.inputs.listManualInputs({ customerId, period, inputType: 'gsc_page_indexing' });
    const approved = rows.find((row) => row.approval_status === 'approved');
    if (!approved) return null;
    const value = approved.value_json as { known_urls?: unknown };
    const count = Number(value?.known_urls);
    return Number.isFinite(count) ? count : null;
  }
}

function emptyScreen(customerId: string, period: string, reason: string, status = 'chưa đồng bộ'): IndexingScreen {
  return {
    customerId,
    period,
    flagOn: seoGscIndexEnabled(),
    sitemapUrlCount: null,
    submittedUrlCount: null,
    inspectedUrlCount: null,
    indexedUrlCount: null,
    indexRate: null,
    inspectionRatio: null,
    notIndexedByReason: {},
    knownUrlCount: null,
    knownUrlReason: `Chưa có dữ liệu. Lý do: ${reason}.`,
    sourceStatus: status,
    sourceReason: reason,
    daily: [],
    rows: [],
    sitemapCompare: [],
  };
}
