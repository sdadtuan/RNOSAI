import { createHash } from 'crypto';
import { cwvRating } from '../seo-technical/seo-cwv.util';

import {
  GscAgg,
  GscWindow,
  MonthData,
  MonthlySnapshot,
  MonthPeriod,
  NarrativePlanRow,
  NarrativeSections,
  TopRow,
} from './seo-monthly-report.types';

export const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
export const ICT_OFFSET_MS = 7 * 3600 * 1000;

/** Rows of the KPI sheet (1..20) that a narrative may set a target for. 1-5 and 18 are formula or dash cells in the template. */
export const KPI_TARGET_NUMBERS = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20] as const;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function parseMonth(month: string): MonthPeriod | null {
  const match = MONTH_RE.exec(String(month ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  const days = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const nextYear = monthNum === 12 ? year + 1 : year;
  const nextMonth = monthNum === 12 ? 1 : monthNum + 1;
  return {
    month: `${year}-${pad(monthNum)}`,
    year,
    monthNum,
    fromDate: `${year}-${pad(monthNum)}-01`,
    toDate: `${year}-${pad(monthNum)}-${pad(days)}`,
    days,
    startsAt: `${year}-${pad(monthNum)}-01T00:00:00+07:00`,
    endsAt: `${nextYear}-${pad(nextMonth)}-01T00:00:00+07:00`,
  };
}

export function previousMonth(period: MonthPeriod): MonthPeriod {
  const year = period.monthNum === 1 ? period.year - 1 : period.year;
  const monthNum = period.monthNum === 1 ? 12 : period.monthNum - 1;
  return parseMonth(`${year}-${pad(monthNum)}`) as MonthPeriod;
}

/** YYYY-MM-DD in ICT for an instant. */
export function ictDate(value: string | Date): string {
  const time = new Date(value).getTime();
  return new Date(time + ICT_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * GSC query windows are 7-day windows that overlap from one run to the next. Adding them up would count
 * every click several times, so pick windows that do not overlap each other and lie fully inside the month.
 * Greedy by earliest end keeps the largest number of windows.
 */
export function pickNonOverlappingWindows(windows: GscWindow[], period: MonthPeriod): GscWindow[] {
  const inside = windows
    .filter((w) => w.start >= period.fromDate && w.end <= period.toDate && w.start <= w.end)
    .sort((a, b) => (a.end === b.end ? a.start.localeCompare(b.start) : a.end.localeCompare(b.end)));
  const picked: GscWindow[] = [];
  let lastEnd = '';
  for (const window of inside) {
    if (lastEnd && window.start <= lastEnd) continue;
    if (picked.some((p) => p.start === window.start && p.end === window.end)) continue;
    picked.push(window);
    lastEnd = window.end;
  }
  return picked.sort((a, b) => a.start.localeCompare(b.start));
}

export interface GscWindowRow {
  windowStart: string;
  windowEnd: string;
  key: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

/** Sum clicks and impressions per key, position is weighted by impressions. Input rows must come from non-overlapping windows. */
export function aggregateGsc(rows: GscWindowRow[]): GscAgg[] {
  const map = new Map<string, { clicks: number; impressions: number; posWeighted: number; posWeight: number }>();
  for (const row of rows) {
    if (!row.key) continue;
    const entry = map.get(row.key) ?? { clicks: 0, impressions: 0, posWeighted: 0, posWeight: 0 };
    entry.clicks += row.clicks;
    entry.impressions += row.impressions;
    if (row.position != null && row.impressions > 0) {
      entry.posWeighted += row.position * row.impressions;
      entry.posWeight += row.impressions;
    }
    map.set(row.key, entry);
  }
  return [...map.entries()].map(([key, v]) => ({
    key,
    clicks: v.clicks,
    impressions: v.impressions,
    position: v.posWeight > 0 ? round(v.posWeighted / v.posWeight, 2) : null,
  }));
}

export function topN(rows: GscAgg[], limit: number, previous: GscAgg[]): TopRow[] {
  const prev = new Map(previous.map((row) => [row.key, row]));
  return [...rows]
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map((row) => ({
      ...row,
      clicksPrev: prev.has(row.key) ? (prev.get(row.key) as GscAgg).clicks : null,
      positionPrev: prev.has(row.key) ? (prev.get(row.key) as GscAgg).position : null,
    }));
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function avg(values: Array<number | null>): number | null {
  const numbers = values.filter((v): v is number => v != null && Number.isFinite(v));
  return numbers.length ? numbers.reduce((s, v) => s + v, 0) / numbers.length : null;
}

/** Counts shown in the report: technical rows only when there are any, GEO rows or a GEO audit that really ran. */
export function issueCounts(data: Pick<MonthData, 'issues' | 'geoAudit'>): { technical: number | null; geo: number | null } {
  const technical = data.issues.filter((i) => i.group === 'technical').length;
  const geo = data.issues.filter((i) => i.group === 'geo').length;
  return {
    technical: technical > 0 ? technical : null,
    geo: geo > 0 ? geo : data.geoAudit ? 0 : null,
  };
}

/** KPI number (1..20, same order as the "KPI & Mục tiêu" sheet) to its value for the month. null = no data source or no rows. */
export function computeKpis(data: MonthData): Record<string, number | null> {
  const kpis: Record<string, number | null> = {};
  for (let n = 1; n <= 20; n += 1) kpis[String(n)] = null;
  kpis['1'] = avg(data.cwv.map((r) => r.performance));
  kpis['2'] = avg(data.cwv.map((r) => r.lcpMs));
  kpis['3'] = avg(data.cwv.map((r) => r.cls));
  kpis['4'] = avg(data.cwv.map((r) => r.inpMs));
  kpis['5'] = avg(data.cwv.map((r) => r.ttfbMs));
  const ratings = data.cwv.map((r) => cwvRating(r.lcpMs, r.cls, r.inpMs));
  const pass = ratings.filter((r) => r === 'pass').length;
  const fail = ratings.filter((r) => r === 'fail').length;
  kpis['6'] = pass + fail > 0 ? pass / (pass + fail) : null;
  if (data.gscDaily.length) {
    const clicks = data.gscDaily.reduce((s, d) => s + d.clicks, 0);
    const impressions = data.gscDaily.reduce((s, d) => s + d.impressions, 0);
    kpis['7'] = clicks;
    kpis['8'] = impressions;
    kpis['9'] = impressions > 0 ? clicks / impressions : null;
    const weighted = data.gscDaily.filter((d) => d.position != null && d.impressions > 0);
    const weight = weighted.reduce((s, d) => s + d.impressions, 0);
    kpis['10'] = weight > 0 ? weighted.reduce((s, d) => s + (d.position as number) * d.impressions, 0) / weight : null;
  }
  kpis['11'] = data.sitemapPages ?? null;
  kpis['12'] = data.indexedPages ?? null;
  kpis['13'] = data.technicalAudit?.score ?? null;
  const counts = issueCounts(data);
  kpis['14'] = counts.technical == null && counts.geo == null ? null : (counts.technical ?? 0) + (counts.geo ?? 0);
  kpis['15'] = data.issues.length ? data.issues.filter((i) => i.status === 'Đã sửa' || i.status === 'Đã xác minh').length : null;
  kpis['16'] = counts.geo;
  kpis['17'] = data.geo.length ? data.geo.filter((g) => g.brandMentioned).length / data.geo.length : null;
  kpis['18'] = data.proposals.length ? data.proposals.length : null;
  kpis['19'] = data.proposals.length ? data.proposals.filter((p) => p.status === 'Đã duyệt').length : null;
  return kpis;
}

export interface SnapshotInput {
  customer: MonthlySnapshot['customer'];
  period: MonthPeriod;
  current: MonthData;
  previous: MonthData | null;
}

export const LIMITS = { cwv: 30, issues: 60, geo: 60, proposals: 50, approvals: 40, top: 10 } as const;

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export function buildSnapshot(input: SnapshotInput): MonthlySnapshot {
  const { current, previous } = input;
  const cwvSorted = [...current.cwv].sort((a, b) => a.url.localeCompare(b.url));
  const issuesSorted = [...current.issues].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (a.detectedAt ?? '').localeCompare(b.detectedAt ?? '') || a.code.localeCompare(b.code),
  );
  const geoSorted = [...current.geo].sort((a, b) => a.checkedAt.localeCompare(b.checkedAt) || a.engine.localeCompare(b.engine) || a.prompt.localeCompare(b.prompt));
  return {
    schema: 1,
    customer: input.customer,
    period: input.period,
    cwv: cwvSorted.slice(0, LIMITS.cwv),
    cwvTotal: cwvSorted.length,
    gscDaily: [...current.gscDaily].sort((a, b) => a.day.localeCompare(b.day)),
    gscWindows: current.gscWindows,
    topQueries: topN(current.gscQueries, LIMITS.top, previous?.gscQueries ?? []),
    topPages: topN(current.gscPages, LIMITS.top, previous?.gscPages ?? []),
    issues: issuesSorted,
    technicalAudit: current.technicalAudit,
    geoAudit: current.geoAudit,
    geo: geoSorted,
    geoTotal: geoSorted.length,
    proposals: [...current.proposals].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, LIMITS.proposals),
    approvals: [...current.approvals].sort((a, b) => a.at.localeCompare(b.at)).slice(0, LIMITS.approvals),
    kpis: computeKpis(current),
    previousKpis: previous ? computeKpis(previous) : Object.fromEntries(Array.from({ length: 20 }, (_, i) => [String(i + 1), null])),
    kpi11Note: current.kpi11Note ?? null,
    kpi12Note: current.kpi12Note ?? null,
    ...(current.ga4 !== undefined ? { ga4: current.ga4 } : {}),
    ...(current.content !== undefined ? { content: current.content } : {}),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** Stable hash of everything the report shows. An approved narrative is only valid for the snapshot it was written for. */
export function snapshotHash(snapshot: MonthlySnapshot): string {
  return createHash('sha256').update(JSON.stringify(canonical(snapshot))).digest('hex');
}

// ---------- numbers in AI text ----------

function collectNumbers(value: unknown, into: Set<number>): void {
  if (typeof value === 'number' && Number.isFinite(value)) into.add(value);
  else if (Array.isArray(value)) value.forEach((v) => collectNumbers(v, into));
  else if (value && typeof value === 'object') Object.values(value as object).forEach((v) => collectNumbers(v, into));
}

function numberKey(value: number): string {
  return round(value, 2).toFixed(2);
}

/** Every number that the AI is allowed to quote: snapshot values, their roundings, their percentage form, and the period. */
export function allowedNumberKeys(snapshot: MonthlySnapshot): string[] {
  const raw = new Set<number>();
  collectNumbers({ ...snapshot, period: undefined }, raw);
  const keys = new Set<string>();
  const add = (n: number) => {
    keys.add(numberKey(n));
    keys.add(numberKey(round(n, 0)));
    keys.add(numberKey(round(n, 1)));
  };
  for (const n of raw) {
    add(n);
    add(Math.abs(n));
    if (Math.abs(n) <= 1) add(n * 100);
    add(n / 1000);
  }
  const { year, monthNum, days } = snapshot.period;
  const prev = previousMonth(snapshot.period);
  [year, monthNum, days, prev.monthNum, prev.year, 0].forEach((n) => keys.add(numberKey(n)));
  return [...keys];
}

function parseTokenCandidates(token: string): number[] {
  const t = token.replace(/[.,]+$/, '');
  const out = new Set<number>();
  const push = (s: string) => {
    const n = Number(s);
    if (Number.isFinite(n)) out.add(n);
  };
  push(t.replace(/\./g, '').replace(',', '.'));
  push(t.replace(/,/g, ''));
  push(t);
  if (!/[.,]/.test(t)) push(t);
  return [...out];
}

/** Numbers that appear in free text but are not in the allowed set. Dates, ids like WF04, urls and list markers are ignored. */
export function findUnverifiedNumbers(texts: string[], allowed: string[], allowedPercent?: string[]): string[] {
  const allow = new Set(allowed);
  const allowPercent = allowedPercent ? new Set(allowedPercent) : allow;
  const bad = new Set<string>();
  for (const original of texts) {
    const text = String(original ?? '')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/\b[\w-]+\.(?:com|vn|net|org|io|edu)(?:\.[a-z]{2})?\b\S*/gi, ' ')
      .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ')
      .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/g, ' ')
      .replace(/\b[A-Za-z]+\d+\b/g, ' ')
      .replace(/^\s*\d+[.)]\s+/gm, ' ');
    for (const match of text.matchAll(/\d[\d.,]*/g)) {
      const token = match[0].replace(/[.,]+$/, '');
      const rest = text.slice((match.index ?? 0) + token.length, (match.index ?? 0) + token.length + 2);
      const keys = /^[ \u00a0]?%/.test(rest) ? allowPercent : allow;
      const ok = parseTokenCandidates(token).some((n) => keys.has(numberKey(n)));
      if (!ok) bad.add(token);
    }
  }
  return [...bad];
}

// ---------- narrative ----------

function str(value: unknown, max: number): string {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function lines(value: unknown, count: number, max = 400): string[] {
  const list = Array.isArray(value) ? value : [];
  return list.map((v) => str(v, max)).filter(Boolean).slice(0, count);
}

/** Clamps whatever the model or an editor sends to the sizes of the template. Never invents content. */
export function sanitizeNarrative(raw: unknown): NarrativeSections {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const allowedKpi = new Set<number>(KPI_TARGET_NUMBERS);
  const seen = new Set<number>();
  const kpiTargets: NarrativeSections['kpi_targets'] = [];
  for (const item of Array.isArray(src.kpi_targets) ? src.kpi_targets : []) {
    const entry = item as Record<string, unknown>;
    const no = Number(entry?.kpi_no);
    const target = Number(entry?.target);
    if (!allowedKpi.has(no) || seen.has(no) || !Number.isFinite(target) || target < 0) continue;
    seen.add(no);
    kpiTargets.push({ kpi_no: no, target });
  }
  const plan: NarrativePlanRow[] = [];
  for (const item of Array.isArray(src.plan) ? src.plan : []) {
    const e = item as Record<string, unknown>;
    const row: NarrativePlanRow = {
      task: str(e?.task, 300),
      kpi_affected: str(e?.kpi_affected, 120),
      target: str(e?.target, 120),
      owner: str(e?.owner, 80),
      due_date: str(e?.due_date, 40),
      priority: str(e?.priority, 40),
      status: str(e?.status, 40),
      note: str(e?.note, 300),
    };
    if (row.task) plan.push(row);
    if (plan.length >= 20) break;
  }
  const pdf = (src.pdf && typeof src.pdf === 'object' ? src.pdf : {}) as Record<string, unknown>;
  const conclusions = (pdf.conclusions && typeof pdf.conclusions === 'object' ? pdf.conclusions : {}) as Record<string, unknown>;
  const conclusion = (key: string): string | undefined => str(conclusions[key], 300) || undefined;
  return {
    summary_lines: lines(src.summary_lines, 5),
    cwv_comments: lines(src.cwv_comments, 3),
    kpi_targets: kpiTargets,
    plan,
    client_support: lines(src.client_support, 3),
    pdf: {
      done: lines(pdf.done, 3),
      next: lines(pdf.next, 3),
      conclusions: { gsc: conclusion('gsc'), cwv: conclusion('cwv'), issues: conclusion('issues'), geo: conclusion('geo') },
    },
  };
}

/** Free text of a narrative that must be checked against the snapshot. Targets are proposals for the future, so they are not checked. */
export function narrativeTexts(sections: NarrativeSections): string[] {
  return [
    ...sections.summary_lines,
    ...sections.cwv_comments,
    ...sections.client_support,
    ...sections.pdf.done,
    ...sections.pdf.next,
    ...Object.values(sections.pdf.conclusions).filter((v): v is string => Boolean(v)),
    ...sections.plan.flatMap((p) => [p.task, p.note]),
  ];
}

export function formatDateVi(day: string): string {
  const [y, m, d] = day.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
