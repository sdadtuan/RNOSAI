import { findUnverifiedNumbers } from './seo-monthly-report.util';
import { auditCount, clientBacklink, clientTraffic, gapCount, mappingCount, profileCount, snapshotNumberKeys, wf05Display, wf05Engines } from './seo-report-full.figures';
import { FullReportModel } from './seo-report-full.model';
import { FullReportSnapshot } from './seo-report-full.types';

const CRM_ROUTES = new Set([
  '/seo/agent/reports/monthly',
  '/seo/agent/reports/monthly?tab=inputs',
  '/seo/technical',
  '/seo/technical?tab=indexing',
  '/seo/reports',
  '/seo/content',
  '/seo/content?tab=audit',
  '/seo/authority',
  '/seo/research',
  '/seo/research?tab=trends',
  '/seo/ranks',
  '/seo/aeo?tab=ai-visibility',
]);

export interface ReconcileResult {
  ruleCode: string;
  level: 'block' | 'warn';
  passed: boolean;
  message: string;
  details: Record<string, unknown>;
}

const LEVEL: Record<string, 'block' | 'warn'> = {
  CL1: 'warn', CL2: 'warn', CL3: 'warn', CL4: 'warn', CL5: 'block', CL6: 'warn',
  CL7: 'block', CL8: 'block', CL9: 'block', CL10: 'warn', CL11: 'block', CL12: 'block',
  CL13: 'block', CL14: 'block', CL15: 'block', CL16: 'block',
};

export function reconcileReport(snapshot: FullReportSnapshot, model: FullReportModel): ReconcileResult[] {
  return [
    cl1(snapshot),
    cl2(snapshot),
    cl3(snapshot),
    cl4(snapshot),
    cl5(model),
    cl6(snapshot),
    cl7(snapshot, model),
    cl8(snapshot, model),
    cl9(snapshot),
    cl10(snapshot),
    cl11(snapshot),
    cl12(snapshot, model),
    cl13(snapshot, model),
    cl14(model),
    cl15(snapshot, model),
    cl16(snapshot),
  ];
}

export function hasBlockingFailure(rows: ReconcileResult[]): boolean {
  return rows.some((row) => row.level === 'block' && !row.passed);
}

function result(code: string, passed: boolean, message: string, details: Record<string, unknown> = {}): ReconcileResult {
  return { ruleCode: code, level: LEVEL[code], passed, message, details };
}

function payload<T>(snapshot: FullReportSnapshot, key: string): T | null {
  const source = snapshot.sources.find((row) => row.key === key);
  return (source?.payload as T) ?? null;
}

function cl1(snapshot: FullReportSnapshot): ReconcileResult {
  const standard = `${snapshot.periodStart}/${snapshot.periodEnd}`;
  const drifted = snapshot.sources.filter((source) => source.actualRange && source.status === 'ok' && source.actualRange !== standard);
  return result('CL1', drifted.length === 0, drifted.length ? 'Có nguồn lệch kỳ chuẩn.' : 'Mọi nguồn khớp kỳ chuẩn.', {
    standard,
    sources: drifted.map((source) => ({ key: source.key, actualRange: source.actualRange })),
  });
}

function cl2(snapshot: FullReportSnapshot): ReconcileResult {
  const ga4 = payload<{ channelTotals?: { sessions?: number } | null; propertyTotals?: { sessions?: number } | null }>(snapshot, 'ga4');
  const channels = ga4?.channelTotals?.sessions;
  const property = ga4?.propertyTotals?.sessions;
  if (channels == null || property == null) return result('CL2', true, 'Chưa đủ số GA4 để đối soát.', { channels, property });
  const passed = channels === property;
  return result('CL2', passed, passed ? 'Tổng kênh GA4 khớp tổng property.' : `Tổng kênh GA4 ${channels} khác tổng property ${property}.`, { channels, property });
}

function cl3(snapshot: FullReportSnapshot): ReconcileResult {
  const clicks = snapshot.values.find((row) => row.key === 'gsc_clicks');
  const impressions = snapshot.values.find((row) => row.key === 'gsc_impressions');
  const odd = clicks?.status === 'ok' && impressions?.status === 'ok' && impressions.value === 0 && Number(clicks.value) > 0;
  return result('CL3', !odd, odd ? 'Hiển thị GSC bằng 0 trong khi clicks lớn hơn 0.' : 'Không thấy số 0 bất thường.', { clicks: clicks?.value, impressions: impressions?.value });
}

function cl4(snapshot: FullReportSnapshot): ReconcileResult {
  const indexing = payload<{ sitemapUrlCount?: number | null; sitemapCompare?: Array<{ source: string; urlCount: number | null }> }>(snapshot, 'indexing');
  const canonical = indexing?.sitemapUrlCount ?? null;
  const others = (indexing?.sitemapCompare ?? []).filter((row) => row.urlCount != null && canonical != null && row.urlCount !== canonical);
  return result('CL4', others.length === 0, others.length ? 'Số URL sitemap khác KPI 11.' : 'Các nguồn sitemap khớp KPI 11 hoặc chưa có số.', {
    canonical,
    others,
  });
}

function cl5(model: FullReportModel): ReconcileResult {
  const handwritten = model.texts.filter((text) => /trang\s+\d+/i.test(text) || /xem trang/i.test(text));
  const badRefs = model.chapters.filter((chapter) => chapter.pageRef && !/^ref:ch\d{2}$/.test(chapter.pageRef));
  const passed = handwritten.length === 0 && badRefs.length === 0;
  return result('CL5', passed, passed ? 'Tham chiếu trang dùng khoá, không ghi số trang tay.' : 'Có tham chiếu trang viết tay hoặc sai.', { handwritten, badRefs: badRefs.map((row) => row.pageRef) });
}

function cl6(snapshot: FullReportSnapshot): ReconcileResult {
  const targets = (snapshot as FullReportSnapshot & { targets?: Array<{ baseline: number; target: number }> }).targets ?? [];
  const over = targets.filter((row) => row.baseline > 0 && row.target > row.baseline * 1.3);
  return result('CL6', over.length === 0, over.length ? 'Mục tiêu vượt +30% so với baseline.' : 'GĐ4 không có mục tiêu, hoặc mục tiêu không vượt +30%.', { over });
}

function cl7(snapshot: FullReportSnapshot, model: FullReportModel): ReconcileResult {
  const monthly = payload<{ previousKpis?: Record<string, number | null> }>(snapshot, 'monthly');
  const hasPrevious = monthly?.previousKpis?.['7'] != null || monthly?.previousKpis?.['8'] != null;
  const labeled = model.texts.filter((text) => /tăng trưởng|\btăng\b|\bgiảm\b/i.test(text));
  const passed = hasPrevious || labeled.length === 0;
  return result('CL7', passed, passed ? 'Không gắn nhãn tăng trưởng khi thiếu kỳ trước.' : 'Có nhãn tăng trưởng khi không có kỳ trước.', { labeled });
}

/** Same metric shown under another key in a second chapter. Missing reasons may differ, so only values are compared. */
const CL8_ALIASES: Record<string, string> = { ai_overview_sep: 'ai_overview' };
const CL8_VALUE_ONLY = new Set(Object.values(CL8_ALIASES));

function cl8(snapshot: FullReportSnapshot, model: FullReportModel): ReconcileResult {
  const seen = new Map<string, { values: Set<string>; displays: Set<string> }>();
  const record = (rawKey: string, value: number | string | null, display: string) => {
    const key = CL8_ALIASES[rawKey] ?? rawKey;
    const entry = seen.get(key) ?? { values: new Set<string>(), displays: new Set<string>() };
    entry.values.add(value == null ? '\u0000missing' : String(value));
    if (!CL8_VALUE_ONLY.has(key)) entry.displays.add(display);
    seen.set(key, entry);
  };
  for (const row of snapshot.values) record(row.key, row.value, row.display);
  for (const item of model.chapters.flatMap((chapter) => chapter.items)) {
    if (item.status !== 'placeholder') record(item.key, item.value, item.display);
  }
  const mismatches = [...seen].filter(([, entry]) => entry.values.size > 1 || entry.displays.size > 1).map(([key]) => key);
  return result('CL8', mismatches.length === 0, mismatches.length ? `Cùng một chỉ tiêu lệch giữa các chương hoặc với snapshot: ${mismatches.join(', ')}.` : 'Mỗi chỉ tiêu khớp giữa các chương và với snapshot.', { mismatches });
}

function cl9(snapshot: FullReportSnapshot): ReconcileResult {
  const trends = payload<{ snapshot?: { compare_period_label?: string | null } | null }>(snapshot, 'trends');
  if (!trends?.snapshot) return result('CL9', true, 'Chưa có Trends để kiểm kỳ so sánh.');
  const label = String(trends.snapshot.compare_period_label ?? '').trim();
  return result('CL9', label.length > 0, label ? 'Trends có kỳ so sánh.' : 'Trends không có kỳ so sánh.', { label });
}

function cl10(snapshot: FullReportSnapshot): ReconcileResult {
  const ga4 = payload<{ propertyTotals?: { sessions?: number } | null; previousPropertySessions?: number | null; sessionsChangeLabel?: string | null }>(snapshot, 'ga4');
  const current = ga4?.propertyTotals?.sessions ?? null;
  const previous = ga4?.previousPropertySessions ?? null;
  const label = ga4?.sessionsChangeLabel ?? null;
  if (current == null || previous == null || !label) return result('CL10', true, 'Không có % thay đổi GA4 để kiểm mẫu.');
  const small = current < 30 || previous < 30;
  const percent = /%/.test(label);
  const passed = !small || !percent;
  return result('CL10', passed, passed ? 'Mẫu nhỏ không hiện % thay đổi.' : 'Hiện % thay đổi khi chưa đủ mẫu.', { current, previous, label });
}

function cl11(snapshot: FullReportSnapshot): ReconcileResult {
  const ai = payload<{ gscAi?: { siteImpressions?: number | null; pages?: Array<{ impressions?: number | null }> } }>(snapshot, 'ai');
  const site = ai?.gscAi?.siteImpressions ?? null;
  const pages = ai?.gscAi?.pages ?? [];
  const pageSum = pages.reduce((sum, row) => sum + (row.impressions ?? 0), 0);
  const shown = snapshot.values.find((row) => row.key === 'ai_impressions');
  const replaced = site == null && pages.length > 0 && shown?.value === pageSum;
  return result('CL11', !replaced, replaced ? 'Tổng theo URL đang thay tổng site GSC AI.' : 'Hiển thị AI dùng tổng site.', { site, pageSum, shown: shown?.value ?? null });
}

function cl12(snapshot: FullReportSnapshot, model: FullReportModel): ReconcileResult {
  const badValues = snapshot.values.filter((row) => row.status === 'missing' && (row.value === 0 || row.display === '0'));
  const badItems = model.chapters.flatMap((chapter) => chapter.items.filter((item) => item.status === 'missing' && (item.value === 0 || item.display === '0')));
  const passed = badValues.length === 0 && badItems.length === 0;
  return result('CL12', passed, passed ? 'Thiếu dữ liệu không bị thay bằng 0.' : 'Thiếu dữ liệu bị thay bằng 0.', { badValues: badValues.map((row) => row.key), badItems: badItems.map((row) => row.key) });
}

function cl13(snapshot: FullReportSnapshot, model: FullReportModel): ReconcileResult {
  const texts = [snapshot.narrative.text, ...model.chapters.filter((chapter) => chapter.id === '01').flatMap((chapter) => chapter.notes)].filter((text): text is string => typeof text === 'string' && text.length > 0 && !text.startsWith('Chưa có dữ liệu'));
  const unknown = findUnverifiedNumbers(texts, snapshotNumberKeys(snapshot));
  const passed = snapshot.narrative.unverified.length === 0 && unknown.length === 0;
  return result('CL13', passed, passed ? 'Số trong phần chữ thuộc snapshot.' : 'Số trong phần chữ không thuộc snapshot.', { unknown, unverified: snapshot.narrative.unverified });
}

function cl14(model: FullReportModel): ReconcileResult {
  const missing = model.chapters.flatMap((chapter) => chapter.items.filter((item) => item.status === 'ok' && (!item.sourceScreen || !item.sourceRoute || !CRM_ROUTES.has(item.sourceRoute))));
  return result('CL14', missing.length === 0, missing.length ? 'Có số không truy được về màn hình CRM.' : 'Mọi số truy được về màn hình CRM.', { keys: missing.map((item) => item.key) });
}

function cl15(snapshot: FullReportSnapshot, model: FullReportModel): ReconcileResult {
  const mismatches: string[] = [];
  const items = model.chapters.flatMap((chapter) => chapter.items);
  for (const value of snapshot.values) {
    const item = items.find((row) => row.key === value.key);
    if (item && item.value !== value.value && String(item.value) !== String(value.value)) mismatches.push(value.key);
  }
  const expected: Array<[string, string | null]> = [
    ['mapping', mappingCount(snapshot) == null ? null : String(mappingCount(snapshot))],
    ['profiles', profileCount(snapshot) == null ? null : String(profileCount(snapshot))],
    ['backlinks', clientBacklink(snapshot).backlinks == null ? null : String(clientBacklink(snapshot).backlinks)],
    ['domain_rank', clientBacklink(snapshot).domainRank == null ? null : String(clientBacklink(snapshot).domainRank)],
    ['referring', clientBacklink(snapshot).referring == null ? null : String(clientBacklink(snapshot).referring)],
    ['traffic', clientTraffic(snapshot) == null ? null : String(clientTraffic(snapshot))],
    ['gap', gapCount(snapshot) == null ? null : String(gapCount(snapshot))],
    ['audit', auditCount(snapshot) == null ? null : `${auditCount(snapshot)} trang`],
    ['quality', snapshot.contentQuality.score == null ? null : String(snapshot.contentQuality.score)],
  ];
  for (const engine of wf05Engines(snapshot)) expected.push([`wf05_${engine.engine}`, wf05Display(engine)]);
  for (const [key, value] of expected) {
    const item = items.find((row) => row.key === key);
    if (!item) continue;
    if (value == null) {
      if (item.status === 'ok') mismatches.push(key);
    } else if (String(item.value) !== value && item.display !== value) {
      mismatches.push(key);
    }
  }
  return result('CL15', mismatches.length === 0, mismatches.length ? 'Số trên report model khác snapshot nguồn.' : 'Số nguồn khớp report model.', { mismatches });
}

function cl16(snapshot: FullReportSnapshot): ReconcileResult {
  const manuals = payload<Array<{ approval_status?: string; entered_by?: string; entered_at?: string }>>(snapshot, 'manual') ?? [];
  const badManual = manuals.filter((row) => row.approval_status !== 'approved' || !row.entered_by || !row.entered_at);
  const badChecks = snapshot.acceptance.filter((row) => !row.checkedBy || !row.checkedAt);
  const passed = badManual.length === 0 && badChecks.length === 0;
  return result('CL16', passed, passed ? 'Dữ liệu nhập tay đã duyệt và có người, thời điểm.' : 'Dữ liệu nhập tay thiếu người, thời điểm, hoặc chưa duyệt.', {
    badManual: badManual.length,
    badChecks: badChecks.length,
  });
}
