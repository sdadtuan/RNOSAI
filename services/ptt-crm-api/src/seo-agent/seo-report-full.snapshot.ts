import { ContentPeriodReport } from './seo-content-period';
import { Ga4Report } from './seo-ga4-report';
import { IndexingScreen } from './seo-gsc-index.service';
import { MonthlySnapshot } from './seo-monthly-report.types';
import { pdfHealth } from './seo-report-pdf';
import { reportIndexRate } from './seo-report-index-rate';
import { seoReportMonthPeriod } from './seo-report-period';
import { findUnverifiedNumbers } from './seo-monthly-report.util';
import { snapshotNumberKeys } from './seo-report-full.figures';
import {
  FULL_REPORT_SCHEMA_VERSION,
  FullReportSnapshot,
  ReportValue,
  SnapshotSource,
  missingDisplay,
} from './seo-report-full.types';

export interface SnapshotReaderBag {
  customerId: string;
  customerName: string | null;
  period: string;
  closedAt: string;
  monthly: MonthlySnapshot | null;
  monthlyReason: string | null;
  indexing: IndexingScreen | null;
  indexingReason: string | null;
  ga4: Ga4Report | null;
  content: ContentPeriodReport | null;
  manuals: Array<{ id: string; input_type: string; approval_status: string; entered_by: string; entered_at: string }> | null;
  manualsReason: string | null;
  profiles: unknown;
  profilesReason: string | null;
  backlinks: unknown;
  backlinksReason: string | null;
  metrics: unknown;
  metricsReason: string | null;
  mapping: unknown;
  mappingReason: string | null;
  trends: unknown;
  trendsReason: string | null;
  depth: unknown;
  depthReason: string | null;
  ai: unknown;
  aiReason: string | null;
  narrativeText: string | null;
  narrativeApproved: boolean;
  narrativeUnverified: string[];
  acceptance: FullReportSnapshot['acceptance'];
}

const HEALTH_WEIGHTS = { existing: 0.7, content: 0.3 };

export function assembleFullSnapshot(bag: SnapshotReaderBag): FullReportSnapshot {
  const bounds = seoReportMonthPeriod(bag.period);
  if (!bounds) throw new Error('invalid_period');
  const range = `${bounds.periodStart}/${bounds.periodEnd}`;
  const sources: SnapshotSource[] = [
    source('monthly', 'MH01', '/seo/agent/reports/monthly', 'seo_agent_gsc_daily', bag.period, range, bag.monthly, bag.monthlyReason),
    source('indexing', 'MH04', '/seo/technical?tab=indexing', 'seo_gsc_url_inspections', bag.period, indexingRange(bag.indexing, range), bag.indexing, bag.indexingReason),
    source('ga4', 'MH05', '/seo/reports', 'seo_ga4_channel_daily', bag.period, range, bag.ga4, bag.ga4?.reason ?? null),
    source('content', 'MH06', '/seo/content', 'seo_content_period_plans', bag.period, range, bag.content, contentSourceReason(bag.content)),
    source('manual', 'MH20', '/seo/agent/reports/monthly?tab=inputs', 'seo_report_manual_inputs', bag.period, range, bag.manuals, bag.manualsReason),
    source('profiles', 'MH12', '/seo/authority', 'seo_competitor_profiles', bag.period, range, bag.profiles, bag.profilesReason),
    source('backlinks', 'MH12', '/seo/authority', 'seo_backlink_snapshots', bag.period, range, bag.backlinks, bag.backlinksReason),
    source('metrics', 'MH13', '/seo/authority', 'seo_competitor_metric_snapshots', bag.period, range, bag.metrics, bag.metricsReason),
    source('mapping', 'MH09', '/seo/research', 'seo_keyword_url_map', bag.period, range, bag.mapping, bag.mappingReason),
    source('trends', 'MH10', '/seo/research?tab=trends', 'seo_trends_snapshots', bag.period, range, bag.trends, bag.trendsReason),
    source('depth', 'MH11', '/seo/ranks', 'seo_agent_rank_history', bag.period, range, bag.depth, bag.depthReason),
    source('ai', 'MH14', '/seo/aeo?tab=ai-visibility', 'seo_gsc_ai_daily', bag.period, range, bag.ai, bag.aiReason),
  ];

  const index = reportIndexRate({
    indexed: bag.indexing?.indexedUrlCount ?? null,
    inspected: bag.indexing?.inspectedUrlCount ?? null,
    sitemapXmlCount: bag.indexing?.sitemapXmlUrlCount ?? null,
    kpi11: bag.indexing?.sitemapUrlCount ?? null,
  });
  const quality = contentQuality(bag.content);
  const existing = bag.monthly ? pdfHealth(bag.monthly)?.score ?? null : null;
  const values = collectValues(bag, range, index);
  const narrative = narrativeOf(bag);
  const snapshot: FullReportSnapshot = {
    schemaVersion: FULL_REPORT_SCHEMA_VERSION,
    customerId: bag.customerId,
    customerName: bag.customerName,
    period: bounds.period,
    periodStart: bounds.periodStart,
    periodEnd: bounds.periodEnd,
    timezone: 'Asia/Saigon',
    closedAt: bag.closedAt,
    sources,
    values,
    narrative,
    indexRate: index,
    contentQuality: quality,
    health: combineHealth(existing, quality.score),
    acceptance: bag.acceptance,
  };
  if (snapshot.narrative.text) {
    const unverified = findUnverifiedNumbers([snapshot.narrative.text], snapshotNumberKeys(snapshot));
    snapshot.narrative = { ...snapshot.narrative, unverified };
    if (unverified.length > 0 && snapshot.narrative.status === 'approved') {
      snapshot.narrative = { ...snapshot.narrative, status: 'missing', reason: 'nhận xét có số không kiểm chứng được' };
    }
  }
  return snapshot;
}

function source(
  key: string,
  screen: string,
  route: string,
  table: string,
  period: string,
  actualRange: string | null,
  payload: unknown,
  reason: string | null,
): SnapshotSource {
  const missing = payload == null || Boolean(reason);
  return {
    key,
    screen,
    route,
    table,
    period,
    actualRange,
    updatedAt: null,
    status: missing ? 'missing' : 'ok',
    reason: missing ? (reason || 'chưa có dữ liệu') : null,
    payload: payload ?? null,
  };
}

function indexingRange(screen: IndexingScreen | null, fallback: string): string {
  const days = screen?.daily?.map((row) => row.day).filter(Boolean).sort() ?? [];
  if (days.length === 0) return fallback;
  return `${days[0]}/${days[days.length - 1]}`;
}

function contentSourceReason(content: ContentPeriodReport | null): string | null {
  if (!content) return null;
  if (content.publishedCount != null || content.indexedCount != null) return null;
  return content.plannedReason ?? null;
}

function collectValues(bag: SnapshotReaderBag, range: string, index: FullReportSnapshot['indexRate']): ReportValue[] {
  const kpis = bag.monthly?.kpis ?? {};
  const values: ReportValue[] = [
    numberValue('gsc_clicks', 'GSC clicks', num(kpis['7']), bag.monthlyReason || 'chưa có GSC trong kỳ', 'MH01', '/seo/agent/reports/monthly', 'seo_agent_gsc_daily', bag.period, range),
    numberValue('organic_sessions', 'Phiên organic', bag.ga4?.propertyTotals?.sessions ?? null, bag.ga4?.reason || 'chưa đồng bộ GA4', 'MH05', '/seo/reports', 'seo_ga4_property_daily', bag.period, range),
    numberValue('index_rate', 'Tỷ lệ index', index.rate, index.reason || 'chưa có tỷ lệ index', 'MH04', '/seo/technical?tab=indexing', 'seo_gsc_url_inspections', bag.period, range, index.display),
    numberValue('kpi11', 'KPI 11 URL sitemap', bag.indexing?.sitemapUrlCount ?? null, bag.indexing?.sitemapUrlReason || 'chưa đồng bộ Sitemaps', 'MH04', '/seo/technical?tab=indexing', 'seo_gsc_sitemaps', bag.period, range),
    numberValue('kpi12', 'KPI 12 trang đã index', bag.indexing?.indexedUrlCount ?? null, bag.indexing?.sourceReason || 'chưa kiểm index', 'MH04', '/seo/technical?tab=indexing', 'seo_gsc_url_inspections', bag.period, range),
    numberValue('planned', 'Bài kế hoạch', bag.content?.plannedCount ?? null, bag.content?.plannedReason || 'chưa có kế hoạch bài', 'MH06', '/seo/content', 'seo_content_period_plans', bag.period, range),
    numberValue('published', 'Bài đã xuất bản', bag.content?.publishedCount ?? null, bag.content?.publishedReason || 'chưa có bài xuất bản', 'MH06', '/seo/content', 'seo_content', bag.period, range),
    numberValue('indexed_articles', 'Bài đã index', bag.content?.indexedCount ?? null, bag.content?.indexedReason || 'chưa có kết quả kiểm index', 'MH06', '/seo/content', 'seo_gsc_url_inspections', bag.period, range),
    numberValue('gsc_impressions', 'Hiển thị GSC', num(kpis['8']), bag.monthlyReason || 'chưa có GSC trong kỳ', 'MH01', '/seo/agent/reports/monthly', 'seo_agent_gsc_daily', bag.period, range),
  ];
  const ai = bag.ai && typeof bag.ai === 'object' ? bag.ai as { gscAi?: { siteImpressions?: number | null; reason?: string | null } } : null;
  values.push(numberValue(
    'ai_impressions',
    'Hiển thị AI',
    ai?.gscAi?.siteImpressions ?? null,
    ai?.gscAi?.reason || bag.aiReason || 'chưa đồng bộ GSC AI',
    'MH14',
    '/seo/aeo?tab=ai-visibility',
    'seo_gsc_ai_daily',
    bag.period,
    range,
  ));
  return values;
}

function numberValue(
  key: string,
  label: string,
  value: number | null,
  reason: string,
  screen: string,
  route: string,
  table: string,
  period: string,
  actualRange: string,
  display?: string,
): ReportValue {
  const missing = value == null || !Number.isFinite(value);
  return {
    key,
    label,
    value: missing ? null : value,
    display: missing ? missingDisplay(reason) : (display || String(value)),
    sourceScreen: screen,
    sourceRoute: route,
    sourceTable: table,
    sourceRecord: null,
    period,
    actualRange,
    updatedAt: null,
    manual: null,
    status: missing ? 'missing' : 'ok',
    reason: missing ? reason : null,
  };
}

function num(value: number | null | undefined): number | null {
  return value == null || !Number.isFinite(value) ? null : value;
}

function contentQuality(content: ContentPeriodReport | null): FullReportSnapshot['contentQuality'] {
  const scores = (content?.audit ?? [])
    .map((row) => Number(row.qualityScore))
    .filter((score) => Number.isFinite(score));
  if (!content || scores.length === 0) {
    return { score: null, pages: null, reason: content?.auditReason || 'chưa crawl audit nội dung trong kỳ' };
  }
  const score = Math.round((scores.reduce((sum, item) => sum + item, 0) / scores.length) * 10) / 10;
  return { score, pages: scores.length, reason: null };
}

function combineHealth(existing: number | null, content: number | null): FullReportSnapshot['health'] {
  if (existing != null && content != null) {
    return {
      score: Math.round(existing * HEALTH_WEIGHTS.existing + content * HEALTH_WEIGHTS.content),
      existing,
      content,
      note: 'Điểm sức khoẻ tổng = 70% điểm PDF tóm tắt + 30% điểm chất lượng nội dung.',
      weights: HEALTH_WEIGHTS,
    };
  }
  if (existing != null) {
    return { score: existing, existing, content: null, note: 'Chỉ có điểm PDF tóm tắt. Điểm chất lượng nội dung chưa có dữ liệu.', weights: HEALTH_WEIGHTS };
  }
  if (content != null) {
    return { score: content, existing: null, content, note: 'Chỉ có điểm chất lượng nội dung. Điểm PDF tóm tắt chưa có dữ liệu.', weights: HEALTH_WEIGHTS };
  }
  return { score: null, existing: null, content: null, note: 'Chưa có dữ liệu. Lý do: thiếu cả điểm PDF tóm tắt và điểm chất lượng nội dung.', weights: HEALTH_WEIGHTS };
}

function narrativeOf(bag: SnapshotReaderBag): FullReportSnapshot['narrative'] {
  if (!bag.narrativeApproved || !bag.narrativeText) {
    return { status: 'missing', label: null, text: null, reason: 'nhận xét chưa duyệt', unverified: [] };
  }
  if (bag.narrativeUnverified.length > 0) {
    return {
      status: 'missing',
      label: 'bản nháp AI, đã duyệt',
      text: bag.narrativeText,
      reason: 'nhận xét có số không kiểm chứng được',
      unverified: bag.narrativeUnverified,
    };
  }
  return { status: 'approved', label: 'bản nháp AI, đã duyệt', text: bag.narrativeText, reason: null, unverified: [] };
}
