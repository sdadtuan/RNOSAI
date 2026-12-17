/**
 * Read-time actuals for Không gian Triển khai.
 * Match and roll up numbers the system already has. Never invent a zero,
 * and never copy another client's performance onto this lead.
 */

import { needsOverspendConfirm } from './marketing-execution.seed';

export type MxActual = {
  value: number | string | null;
  source_kind: string;
  source_label: string;
  synced_at: string | null;
  fallback: boolean;
};

export type MxSourcedFile = {
  file_name: string;
  status: string;
  status_label: string;
  submitted_at: string | null;
  source_kind: 'submission';
  source_label: string;
};

export type PerfCampaign = {
  channel: string;
  external_campaign_id: string;
  external_campaign_name: string;
  hub_name: string;
  map_name: string;
  utm_campaign: string;
  spend: number;
  leads_crm: number;
  leads_platform: number;
  conversions: number;
  synced_at: string | null;
};

export type AdsActualRow = {
  id: string | number;
  title: string;
  channel: string;
  externalId?: string | null;
  typedSpend?: number | null;
  typedLeads?: number | null;
};

export type ChildLeadRow = {
  channel: string;
  source: string;
  campaign_id: string;
};

export type CalendarHit = {
  title: string;
  channel: string;
  published_at: string | null;
  scheduled_at: string | null;
};

const MANUAL = 'Nhập tay — chưa nối hệ thống';
const MANUAL_HOURS = 'Nhập tay — chưa có nhật ký giờ';
const MANUAL_PUBLISH = 'Nhập tay — chưa có lịch đăng';

export function formatSyncStamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = get('day');
  const month = get('month');
  const year = get('year');
  const hour = get('hour');
  const minute = get('minute');
  if (!day || !month || !year) return '';
  return `${day}/${month}/${year} ${hour}:${minute}`;
}

export function normalizeAdsChannel(raw: string): 'meta' | 'zalo' | 'google' | 'tiktok' | 'other' {
  const s = norm(raw);
  if (!s) return 'other';
  if (/(meta|facebook|instagram|\bfb\b)/.test(s)) return 'meta';
  if (/zalo/.test(s)) return 'zalo';
  if (/google|youtube|\bgdn\b/.test(s)) return 'google';
  if (/tiktok|tik tok/.test(s)) return 'tiktok';
  return 'other';
}

export function performanceLeads(row: { leads_crm: number; leads_platform: number }): number {
  return row.leads_crm > 0 ? row.leads_crm : row.leads_platform;
}

export function adsSourceLabel(channel: string, syncedAt: string | null): string {
  const name = channel === 'meta' ? 'Meta' : channel === 'zalo' ? 'Zalo' : channel === 'google' ? 'Google' : '';
  const who = name ? `Từ tài khoản quảng cáo ${name}` : 'Từ tài khoản quảng cáo';
  const stamp = formatSyncStamp(syncedAt);
  return stamp ? `${who} · đồng bộ ${stamp}` : who;
}

export function manualActual(value: number | string | null, label = MANUAL): MxActual {
  return { value, source_kind: 'manual', source_label: label, synced_at: null, fallback: true };
}

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function roundMoney(n: number): number {
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function namesOf(c: PerfCampaign): string[] {
  return [c.hub_name, c.map_name, c.external_campaign_name, c.utm_campaign].map((s) => s.trim()).filter(Boolean);
}

function campaignKey(c: PerfCampaign): string {
  return `${c.channel}:${c.external_campaign_id}`;
}

function byExternalId(item: AdsActualRow, campaigns: PerfCampaign[]): PerfCampaign[] {
  const id = String(item.externalId ?? '').trim();
  if (!id || /^seed-camp-/i.test(id)) return [];
  const hits = campaigns.filter((c) => c.external_campaign_id.trim() === id);
  const ch = normalizeAdsChannel(item.channel);
  if (ch !== 'meta' && ch !== 'zalo' && ch !== 'google') return hits;
  const narrowed = hits.filter((c) => c.channel === ch);
  return narrowed.length ? narrowed : hits;
}

function byName(item: AdsActualRow, campaigns: PerfCampaign[], ci: boolean): PerfCampaign[] {
  const title = item.title.trim();
  if (!title) return [];
  const want = ci ? norm(title) : title;
  return campaigns.filter((c) => namesOf(c).some((n) => (ci ? norm(n) : n) === want));
}

function byUniqueChannel(item: AdsActualRow, campaigns: PerfCampaign[]): PerfCampaign[] {
  const ch = normalizeAdsChannel(item.channel);
  if (ch !== 'meta' && ch !== 'zalo' && ch !== 'google') return [];
  const hits = campaigns.filter((c) => c.channel === ch);
  return hits.length === 1 ? hits : [];
}

/** One performance campaign lands on at most one row. Ambiguous claims stay unmatched. */
export function matchAdsCampaigns(items: AdsActualRow[], campaigns: PerfCampaign[]): Map<string, PerfCampaign | null> {
  const result = new Map<string, PerfCampaign | null>();
  const tentatives: Array<{ id: string; campaign: PerfCampaign }> = [];
  for (const item of items) {
    const id = String(item.id);
    const external = byExternalId(item, campaigns);
    const exact = byName(item, campaigns, false);
    const folded = byName(item, campaigns, true);
    const unique = byUniqueChannel(item, campaigns);
    const chosen = external.length ? external : exact.length ? exact : folded.length ? folded : unique;
    if (chosen.length === 1) tentatives.push({ id, campaign: chosen[0] });
    else result.set(id, null);
  }
  const groups = new Map<string, Array<{ id: string; campaign: PerfCampaign }>>();
  for (const t of tentatives) {
    const key = campaignKey(t.campaign);
    const arr = groups.get(key) ?? [];
    arr.push(t);
    groups.set(key, arr);
  }
  const winners = new Set<string>();
  for (const arr of groups.values()) {
    if (arr.length === 1) winners.add(arr[0].id);
  }
  for (const t of tentatives) result.set(t.id, winners.has(t.id) ? t.campaign : null);
  return result;
}

function campaignActuals(c: PerfCampaign): { spend: MxActual; leads: MxActual; conversions: MxActual } {
  const label = adsSourceLabel(c.channel, c.synced_at);
  const base = { source_kind: 'ads_performance', source_label: label, synced_at: c.synced_at, fallback: false as const };
  return {
    spend: { ...base, value: roundMoney(c.spend) },
    leads: { ...base, value: performanceLeads(c) },
    conversions: { ...base, value: Number.isFinite(c.conversions) ? c.conversions : 0 },
  };
}

export function overlayAdsRows(items: AdsActualRow[], campaigns: PerfCampaign[]): Map<string, { spend: MxActual; leads: MxActual; conversions: MxActual }> {
  const matched = matchAdsCampaigns(items, campaigns);
  const out = new Map<string, { spend: MxActual; leads: MxActual; conversions: MxActual }>();
  for (const item of items) {
    const id = String(item.id);
    const hit = matched.get(id) ?? null;
    if (hit) out.set(id, campaignActuals(hit));
    else {
      out.set(id, {
        spend: manualActual(item.typedSpend ?? null),
        leads: manualActual(item.typedLeads ?? null),
        conversions: manualActual(null),
      });
    }
  }
  return out;
}

export function effectiveSpend(synced: number | null, typed: number | null): number {
  return synced != null ? roundMoney(synced) : roundMoney(typed ?? 0);
}

export function rollupEffectiveAdsSpend(
  rows: Array<{ syncedSpend: number | null; typedSpend: number | null }>,
  ledger: Array<{ category: string; amount: number }>,
): { adsSpent: number; ledgerAdsIgnored: number; otherLedger: number } {
  let adsSpent = 0;
  for (const row of rows) adsSpent += effectiveSpend(row.syncedSpend, row.typedSpend);
  let ledgerAdsIgnored = 0;
  let otherLedger = 0;
  for (const entry of ledger) {
    const amount = roundMoney(entry.amount);
    if (entry.category === 'ads') ledgerAdsIgnored += amount;
    else otherLedger += amount;
  }
  return { adsSpent, ledgerAdsIgnored, otherLedger };
}

export type PerfTotals = {
  spend: number;
  leads_crm: number;
  leads_platform: number;
  conversions: number;
  synced_at: string | null;
  channels: string[];
};

export function performanceTotals(campaigns: PerfCampaign[]): PerfTotals {
  let spend = 0;
  let leadsCrm = 0;
  let leadsPlatform = 0;
  let conversions = 0;
  let synced: string | null = null;
  const channels = new Set<string>();
  for (const c of campaigns) {
    spend += c.spend;
    leadsCrm += c.leads_crm;
    leadsPlatform += c.leads_platform;
    conversions += c.conversions;
    if (c.channel) channels.add(c.channel);
    if (c.synced_at && (!synced || c.synced_at > synced)) synced = c.synced_at;
  }
  return {
    spend: roundMoney(spend),
    leads_crm: leadsCrm,
    leads_platform: leadsPlatform,
    conversions,
    synced_at: synced,
    channels: [...channels],
  };
}

export function clientAdsActuals(campaigns: PerfCampaign[]): { spend: MxActual; leads: MxActual; conversions: MxActual } | null {
  if (!campaigns.length) return null;
  const totals = performanceTotals(campaigns);
  const channel = totals.channels.length === 1 ? totals.channels[0] : '';
  const label = adsSourceLabel(channel, totals.synced_at);
  const base = { source_kind: 'ads_performance', source_label: label, synced_at: totals.synced_at, fallback: false as const };
  return {
    spend: { ...base, value: totals.spend },
    leads: { ...base, value: performanceLeads(totals) },
    conversions: { ...base, value: totals.conversions },
  };
}

export function budgetAdsActual(
  rows: Array<{ synced: MxActual | null; typed: number | null }>,
): MxActual | null {
  if (!rows.length) return null;
  const anySynced = rows.some((r) => r.synced && !r.synced.fallback);
  if (!anySynced) return manualActual(rows.reduce((s, r) => s + roundMoney(r.typed ?? 0), 0));
  const syncedAt = rows.map((r) => r.synced?.synced_at || '').sort().at(-1) || null;
  const channels = new Set(
    rows
      .filter((r) => r.synced && !r.synced.fallback)
      .map((r) => {
        const label = r.synced?.source_label ?? '';
        if (label.includes('Meta')) return 'meta';
        if (label.includes('Zalo')) return 'zalo';
        if (label.includes('Google')) return 'google';
        return '';
      })
      .filter(Boolean),
  );
  const value = rows.reduce((s, r) => s + effectiveSpend(r.synced && !r.synced.fallback && typeof r.synced.value === 'number' ? r.synced.value : null, r.typed), 0);
  return {
    value,
    source_kind: 'ads_performance',
    source_label: adsSourceLabel(channels.size === 1 ? [...channels][0] : '', syncedAt),
    synced_at: syncedAt,
    fallback: false,
  };
}

export function spendPatchDecision(input: {
  synced: boolean;
  nextSpend: number;
  planned: number;
  previousSpend: number;
  confirmed: boolean;
}): { error: string | null; needsConfirm: boolean } {
  if (input.synced) {
    return { error: 'Đã chi và số lead lấy từ tài khoản quảng cáo, không sửa tại đây.', needsConfirm: false };
  }
  return {
    error: null,
    needsConfirm: needsOverspendConfirm({
      nextSpend: input.nextSpend,
      planned: input.planned,
      previousSpend: input.previousSpend,
      confirmed: input.confirmed,
    }),
  };
}

export function leadsPatchError(synced: boolean): string | null {
  return synced ? 'Đã chi và số lead lấy từ tài khoản quảng cáo, không sửa tại đây.' : null;
}

export function hoursPatchError(fromLogs: boolean): string | null {
  return fromLogs ? 'Giờ làm lấy từ nhật ký việc, không sửa tại đây.' : null;
}

export function kpiPatchError(sourced: boolean): string | null {
  return sourced ? 'Số thực tế lấy từ tài khoản quảng cáo, không sửa tại đây.' : null;
}

export function publishPatchError(sourced: boolean): string | null {
  return sourced ? 'Ngày đăng lấy từ lịch nội dung, không sửa tại đây.' : null;
}

export function crmPatchError(sourced: boolean): string | null {
  return sourced ? 'Số này lấy từ hệ thống, không sửa tại đây.' : null;
}

export function resolveTaskHours(input: {
  actualHours: number | null;
  logHours: number | null;
  logCount: number;
  latestLogAt: string | null;
}): MxActual {
  if (input.logCount > 0) {
    const stamp = formatSyncStamp(input.latestLogAt);
    const hours = Number(input.logHours ?? 0);
    return {
      value: Number.isFinite(hours) ? Math.round(hours * 10) / 10 : 0,
      source_kind: 'task_log',
      source_label: stamp ? `Từ nhật ký việc · ${stamp}` : 'Từ nhật ký việc',
      synced_at: input.latestLogAt,
      fallback: false,
    };
  }
  return manualActual(input.actualHours, MANUAL_HOURS);
}

export type KpiMetric = 'spend' | 'leads' | 'leads_raw' | 'leads_valid' | 'cpl';

export function classifyKpiMetric(name: string, unit: string): KpiMetric | null {
  const n = norm(`${name} ${unit}`);
  if (!n) return null;
  if (/\bcpl\b|cost per lead|chi phí\s*\/\s*lead|chi phi\s*\/\s*lead|giá mỗi lead|gia moi lead/.test(n)) return 'cpl';
  if (/tổng chi|tong chi|chi ads|chi tiêu|ad spend|\bspend\b/.test(n)) return 'spend';
  if (/lead hợp lệ|lead hop le|valid lead|lead crm/.test(n)) return 'leads_valid';
  if (/lead thô|lead tho|raw lead|lead nền tảng|lead nen tang/.test(n)) return 'leads_raw';
  if (/\blead\b|khách tiềm năng|khach tiem nang/.test(n)) return 'leads';
  return null;
}

export function overlayKpi(input: {
  name: string;
  unit: string;
  stored: number | null;
  hasPerformance: boolean;
  totals: PerfTotals;
}): MxActual {
  const metric = classifyKpiMetric(input.name, input.unit);
  if (!metric || !input.hasPerformance) return manualActual(input.stored);
  const channel = input.totals.channels.length === 1 ? input.totals.channels[0] : '';
  const label = adsSourceLabel(channel, input.totals.synced_at);
  const base = { source_kind: 'ads_performance', source_label: label, synced_at: input.totals.synced_at, fallback: false as const };
  const genericLeads = performanceLeads(input.totals);
  if (metric === 'spend') return { ...base, value: input.totals.spend };
  if (metric === 'leads_raw') return { ...base, value: input.totals.leads_platform };
  if (metric === 'leads_valid') return { ...base, value: input.totals.leads_crm };
  if (metric === 'leads') return { ...base, value: genericLeads };
  if (genericLeads <= 0) return manualActual(input.stored);
  return { ...base, value: roundMoney(input.totals.spend / genericLeads) };
}

export function usableChildLeads(rows: ChildLeadRow[]): ChildLeadRow[] {
  return rows.filter((r) => !/^seed-camp-/i.test(String(r.campaign_id ?? '').trim()));
}

export function overlayFunnelRow(input: {
  title: string;
  funnelKey: string;
  channel: string;
  storedActual: number | null;
  storedConverted: number | null;
  campaigns: PerfCampaign[];
  childLeads: ChildLeadRow[];
}): { actual: MxActual; converted: MxActual } {
  const raw = `${input.funnelKey} ${input.title}`.toLowerCase();
  const isLead = /valid_leads|\blead\b|khách tiềm năng|khach tiem nang/.test(raw);
  const isBooking = /booking|lịch hẹn|lich hen/.test(raw);
  const isVisit = /\bvisits\b|tham quan|gặp\b|\bgap\b/.test(raw);
  const isConv = /\bused\b|chuyển đổi|chuyen doi|conversion/.test(raw);
  const manualA = manualActual(input.storedActual);
  const manualC = manualActual(input.storedConverted);
  if ((isBooking || isVisit) && !isLead && !isConv) return { actual: manualA, converted: manualC };

  const channel = normalizeAdsChannel(input.channel);
  let perf: PerfCampaign[] = [];
  if (channel === 'meta' || channel === 'zalo' || channel === 'google') {
    perf = input.campaigns.filter((c) => c.channel === channel);
  }
  if (!perf.length && input.title.trim()) {
    const named = byName({ id: 'funnel', title: input.title, channel: input.channel }, input.campaigns, false);
    const folded = named.length ? named : byName({ id: 'funnel', title: input.title, channel: input.channel }, input.campaigns, true);
    if (folded.length === 1) perf = folded;
  }

  let actual = manualA;
  let converted = manualC;
  if (perf.length && (isLead || (!isBooking && !isVisit && !isConv && input.channel.trim()))) {
    const synced = perf.map((c) => c.synced_at || '').sort().at(-1) || null;
    const label = adsSourceLabel(perf.length === 1 ? perf[0].channel : channel === 'other' ? '' : channel, synced);
    actual = {
      value: perf.reduce((s, c) => s + performanceLeads(c), 0),
      source_kind: 'ads_performance',
      source_label: label,
      synced_at: synced,
      fallback: false,
    };
  } else if (isLead) {
    const children = usableChildLeads(input.childLeads).filter((row) => {
      if (channel !== 'meta' && channel !== 'zalo' && channel !== 'google') return true;
      const rowChannel = normalizeAdsChannel(`${row.channel} ${row.source}`);
      return rowChannel === channel || rowChannel === 'other';
    });
    if (children.length) {
      actual = {
        value: children.length,
        source_kind: 'crm_leads',
        source_label: 'Từ lead CRM của khách hàng',
        synced_at: null,
        fallback: false,
      };
    }
  }

  if (isConv) {
    let convRows = perf;
    if (!convRows.length && !input.channel.trim()) {
      const channels = new Set(input.campaigns.map((c) => c.channel));
      if (channels.size === 1) convRows = input.campaigns;
    }
    if (convRows.length) {
      const synced = convRows.map((c) => c.synced_at || '').sort().at(-1) || null;
      const label = adsSourceLabel(convRows.length === 1 ? convRows[0].channel : '', synced);
      const value = convRows.reduce((s, c) => s + (Number.isFinite(c.conversions) ? c.conversions : 0), 0);
      converted = { value, source_kind: 'ads_performance', source_label: label, synced_at: synced, fallback: false };
      actual = { ...converted };
    }
  }
  return { actual, converted };
}

export function matchPublishTime(item: { title: string; channel: string }, hits: CalendarHit[]): { at: string } | null {
  const title = item.title.trim();
  if (!title || !hits.length) return null;
  const exact = hits.filter((h) => h.title.trim() === title);
  const pool = exact.length ? exact : hits.filter((h) => norm(h.title) === norm(title));
  if (!pool.length) return null;
  const ch = norm(item.channel);
  const chPool = ch
    ? pool.filter((h) => norm(h.channel) === ch || (normalizeAdsChannel(h.channel) !== 'other' && normalizeAdsChannel(h.channel) === normalizeAdsChannel(item.channel)))
    : pool;
  const use = chPool.length ? chPool : pool;
  const withTime = use
    .map((h) => ({ at: h.published_at || h.scheduled_at || '', published: Boolean(h.published_at) }))
    .filter((h) => h.at);
  if (!withTime.length) return null;
  if (withTime.length > 1) {
    const published = withTime.filter((h) => h.published);
    if (published.length === 1) return { at: published[0].at };
    return null;
  }
  return { at: withTime[0].at };
}

export function overlayPublish(item: { title: string; channel: string; publishAt: string | null }, hits: CalendarHit[]): MxActual {
  const hit = matchPublishTime(item, hits);
  if (!hit) return manualActual(item.publishAt, MANUAL_PUBLISH);
  return {
    value: hit.at,
    source_kind: 'content_calendar',
    source_label: 'Từ lịch nội dung',
    synced_at: hit.at,
    fallback: false,
  };
}

export function submissionStatusLabel(status: string): string {
  const s = status.trim().toLowerCase();
  if (s === 'approved' || s === 'da_duyet') return 'Đã duyệt';
  if (s === 'returned' || s === 'rejected' || s === 'can_sua') return 'Cần sửa';
  return 'Chờ duyệt';
}

export function attachmentNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const row of value) {
    if (typeof row === 'string' && row.trim()) names.push(row.trim().slice(0, 180));
    else if (row && typeof row === 'object') {
      const o = row as Record<string, unknown>;
      const name = String(o.file_name || o.filename || o.name || '').trim();
      if (name) names.push(name.slice(0, 180));
    }
  }
  return names;
}

export function sourcedFile(input: { fileName: string; status: string; submittedAt: string | null }): MxSourcedFile {
  return {
    file_name: input.fileName.trim() || 'Bản nộp',
    status: input.status,
    status_label: submissionStatusLabel(input.status),
    submitted_at: input.submittedAt,
    source_kind: 'submission',
    source_label: 'Từ bản nộp duyệt',
  };
}
