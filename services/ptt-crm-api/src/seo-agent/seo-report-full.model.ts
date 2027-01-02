import { FullReportSnapshot, ReportValue, missingDisplay } from './seo-report-full.types';
import { auditCount, clientBacklink, clientTraffic, gapCount, wf05Display, wf05Engines } from './seo-report-full.figures';

export interface ReportItem {
  key: string;
  label: string;
  display: string;
  value: number | string | null;
  sourceScreen: string;
  sourceRoute: string;
  status: 'ok' | 'missing' | 'placeholder';
  reason: string | null;
  ref: string | null;
}

export interface ReportChapter {
  id: string;
  title: string;
  status: 'complete' | 'partial' | 'missing' | 'placeholder';
  items: ReportItem[];
  notes: string[];
  pageRef: string;
}

export interface FullReportModel {
  cover: {
    title: string;
    customerName: string | null;
    period: string;
    periodStart: string;
    periodEnd: string;
    scope: string;
    sources: Array<{ key: string; screen: string; actualRange: string | null; status: string; reason: string | null }>;
  };
  toc: Array<{ key: string; title: string; chapterId: string }>;
  chapters: ReportChapter[];
  texts: string[];
}

const PLACEHOLDER = 'phần tư vấn thuộc GĐ5';

export function buildFullReportModel(snapshot: FullReportSnapshot): FullReportModel {
  const chapters = [
    chapter01(snapshot),
    chapter02(snapshot),
    chapter03(snapshot),
    chapter04(snapshot),
    chapter05(snapshot),
    chapter06(snapshot),
    chapter07(snapshot),
    chapter08(snapshot),
    chapter09(snapshot),
    placeholder('10', 'Mục tiêu và KPI'),
    placeholder('11', 'Kịch bản'),
    placeholder('12', 'Khuyến nghị'),
    placeholder('13', 'Kế hoạch tháng tới'),
    placeholder('14', 'Phụ lục tư vấn'),
  ];
  const texts = chapters.flatMap((chapter) => [
    chapter.title,
    ...chapter.notes,
    ...chapter.items.map((item) => `${item.label}: ${item.display}`),
  ]);
  return {
    cover: {
      title: 'Báo cáo SEO & GEO',
      customerName: snapshot.customerName,
      period: snapshot.period,
      periodStart: snapshot.periodStart,
      periodEnd: snapshot.periodEnd,
      scope: 'Số liệu lấy từ CRM. Không gọi API ngoài khi chốt hoặc khi xuất.',
      sources: snapshot.sources.map((source) => ({
        key: source.key,
        screen: source.screen,
        actualRange: source.actualRange,
        status: source.status,
        reason: source.reason,
      })),
    },
    toc: chapters.map((chapter) => ({ key: chapter.pageRef, title: `${chapter.id}. ${chapter.title}`, chapterId: chapter.id })),
    chapters,
    texts,
  };
}

function chapter01(snapshot: FullReportSnapshot): ReportChapter {
  const keys = ['gsc_clicks', 'organic_sessions', 'index_rate', 'ai_impressions'];
  const items = keys.map((key) => itemFrom(snapshot, key));
  const notes = snapshot.narrative.status === 'approved' && snapshot.narrative.text
    ? [`${snapshot.narrative.label}: ${snapshot.narrative.text}`]
    : [missingDisplay(snapshot.narrative.reason || 'nhận xét chưa duyệt')];
  return finish('01', 'Tổng quan', items, notes);
}

function chapter02(snapshot: FullReportSnapshot): ReportChapter {
  return finish('02', 'Sản lượng nội dung', ['planned', 'published', 'indexed_articles'].map((key) => itemFrom(snapshot, key)), [
    'Kế hoạch bài, bài đã xuất bản và bài đã index lấy từ MH06.',
  ]);
}

function chapter03(snapshot: FullReportSnapshot): ReportChapter {
  const indexing = sourcePayload(snapshot, 'indexing') as {
    notIndexedByReason?: Record<string, number>;
    sitemapCompare?: Array<{ source: string; urlCount: number | null }>;
    inspectionProgress?: string | null;
  } | null;
  const monthly = sourcePayload(snapshot, 'monthly') as { cwv?: unknown[]; issues?: unknown[]; kpis?: Record<string, number | null> } | null;
  const items = [
    itemFrom(snapshot, 'kpi12'),
    itemFrom(snapshot, 'index_rate'),
    itemFrom(snapshot, 'kpi11'),
    textItem('not_indexed', 'Lý do chưa index', indexing?.notIndexedByReason && Object.keys(indexing.notIndexedByReason).length
      ? Object.entries(indexing.notIndexedByReason).map(([reason, count]) => `${reason}: ${count}`).join('; ')
      : null, 'chưa có lý do chưa index', 'MH04', '/seo/technical?tab=indexing'),
    textItem('sitemap_compare', 'Đối chiếu sitemap', indexing?.sitemapCompare?.length
      ? indexing.sitemapCompare.map((row) => `${row.source}: ${row.urlCount == null ? missingDisplay('chưa có số') : row.urlCount}`).join('; ')
      : null, 'chưa đối chiếu sitemap', 'MH04', '/seo/technical?tab=indexing'),
    textItem('cwv', 'CWV', monthly?.cwv?.length ? `${monthly.cwv.length} mẫu CWV` : null, 'chưa có CWV', 'MH03', '/seo/technical'),
    textItem('issues', 'Lỗi kỹ thuật', monthly?.issues ? `${monthly.issues.length}` : null, 'chưa có lỗi kỹ thuật đã lưu', 'MH03', '/seo/technical'),
  ];
  return finish('03', 'Kỹ thuật và index', items, [snapshot.indexRate.label || 'Tỷ lệ index theo quyết định GĐ1-B2. KPI 12 vẫn là số trang đã index.']);
}

function chapter04(snapshot: FullReportSnapshot): ReportChapter {
  const monthly = sourcePayload(snapshot, 'monthly') as { gscDaily?: Array<{ day: string; clicks: number }> } | null;
  const ga4 = sourcePayload(snapshot, 'ga4') as { channels?: Array<{ channel: string; sessions: number }>; reconciled?: boolean | null; reconcileNote?: string | null; channelTotals?: { sessions: number } | null; propertyTotals?: { sessions: number } | null } | null;
  const items = [
    itemFrom(snapshot, 'gsc_clicks'),
    itemFrom(snapshot, 'gsc_impressions'),
    textItem('gsc_daily', 'GSC theo ngày', monthly?.gscDaily?.length ? `${monthly.gscDaily.length} ngày` : null, 'chưa có GSC theo ngày', 'MH01', '/seo/agent/reports/monthly'),
    itemFrom(snapshot, 'organic_sessions'),
    textItem('ga4_channels', 'GA4 theo kênh', ga4?.channels?.length ? ga4.channels.map((row) => `${row.channel}: ${row.sessions}`).join('; ') : null, 'chưa đồng bộ GA4', 'MH05', '/seo/reports'),
    textItem('ga4_reconcile', 'Đối soát GA4', ga4?.reconciled == null ? null : (ga4.reconciled ? 'khớp' : (ga4.reconcileNote || 'lệch')), 'chưa đối soát GA4', 'MH05', '/seo/reports'),
  ];
  return finish('04', 'Lưu lượng', items, []);
}

function chapter05(snapshot: FullReportSnapshot): ReportChapter {
  const mapping = sourcePayload(snapshot, 'mapping') as { approved?: unknown[]; rows?: unknown[]; reason?: string | null } | null;
  const trends = sourcePayload(snapshot, 'trends') as { snapshot?: { compare_period_label?: string } | null; reason?: string | null } | null;
  const depth = sourcePayload(snapshot, 'depth') as { top10?: number | null; top100?: number | null; top100Reason?: string | null; reason?: string | null } | null;
  const items = [
    textItem('mapping', 'Mapping đã duyệt', mapping?.approved ? `${mapping.approved.length}` : null, mapping?.reason || sourceReason(snapshot, 'mapping') || 'chưa có mapping đã duyệt', 'MH09', '/seo/research'),
    textItem('trends', 'Trends', trends?.snapshot ? `kỳ so sánh ${trends.snapshot.compare_period_label || ''}`.trim() : null, trends?.reason || sourceReason(snapshot, 'trends') || 'chưa có dữ liệu Trends', 'MH10', '/seo/research?tab=trends'),
    textItem('top10', 'Top 10', depth?.top10 == null ? null : String(depth.top10), depth?.reason || sourceReason(snapshot, 'depth') || 'chưa có thứ hạng', 'MH11', '/seo/ranks'),
    textItem('top100', 'Top 100', depth?.top100 == null ? null : String(depth.top100), depth?.top100Reason || depth?.reason || 'chưa có Top 100', 'MH11', '/seo/ranks'),
  ];
  return finish('05', 'Từ khoá và thứ hạng', items, []);
}

function chapter06(snapshot: FullReportSnapshot): ReportChapter {
  const profiles = sourcePayload(snapshot, 'profiles') as { comparison?: unknown[]; reason?: string | null } | null;
  return finish('06', 'Đối thủ', [
    textItem('profiles', 'Hồ sơ đối thủ đã duyệt', profiles?.comparison ? `${profiles.comparison.length}` : null, profiles?.reason || sourceReason(snapshot, 'profiles') || 'chưa có hồ sơ đối thủ đã duyệt', 'MH12', '/seo/authority'),
  ], []);
}

function chapter07(snapshot: FullReportSnapshot): ReportChapter {
  const backlinks = sourcePayload(snapshot, 'backlinks') as { reason?: string | null } | null;
  const metrics = sourcePayload(snapshot, 'metrics') as { reason?: string | null; trafficReason?: string | null; gapReason?: string | null } | null;
  const ai = sourcePayload(snapshot, 'ai') as { aiOverview?: { checkedQueries?: number | null; reason?: string | null } } | null;
  const own = clientBacklink(snapshot);
  const traffic = clientTraffic(snapshot);
  const gaps = gapCount(snapshot);
  const items = [
    textItem('backlinks', 'Backlink', own.backlinks == null ? null : String(own.backlinks), backlinks?.reason || sourceReason(snapshot, 'backlinks') || 'chưa có snapshot backlink trong kỳ', 'MH12', '/seo/authority'),
    textItem('domain_rank', 'Domain Rank (DataForSEO)', own.domainRank == null ? null : String(own.domainRank), backlinks?.reason || 'chưa có Domain Rank', 'MH12', '/seo/authority'),
    textItem('referring', 'Referring domains', own.referring == null ? null : String(own.referring), backlinks?.reason || 'chưa có referring domains', 'MH12', '/seo/authority'),
    textItem('traffic', 'Lưu lượng ước tính', traffic == null ? null : String(traffic), metrics?.trafficReason || metrics?.reason || sourceReason(snapshot, 'metrics') || 'chưa có lưu lượng ước tính của domain khách', 'MH13', '/seo/authority'),
    textItem('gap', 'Keyword gap', gaps == null ? null : `${gaps}`, metrics?.gapReason || metrics?.reason || 'chưa có keyword gap', 'MH13', '/seo/authority'),
    textItem('ai_overview', 'AI Overview', ai?.aiOverview?.checkedQueries == null ? null : String(ai.aiOverview.checkedQueries), ai?.aiOverview?.reason || sourceReason(snapshot, 'ai') || 'chưa kiểm AI Overview', 'MH14', '/seo/aeo?tab=ai-visibility'),
    placeholderItem('structure', 'Cấu trúc trang'),
    placeholderItem('content_strategy', 'Chiến lược nội dung'),
    placeholderItem('advantage', 'Lợi thế'),
    placeholderItem('gap_plan', 'Kế hoạch thu hẹp khoảng cách'),
  ];
  return finish('07', 'So sánh đối thủ', items, [missingDisplay(PLACEHOLDER)]);
}

function chapter08(snapshot: FullReportSnapshot): ReportChapter {
  const content = sourcePayload(snapshot, 'content') as { audit?: unknown[]; auditReason?: string | null } | null;
  const quality = snapshot.contentQuality.score == null
    ? missingDisplay(snapshot.contentQuality.reason || 'chưa có điểm chất lượng')
    : String(snapshot.contentQuality.score);
  const health = snapshot.health.score == null
    ? (snapshot.health.note || missingDisplay('thiếu điểm sức khoẻ'))
    : `${snapshot.health.score}. ${snapshot.health.note || ''}`.trim();
  const checks = snapshot.acceptance.length
    ? snapshot.acceptance.map((row) => `${row.url} · ${row.checkItem}: ${row.passed ? 'đạt' : 'không đạt'}`).join('; ')
    : null;
  return finish('08', 'Chất lượng nội dung', [
    textItem('audit', 'Audit on-page', auditCount(snapshot) == null ? null : `${auditCount(snapshot)} trang`, content?.auditReason || 'chưa crawl audit nội dung', 'MH07', '/seo/content?tab=audit'),
    textItem('quality', 'Điểm chất lượng nội dung', snapshot.contentQuality.score == null ? null : quality, snapshot.contentQuality.reason || 'chưa có điểm chất lượng', 'MH07', '/seo/content?tab=audit'),
    textItem('health', 'Điểm sức khoẻ tổng', snapshot.health.score == null ? null : health, snapshot.health.note || 'thiếu điểm sức khoẻ', 'MH07', '/seo/content?tab=audit'),
    textItem('acceptance', 'Checklist nghiệm thu', checks, 'chưa có checklist đã duyệt', 'MH07', '/seo/content?tab=audit'),
  ], [snapshot.health.note || '']);
}

function chapter09(snapshot: FullReportSnapshot): ReportChapter {
  const ai = sourcePayload(snapshot, 'ai') as {
    aiOverview?: { checkedQueries?: number | null; reason?: string | null };
    wf05?: { reason?: string | null };
  } | null;
  const engines = wf05Engines(snapshot);
  const wf05Items = engines.length
    ? engines.map((engine) => textItem(`wf05_${engine.engine}`, `WF05 ${engine.engine}`, wf05Display(engine), ai?.wf05?.reason || 'chưa có kết quả WF05', 'MH14', '/seo/aeo?tab=ai-visibility'))
    : [textItem('wf05', 'WF05', null, ai?.wf05?.reason || sourceReason(snapshot, 'ai') || 'chưa có kết quả WF05', 'MH14', '/seo/aeo?tab=ai-visibility')];
  return finish('09', 'Hiện diện AI', [
    itemFrom(snapshot, 'ai_impressions'),
    textItem('ai_overview_sep', 'AI Overview', ai?.aiOverview?.checkedQueries == null ? null : String(ai.aiOverview.checkedQueries), ai?.aiOverview?.reason || 'chưa kiểm AI Overview', 'MH14', '/seo/aeo?tab=ai-visibility'),
    ...wf05Items,
  ], ['Ba nguồn AI được giữ tách riêng.']);
}

function placeholder(id: string, title: string): ReportChapter {
  return {
    id,
    title,
    status: 'placeholder',
    items: [placeholderItem(`ch${id}`, title)],
    notes: [missingDisplay(PLACEHOLDER)],
    pageRef: `ref:ch${id}`,
  };
}

function placeholderItem(key: string, label: string): ReportItem {
  return {
    key,
    label,
    display: missingDisplay(PLACEHOLDER),
    value: null,
    sourceScreen: 'GĐ5',
    sourceRoute: '',
    status: 'placeholder',
    reason: PLACEHOLDER,
    ref: null,
  };
}

function itemFrom(snapshot: FullReportSnapshot, key: string): ReportItem {
  const value = snapshot.values.find((row) => row.key === key);
  if (!value) {
    return textItem(key, key, null, 'không có trong snapshot', 'MH02', '/seo/agent/reports/monthly/preview');
  }
  return fromValue(value);
}

function fromValue(value: ReportValue): ReportItem {
  return {
    key: value.key,
    label: value.label,
    display: value.display,
    value: value.value,
    sourceScreen: value.sourceScreen,
    sourceRoute: value.sourceRoute,
    status: value.status,
    reason: value.reason,
    ref: null,
  };
}

function textItem(key: string, label: string, display: string | null, reason: string, screen: string, route: string): ReportItem {
  const missing = display == null || display === '';
  return {
    key,
    label,
    display: missing ? missingDisplay(reason) : display,
    value: missing ? null : display,
    sourceScreen: screen,
    sourceRoute: route,
    status: missing ? 'missing' : 'ok',
    reason: missing ? reason : null,
    ref: null,
  };
}

function finish(id: string, title: string, items: ReportItem[], notes: string[]): ReportChapter {
  const tracked = items.filter((item) => item.status !== 'placeholder');
  const missing = tracked.filter((item) => item.status === 'missing').length;
  const status = missing === 0 ? 'complete' : missing === tracked.length ? 'missing' : 'partial';
  return { id, title, status, items, notes: notes.filter(Boolean), pageRef: `ref:ch${id}` };
}

function sourcePayload(snapshot: FullReportSnapshot, key: string): unknown {
  return snapshot.sources.find((source) => source.key === key)?.payload ?? null;
}

function sourceReason(snapshot: FullReportSnapshot, key: string): string | null {
  return snapshot.sources.find((source) => source.key === key)?.reason ?? null;
}
