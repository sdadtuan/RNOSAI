import { findUnverifiedNumbers } from './seo-monthly-report.util';
import { FullReportSnapshot } from './seo-report-full.types';

export interface Wf05Engine {
  engine: string;
  results: number;
  brandMentioned: number;
  ownDomainCited: number;
}

function payload<T>(snapshot: FullReportSnapshot, key: string): T | null {
  return (snapshot.sources.find((row) => row.key === key)?.payload as T) ?? null;
}

export function clientDomain(snapshot: FullReportSnapshot): string | null {
  const metrics = payload<{ clientDomain?: string | null; ranks?: Array<{ client_domain?: string | null }> }>(snapshot, 'metrics');
  if (metrics?.clientDomain) return metrics.clientDomain;
  // Snapshots closed before the metrics reader returned clientDomain.
  const fromRank = metrics?.ranks?.find((row) => row.client_domain)?.client_domain;
  if (fromRank) return fromRank;
  const backlinks = payload<{ rows?: Array<{ role?: string; domain?: string }> }>(snapshot, 'backlinks');
  return backlinks?.rows?.find((row) => row.role === 'client' && row.domain)?.domain ?? null;
}

export function clientTraffic(snapshot: FullReportSnapshot): number | null {
  const metrics = payload<{ traffic?: Array<{ domain?: string; estimated_traffic?: number | null }> }>(snapshot, 'metrics');
  const domain = clientDomain(snapshot);
  if (!domain) return null;
  const row = metrics?.traffic?.find((item) => item.domain === domain);
  return row?.estimated_traffic == null || !Number.isFinite(row.estimated_traffic) ? null : row.estimated_traffic;
}

export function clientBacklink(snapshot: FullReportSnapshot): { backlinks: number | null; referring: number | null; domainRank: number | null } {
  const backlinks = payload<{ rows?: Array<{ role?: string; backlinks?: number | null; referring_domains?: number | null; domain_rank?: number | null }> }>(snapshot, 'backlinks');
  const own = backlinks?.rows?.find((row) => row.role === 'client') ?? null;
  return {
    backlinks: own?.backlinks ?? null,
    referring: own?.referring_domains ?? null,
    domainRank: own?.domain_rank ?? null,
  };
}

export const WF05_ENGINE_MISSING = 'chưa có kết quả WF05 của engine này trong kỳ';
const HEALTH_WEIGHTS = { existing: 0.7, content: 0.3 };

/** A stored number, or null. Unlike Number(), null and blank text never become 0. */
export function storedNumber(value: unknown): number | null {
  if (typeof value === 'string' && value.trim() !== '') value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sourceReason(snapshot: FullReportSnapshot, key: string): string | null {
  return snapshot.sources.find((row) => row.key === key)?.reason || null;
}

type AiPayload = {
  aiOverview?: { checkedQueries?: number | null; reason?: string | null } | null;
  wf05?: { reason?: string | null; engines?: Array<{ engine?: string; results?: number | null; brandMentioned?: number | null; ownDomainCited?: number | null }> } | null;
};
type ContentPayload = { audit?: Array<{ qualityScore?: unknown }>; auditReason?: string | null };

/** Readers send checkedQueries = 0 when nothing was checked. */
export function aiOverviewCount(snapshot: FullReportSnapshot): number | null {
  const checked = storedNumber(payload<AiPayload>(snapshot, 'ai')?.aiOverview?.checkedQueries);
  return checked != null && checked > 0 ? checked : null;
}

export function aiOverviewReason(snapshot: FullReportSnapshot): string {
  return payload<AiPayload>(snapshot, 'ai')?.aiOverview?.reason || sourceReason(snapshot, 'ai') || 'chưa kiểm AI Overview';
}

export interface Wf05EngineState {
  engine: string;
  data: Wf05Engine | null;
  reason: string | null;
}

export function wf05Engines(snapshot: FullReportSnapshot): Wf05EngineState[] {
  const ai = payload<AiPayload>(snapshot, 'ai');
  return (ai?.wf05?.engines ?? [])
    .filter((row) => row.engine)
    .map((row) => {
      const engine = String(row.engine);
      const results = storedNumber(row.results);
      const brandMentioned = storedNumber(row.brandMentioned);
      const ownDomainCited = storedNumber(row.ownDomainCited);
      if (results == null || results <= 0) return { engine, data: null, reason: WF05_ENGINE_MISSING };
      if (brandMentioned == null || ownDomainCited == null) {
        return { engine, data: null, reason: 'thiếu số lần nhắc thương hiệu hoặc trích domain của engine này' };
      }
      return { engine, data: { engine, results, brandMentioned, ownDomainCited }, reason: null };
    });
}

export function wf05Display(engine: Wf05Engine): string {
  return `${engine.engine}: ${engine.results} kết quả, nhắc thương hiệu ${engine.brandMentioned}, trích domain ${engine.ownDomainCited}`;
}

/** An empty list only counts as 0 after a technical audit ran in the period. */
export function issueCount(snapshot: FullReportSnapshot): number | null {
  const monthly = payload<{ issues?: unknown[]; technicalAudit?: unknown }>(snapshot, 'monthly');
  if (!Array.isArray(monthly?.issues)) return null;
  return monthly.issues.length > 0 || monthly.technicalAudit ? monthly.issues.length : null;
}

function listedCount(snapshot: FullReportSnapshot, key: string, rows: unknown[] | undefined, reason: string | null | undefined): number | null {
  if (!Array.isArray(rows)) return null;
  if (rows.length === 0 && (reason || sourceReason(snapshot, key))) return null;
  return rows.length;
}

export function mappingCount(snapshot: FullReportSnapshot): number | null {
  const mapping = payload<{ approved?: unknown[]; reason?: string | null }>(snapshot, 'mapping');
  return listedCount(snapshot, 'mapping', mapping?.approved, mapping?.reason);
}

export function profileCount(snapshot: FullReportSnapshot): number | null {
  const profiles = payload<{ comparison?: unknown[]; reason?: string | null }>(snapshot, 'profiles');
  return listedCount(snapshot, 'profiles', profiles?.comparison, profiles?.reason);
}

export function auditCount(snapshot: FullReportSnapshot): number | null {
  const audit = payload<ContentPayload>(snapshot, 'content')?.audit;
  return Array.isArray(audit) && audit.length > 0 ? audit.length : null;
}

/** Zero gaps is a real result only when ranks were checked in the period. */
export function gapCount(snapshot: FullReportSnapshot): number | null {
  const metrics = payload<{ gaps?: unknown[]; ranks?: unknown[] }>(snapshot, 'metrics');
  if (!Array.isArray(metrics?.gaps)) return null;
  if (metrics.gaps.length > 0) return metrics.gaps.length;
  return Array.isArray(metrics.ranks) && metrics.ranks.length > 0 ? 0 : null;
}

export function contentQualityOf(content: ContentPayload | null): FullReportSnapshot['contentQuality'] {
  const audit = content?.audit ?? [];
  const scores = audit.map((row) => storedNumber(row?.qualityScore)).filter((score): score is number => score != null);
  if (scores.length === 0) {
    const fallback = audit.length > 0 ? 'các trang audit chưa có điểm chất lượng' : 'chưa crawl audit nội dung trong kỳ';
    return { score: null, pages: null, reason: content?.auditReason || fallback };
  }
  const score = Math.round((scores.reduce((sum, item) => sum + item, 0) / scores.length) * 10) / 10;
  return { score, pages: scores.length, reason: null };
}

export function combineHealth(existing: number | null, content: number | null): FullReportSnapshot['health'] {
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

/** Recomputed from the stored audit rows: older snapshots counted unscored pages as 0. */
export function reportQuality(snapshot: FullReportSnapshot): FullReportSnapshot['contentQuality'] {
  const content = payload<ContentPayload>(snapshot, 'content');
  return Array.isArray(content?.audit) ? contentQualityOf(content) : snapshot.contentQuality;
}

export function reportHealth(snapshot: FullReportSnapshot): FullReportSnapshot['health'] {
  const content = payload<ContentPayload>(snapshot, 'content');
  if (!Array.isArray(content?.audit)) return snapshot.health;
  return combineHealth(snapshot.health.existing ?? null, contentQualityOf(content).score);
}

export function healthDisplay(health: FullReportSnapshot['health']): string | null {
  return health.score == null ? null : `${health.score}. ${health.note || ''}`.trim();
}

/** Expected display of every figure derived from source payloads. null means missing data. */
export function derivedFigures(snapshot: FullReportSnapshot): Array<[string, string | null]> {
  const text = (value: number | null) => (value == null ? null : String(value));
  const own = clientBacklink(snapshot);
  const audit = auditCount(snapshot);
  const overview = text(aiOverviewCount(snapshot));
  const engines = wf05Engines(snapshot);
  return [
    ['issues', text(issueCount(snapshot))],
    ['mapping', text(mappingCount(snapshot))],
    ['profiles', text(profileCount(snapshot))],
    ['backlinks', text(own.backlinks)],
    ['domain_rank', text(own.domainRank)],
    ['referring', text(own.referring)],
    ['traffic', text(clientTraffic(snapshot))],
    ['gap', text(gapCount(snapshot))],
    ['ai_overview', overview],
    ['ai_overview_sep', overview],
    ['audit', audit == null ? null : `${audit} trang`],
    ['quality', text(reportQuality(snapshot).score)],
    ['health', healthDisplay(reportHealth(snapshot))],
    ...(engines.length
      ? engines.map((row): [string, string | null] => [`wf05_${row.engine}`, row.data ? wf05Display(row.data) : null])
      : [['wf05', null] as [string, string | null]]),
  ];
}

function walk(value: unknown, out: Set<number>, visit?: (n: number, key: string, parent: string) => void, key = '', parent = ''): void {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(value);
    visit?.(value, key, parent);
    return;
  }
  if (typeof value === 'string' && /^-?\d+(?:[.,]\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim().replace(',', '.'));
    if (Number.isFinite(parsed)) {
      out.add(parsed);
      visit?.(parsed, key, parent);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, out, visit, key, parent);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) walk(item, out, visit, name, key);
  }
}

function walkSnapshot(snapshot: FullReportSnapshot, out: Set<number>, visit?: (n: number, key: string, parent: string) => void): void {
  for (const row of snapshot.values) if (row.status !== 'missing') walk(row.value, out, visit, row.key);
  walk(snapshot.sources.map((row) => (row.key === 'ai' ? verifiedAiPayload(snapshot) : row.key === 'monthly' ? verifiedMonthlyPayload(row.payload) : row.payload)), out, visit);
  walk(snapshot.acceptance, out, visit);
  walk(reportQuality(snapshot), out, visit);
  // The fixed weights are not data, and rounding 0.3 would make every 0 look verified.
  const { weights: _weights, ...health } = reportHealth(snapshot);
  walk(health, out, visit);
  walk(snapshot.indexRate, out, visit, 'indexRate');
}

const isZeroKey = (key: string) => Number(key) === 0;
const isSmallFraction = (n: number) => n !== 0 && Math.abs(n) < 0.5;

function addRounded(keys: Set<string>, n: number): void {
  for (const key of [n.toFixed(2), Math.round(n).toFixed(2), (Math.round(n * 10) / 10).toFixed(2)]) {
    // A nonzero fraction below 0.5 never verifies the number 0.
    if (isSmallFraction(n) && isZeroKey(key)) continue;
    keys.add(key);
  }
}

/** Number keys in the same form `findUnverifiedNumbers` compares. */
export function snapshotNumberKeys(snapshot: FullReportSnapshot): string[] {
  const raw = new Set<number>();
  walkSnapshot(snapshot, raw);
  const keys = new Set<string>();
  for (const n of raw) addRounded(keys, n);
  return [...keys];
}

/** KPI 6 (CWV pass rate), 9 (CTR) and 17 (AI mention rate) are stored as ratios. */
const RATIO_KPIS = new Set(['6', '9', '17']);

function isRatioField(key: string, parent: string): boolean {
  if (parent === 'kpis' || parent === 'previousKpis') return RATIO_KPIS.has(key);
  if (/(mention|cite|citation)_?rate$/i.test(key)) return false;
  return /(?:^|_|[a-z])(?:ctr|Ctr|CTR)$/.test(key) || /(?:^|_|[a-z])(?:[Rr]ate|[Rr]atio)$/.test(key);
}

/** Keys for numbers written with `%`. Ratios count as ratio × 100; only a real zero ratio verifies 0%. */
export function snapshotPercentKeys(snapshot: FullReportSnapshot): string[] {
  const keys = new Set<string>();
  const addPercent = (percent: number, real: boolean) => {
    const found = new Set<string>();
    addRounded(found, Math.abs(percent));
    for (const key of found) if (real || !isZeroKey(key)) keys.add(key);
  };
  walkSnapshot(snapshot, new Set<number>(), (n, key, parent) => {
    if (isRatioField(key, parent)) {
      addPercent(n * 100, n === 0);
      return;
    }
    if (isSmallFraction(n)) return;
    const found = new Set<string>();
    addRounded(found, n);
    for (const item of found) if (!isZeroKey(item) || /pct$|percent/i.test(key)) keys.add(item);
  });
  // GA4 stores its session change only as a label such as "-12.5%".
  const ga4 = payload<{ sessionsChangeLabel?: string | null }>(snapshot, 'ga4')
    ?? payload<{ ga4?: { sessionsChangeLabel?: string | null } | null }>(snapshot, 'monthly')?.ga4;
  const change = /^[+-]?(\d+(?:\.\d+)?)%$/.exec(String(ga4?.sessionsChangeLabel ?? '').trim());
  if (change) addPercent(Number(change[1]), Number(change[1]) === 0);
  return [...keys];
}

export function unverifiedSnapshotNumbers(texts: string[], snapshot: FullReportSnapshot): string[] {
  return findUnverifiedNumbers(texts, snapshotNumberKeys(snapshot), snapshotPercentKeys(snapshot));
}

/** Drops the placeholder zeros that AI readers send for missing data. */
function verifiedAiPayload(snapshot: FullReportSnapshot): unknown {
  const ai = payload<AiPayload & { gscAi?: Record<string, unknown> | null }>(snapshot, 'ai');
  if (!ai) return null;
  const { checkedQueries: _placeholder, ...gscAi } = ai.gscAi ?? {};
  return {
    ...ai,
    gscAi,
    aiOverview: aiOverviewCount(snapshot) == null ? null : ai.aiOverview,
    wf05: wf05Engines(snapshot).map((row) => row.data),
  };
}

/** Monthly totals of 0 only mean that no CWV or GEO rows exist. */
function verifiedMonthlyPayload(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const monthly = value as { cwvTotal?: number; geoTotal?: number };
  return { ...monthly, cwvTotal: monthly.cwvTotal || null, geoTotal: monthly.geoTotal || null };
}
