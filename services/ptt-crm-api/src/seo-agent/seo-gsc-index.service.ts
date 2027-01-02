import { Injectable } from '@nestjs/common';
import { saigonDate } from './seo-gsc';
import { GSC_INSPECT_PACE_MS, inspectGscUrl, runInspectionBatch, summarizeInspections } from './seo-gsc-inspection';
import { listGscSitemaps } from './seo-gsc-sitemaps';
import { collectSitemapUrls } from './seo-sitemap-xml';
import { SeoGscIndexRepository } from './seo-gsc-index.repository';
import { SeoHttp } from './seo-http';
import { ictDate, parseMonth } from './seo-monthly-report.util';
import { seoGscIndexEnabled } from './seo-report-flags';
import { reportIndexRate } from './seo-report-index-rate';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoEnv } from './seo-providers';

export interface IndexingScreen {
  customerId: string;
  period: string;
  flagOn: boolean;
  sitemapUrlCount: number | null;
  sitemapUrlReason: string | null;
  submittedUrlCount: number | null;
  sitemapXmlUrlCount: number | null;
  inspectedUrlCount: number | null;
  indexedUrlCount: number | null;
  indexRate: number | null;
  reportIndexRate: number | null;
  reportIndexRateDisplay: string;
  reportIndexRateLabel: string | null;
  inspectionRatio: number | null;
  inspectionProgress: string | null;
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
    const sitemaps = await this.repo.latestSitemaps(customerId, month.toDate);
    const submitted = sitemaps.reduce<number | null>((sum, row) => {
      if (row.submittedUrls == null) return sum;
      return (sum ?? 0) + row.submittedUrls;
    }, null);
    const sitemapXml = await this.repo.latestSitemapUrls(customerId, month.toDate);
    const sitemapSet = new Set(sitemapXml.urls);
    const inSitemap = inspections.filter((row) => sitemapSet.has(row.url));
    const summary = summarizeInspections(inSitemap);
    const crawl = await this.repo.crawlUrlCount(customerId);
    const crawlCount = crawl.count;
    const approved = await this.approvedKnownUrls(customerId, period);
    const stored = (await this.inputs.listSourceStatus(customerId, period)).find((row) => row.source === 'gsc_url_inspection');
    const dailyMap = new Map<string, { inspected: number; indexed: number }>();
    for (const row of inSitemap) {
      const day = ictDate(row.inspectedAt);
      const current = dailyMap.get(day) ?? { inspected: 0, indexed: 0 };
      current.inspected += 1;
      if (row.indexed) current.indexed += 1;
      dailyMap.set(day, current);
    }
    const rows = inSitemap
      .filter((row) => !status || (status === 'indexed' ? row.indexed : !row.indexed))
      .map((row) => ({ url: row.url, coverageState: row.coverageState, indexed: row.indexed, inspectedAt: row.inspectedAt }));
    const missing = summary.inspected === 0;
    const xmlCount = sitemapXml.urls.length;
    const reportRate = reportIndexRate({
      indexed: missing ? null : summary.indexed,
      inspected: missing ? null : summary.inspected,
      sitemapXmlCount: xmlCount > 0 ? xmlCount : null,
      kpi11: submitted,
    });
    return {
      customerId,
      period,
      flagOn: true,
      sitemapUrlCount: submitted,
      sitemapUrlReason: submitted == null ? 'Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.' : null,
      submittedUrlCount: submitted,
      sitemapXmlUrlCount: xmlCount > 0 ? xmlCount : null,
      inspectedUrlCount: missing ? null : summary.inspected,
      indexedUrlCount: missing ? null : summary.indexed,
      indexRate: missing ? null : summary.indexRate,
      reportIndexRate: reportRate.rate,
      reportIndexRateDisplay: reportRate.display,
      reportIndexRateLabel: reportRate.label,
      inspectionRatio: missing || xmlCount <= 0 ? null : summary.inspected / xmlCount,
      inspectionProgress: xmlCount > 0 ? `đã kiểm ${missing ? 0 : summary.inspected}/${xmlCount} URL sitemap` : null,
      notIndexedByReason: summary.byReason,
      knownUrlCount: approved,
      knownUrlReason: approved == null ? 'Chưa có dữ liệu. Lý do: chưa nhập file Page indexing đã duyệt.' : null,
      sourceStatus: missing ? (stored?.status || 'chưa đồng bộ') : (stored?.status || 'ok'),
      sourceReason: missing ? (stored?.reason || 'Chưa có kết quả URL Inspection trong kỳ.') : (stored?.reason || ''),
      daily: [...dailyMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, value]) => ({ day, ...value })),
      rows,
      sitemapCompare: [
        { source: 'XML sitemap (WF01 crawl)', urlCount: crawlCount > 0 ? crawlCount : null, asOf: crawl.asOf },
        { source: 'Sitemap XML đã tải', urlCount: xmlCount > 0 ? xmlCount : null, asOf: sitemapXml.asOf },
        { source: 'Sitemaps API', urlCount: submitted, asOf: sitemaps[0]?.fetchedAt ?? null },
        { source: 'URL Inspection', urlCount: missing ? null : summary.inspected, asOf: inSitemap.at(-1)?.inspectedAt ?? null },
      ],
    };
  }

  /** Same numbers the monthly report uses for KPI 11 and KPI 12. Reads CRM only. */
  async reportKpis(customerId: string, period: string): Promise<{
    sitemapPages: number | null;
    indexedPages: number | null;
    sitemapReason: string | null;
    indexedReason: string | null;
  }> {
    const screen = await this.readForCustomer(customerId, period);
    return {
      sitemapPages: screen.sitemapUrlCount,
      indexedPages: screen.indexedUrlCount,
      sitemapReason: screen.flagOn ? screen.sitemapUrlReason : null,
      indexedReason: screen.flagOn && screen.indexedUrlCount == null
        ? `Chưa có dữ liệu. Lý do: ${screen.sourceReason || 'chưa đồng bộ URL Inspection'}.`
        : null,
    };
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
    const startUrl = site.sitemapUrl || `${site.baseUrl.replace(/\/$/, '')}/sitemap.xml`;
    let sitemapUrls: string[] = [];
    try {
      const collected = await collectSitemapUrls({ http: input.http, startUrl, baseUrl: site.baseUrl });
      await this.repo.replaceSitemapUrls(input.customerId, site.siteId, startUrl, collected.urls, now);
      sitemapUrls = collected.urls.map((row) => row.url);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'sitemap_xml_failed';
      await this.writeSource(input.customerId, input.period, 'lỗi nguồn', reason);
      return { status: 'lỗi nguồn', inspected: 0, reason };
    }
    if (!sitemapUrls.length) {
      await this.writeSource(input.customerId, input.period, 'chưa đồng bộ', 'Sitemap XML không có URL.');
      return { status: 'chưa đồng bộ', inspected: 0, reason: 'Sitemap XML không có URL.' };
    }
    let job = await this.repo.loadJob(site.siteId);
    const sameUrls = job && job.urls.length === sitemapUrls.length && job.urls.every((url, index) => url === sitemapUrls[index]);
    if (!job || job.period !== input.period || job.status === 'done' || !sameUrls) {
      job = {
        customerId: input.customerId,
        period: input.period,
        urls: sitemapUrls,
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
    sitemapUrlReason: status === 'tắt cờ' ? null : 'Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.',
    submittedUrlCount: null,
    sitemapXmlUrlCount: null,
    inspectedUrlCount: null,
    indexedUrlCount: null,
    indexRate: null,
    reportIndexRate: null,
    reportIndexRateDisplay: 'Chưa có dữ liệu. Lý do: chưa có kết quả URL Inspection trong kỳ.',
    reportIndexRateLabel: null,
    inspectionRatio: null,
    inspectionProgress: null,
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
