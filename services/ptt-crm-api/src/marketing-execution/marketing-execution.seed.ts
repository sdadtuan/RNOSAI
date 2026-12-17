/**
 * Pure rules for Không gian Triển khai: what to insert, which modules show,
 * and how money rolls up. No database. Inserts only — never an update payload.
 *
 * Ads actuals: sum of campaign spend_vnd. Ledger rows with category "ads" are
 * not added (that would double-count). Production / outsource / other stay on the ledger.
 */
import {
  asRecord,
  asRows,
  laneOfGroup,
  millionToVnd,
  parseLooseNumber,
  pct,
  str,
  type MxItemKind,
} from './marketing-execution.util';

export type ServiceHint = {
  group_code?: string;
  group_name?: string;
  title?: string;
  item_code?: string;
  included?: boolean;
};

export type MxModules = {
  content: boolean;
  media: boolean;
  calendar: boolean;
  ads: boolean;
  crm: boolean;
};

export type CrmInfo = {
  sla: string;
  cpl: number | null;
  sources: string;
};

export type SeedItemDraft = {
  kind: MxItemKind;
  title: string;
  group_code: string;
  channel: string;
  format: string;
  data: Record<string, unknown>;
};

export type SeedKpiDraft = {
  source: 'mp' | 'estimate';
  group_name: string;
  name: string;
  unit: string;
  target: string;
  target_num: number | null;
  period: string;
  locked: true;
};

export type ExistingSeedItem = {
  kind: string;
  code?: string;
  channel?: string;
  title?: string;
  data?: Record<string, unknown>;
};

export type ExistingSeedKpi = {
  source?: string;
  name?: string;
};

const FUNNEL_ROWS: Array<[string, string]> = [
  ['valid_leads', 'Lead hợp lệ'],
  ['bookings', 'Lịch hẹn / tư vấn'],
  ['visits', 'Gặp / tham quan'],
  ['used', 'Chuyển đổi (mua / sử dụng)'],
];

const MEDIA_GROUPS = new Set(['VID', 'MV', 'VIDEO', 'TVC', 'MOTION']);
const MEDIA_TEXT = /video|tvc|quay phim|dựng phim|dung phim|motion|hậu kỳ|hau ky|sản xuất media|san xuat media|media production/i;
const ADS_TEXT = /quảng cáo|quang cao|media[- ]?buy|facebook ads|google ads|tiktok ads|performance ads|\bads\b/i;
const CRM_TEXT = /\bcrm\b|lead[- ]?gen|chuyển đổi|chuyen doi/i;
const CONTENT_TEXT = /nội dung|noi dung|\bcontent\b|bài viết|bai viet|social post/i;

function norm(value: unknown): string {
  return str(value).trim().toLowerCase();
}

function sectionContent(sections: unknown, key: string): Record<string, unknown> {
  return asRecord(asRecord(asRecord(sections)[key]).content);
}

export function channelBudgetMillion(row: Record<string, unknown>): number {
  const months = ['t1', 't2', 't3', 't4', 't5', 't6'].reduce((sum, key) => sum + (parseLooseNumber(row[key]) ?? 0), 0);
  return months || parseLooseNumber(row.total) || 0;
}

export function channelSetupMeaningful(row: Record<string, unknown> | undefined): boolean {
  if (!row) return false;
  return Boolean(str(row.objective).trim() || str(row.format).trim());
}

export function classifyService(hint: ServiceHint): 'content' | 'media' | 'ads' | 'crm' | 'other' {
  const code = str(hint.group_code || hint.item_code).trim().toUpperCase().split(/[-_.\s]/)[0] ?? '';
  if (MEDIA_GROUPS.has(code)) return 'media';
  const lane = laneOfGroup(code);
  if (lane === 'media') return 'media';
  if (lane === 'ads' || code === 'ADS') return 'ads';
  if (lane === 'crm') return 'crm';
  if (lane === 'content') return 'content';
  const blob = `${hint.title ?? ''} ${hint.group_name ?? ''} ${hint.item_code ?? ''}`;
  if (MEDIA_TEXT.test(blob) && !ADS_TEXT.test(blob)) return 'media';
  if (ADS_TEXT.test(blob)) return 'ads';
  if (CRM_TEXT.test(blob)) return 'crm';
  if (CONTENT_TEXT.test(blob)) return 'content';
  return 'other';
}

function slugLanes(slug: string): Set<'content' | 'media' | 'ads' | 'crm'> {
  const s = slug.toLowerCase();
  const out = new Set<'content' | 'media' | 'ads' | 'crm'>();
  if (/video|tvc|motion|quay/.test(s)) out.add('media');
  if (/ads|quang-cao|media-buy|performance/.test(s)) out.add('ads');
  if (/crm|lead-gen|leadgen/.test(s)) out.add('crm');
  if (/content|noi-dung|social-content/.test(s)) out.add('content');
  return out;
}

function workHints(sections: unknown): ServiceHint[] {
  return asRows(sectionContent(sections, 'work_plan').items).map((it) => ({
    group_code: str(it.group_code),
    group_name: str(it.group_name),
    title: str(it.title),
    item_code: str(it.item_code),
    included: true,
  }));
}

function topics(sections: unknown): Array<Record<string, unknown>> {
  return asRows(sectionContent(sections, 'content').topics).filter((t) => str(t.name || t.title || t.topic).trim());
}

function budgetRows(sections: unknown): Array<Record<string, unknown>> {
  const media = sectionContent(sections, 'media');
  const rows = asRows(media.monthly_budget_rows);
  return rows.length ? rows : asRows(media.monthly_budgets);
}

function setupRows(sections: unknown): Array<Record<string, unknown>> {
  return asRows(sectionContent(sections, 'media').channel_setup);
}

function funnelRecord(sections: unknown): Record<string, unknown> {
  const crm = sectionContent(sections, 'crm_conversion');
  const funnel = asRecord(crm.funnel);
  return Object.keys(funnel).length ? funnel : crm;
}

export function hasNumericFunnel(sections: unknown): boolean {
  const funnel = funnelRecord(sections);
  return FUNNEL_ROWS.some(([key]) => parseLooseNumber(funnel[key]) != null);
}

export function adsChannelQualifies(sections: unknown): boolean {
  const setup = setupRows(sections);
  const seen = new Set<string>();
  for (const row of budgetRows(sections)) {
    const channel = str(row.channel).trim();
    if (!channel) continue;
    const key = channel.toLowerCase();
    if (seen.has(key)) continue;
    const cfg = setup.find((s) => norm(s.channel) === key);
    if (channelBudgetMillion(row) > 0 || channelSetupMeaningful(cfg)) {
      seen.add(key);
      return true;
    }
  }
  for (const row of setup) {
    const channel = str(row.channel).trim();
    if (!channel || seen.has(channel.toLowerCase())) continue;
    if (channelSetupMeaningful(row)) return true;
  }
  return false;
}

function realMediaProduction(row: Record<string, unknown>): boolean {
  const title = str(row.name || row.title || row.topic).trim();
  if (!title) return false;
  const detail = str(row.shoot || row.shoot_at || row.edit || row.edit_at || row.ratio || row.format || row.stage).trim();
  if (!detail) return false;
  const blob = `${title} ${detail} ${str(row.type)} ${str(row.kind)}`;
  return MEDIA_TEXT.test(blob) || MEDIA_GROUPS.has(str(row.group_code).trim().toUpperCase());
}

export function readCrmInfo(sections: unknown): CrmInfo {
  const crm = sectionContent(sections, 'crm_conversion');
  const cpl = parseLooseNumber(crm.cpl ?? crm.target_cpl ?? crm.cpl_target);
  return {
    sla: str(crm.sla).trim(),
    cpl,
    sources: str(crm.sources).trim(),
  };
}

export function planChannels(sections: unknown): string[] {
  const names: string[] = [];
  const push = (value: unknown) => {
    const text = str(value).trim();
    if (!text) return;
    if (names.some((n) => n.toLowerCase() === text.toLowerCase())) return;
    names.push(text);
  };
  for (const row of budgetRows(sections)) push(row.channel);
  for (const row of setupRows(sections)) push(row.channel);
  for (const part of str(sectionContent(sections, 'media').channels).split(/[,;\n]/)) push(part);
  return names;
}

function itemCounts(items: ExistingSeedItem[] | { content: number; media: number; ads: number; crm: number }) {
  if (!Array.isArray(items)) return items;
  const count = (kind: string) => items.filter((i) => i.kind === kind).length;
  return { content: count('content'), media: count('media'), ads: count('ads'), crm: count('crm') };
}

export function resolveModules(input: {
  sections: unknown;
  items: ExistingSeedItem[] | { content: number; media: number; ads: number; crm: number };
  tasks?: ServiceHint[];
  services?: ServiceHint[];
  serviceSlug?: string;
}): MxModules {
  const counts = itemCounts(input.items);
  const hints = [...workHints(input.sections), ...(input.tasks ?? []), ...(input.services ?? []).filter((s) => s.included !== false)];
  const lanes = new Set(hints.map((h) => classifyService(h)));
  for (const lane of slugLanes(input.serviceSlug ?? '')) lanes.add(lane);
  const mediaProduction = asRows(sectionContent(input.sections, 'content').production_rows).some(realMediaProduction);
  const content = counts.content > 0 || topics(input.sections).length > 0 || lanes.has('content');
  const media = counts.media > 0 || mediaProduction || lanes.has('media');
  const ads = counts.ads > 0 || adsChannelQualifies(input.sections) || lanes.has('ads');
  const crm = counts.crm > 0 || hasNumericFunnel(input.sections) || lanes.has('crm');
  return { content, media, calendar: content || media, ads, crm };
}

function hasContent(existing: ExistingSeedItem[], topicId: string, title: string, channel: string): boolean {
  return existing.some((item) => {
    if (item.kind !== 'content') return false;
    if (topicId && str(item.data?.topic_id) === topicId) return true;
    return norm(item.title) === norm(title) && norm(item.channel) === norm(channel);
  });
}

function hasAdsChannel(existing: ExistingSeedItem[], channel: string): boolean {
  const key = norm(channel);
  return existing.some((item) => item.kind === 'ads' && (norm(item.channel) === key || norm(item.code) === key));
}

function hasCrm(existing: ExistingSeedItem[], funnelKey: string, title: string): boolean {
  return existing.some(
    (item) => item.kind === 'crm' && (str(item.data?.funnel_key) === funnelKey || norm(item.title) === norm(title)),
  );
}

function hasMedia(existing: ExistingSeedItem[], identity: string, title: string): boolean {
  const id = norm(identity);
  const name = norm(title);
  return existing.some((item) => {
    if (item.kind !== 'media') return false;
    if (id && (norm(item.data?.production_id) === id || norm(item.data?.item_code) === id)) return true;
    return name && norm(item.title) === name;
  });
}

function hasKpi(existing: ExistingSeedKpi[], name: string, sources?: string[]): boolean {
  const key = norm(name);
  return existing.some((kpi) => norm(kpi.name) === key && (!sources || sources.includes(str(kpi.source))));
}

export function diffInheritedSeed(input: {
  sections: unknown;
  existingItems: ExistingSeedItem[];
  existingKpis: ExistingSeedKpi[];
  campaignKpis?: Array<{ name?: string; target?: string; unit?: string }> | null;
  services?: ServiceHint[];
}): { items: SeedItemDraft[]; kpis: SeedKpiDraft[] } {
  const items: SeedItemDraft[] = [];
  const existing = input.existingItems ?? [];

  for (const topic of topics(input.sections)) {
    const title = str(topic.name || topic.title || topic.topic).trim();
    const topicId = str(topic.id).trim();
    const channel = str(topic.channel).trim();
    if (hasContent(existing, topicId, title, channel)) continue;
    items.push({
      kind: 'content',
      title,
      group_code: 'CS',
      channel,
      format: str(topic.format).trim(),
      data: { pillar: str(topic.pillar), hook: str(topic.hook), topic_id: topicId, source: 'mp04' },
    });
  }

  const setup = setupRows(input.sections);
  const seenAds = new Set<string>();
  const pushAds = (channel: string, million: number, cfg: Record<string, unknown> | undefined) => {
    const key = norm(channel);
    if (!channel.trim() || seenAds.has(key)) return;
    if (!(million > 0) && !channelSetupMeaningful(cfg)) return;
    seenAds.add(key);
    if (hasAdsChannel(existing, channel)) return;
    items.push({
      kind: 'ads',
      title: `${channel.trim()}${cfg && str(cfg.objective).trim() ? ` — ${str(cfg.objective).trim()}` : ''}`,
      group_code: 'ADS',
      channel: channel.trim(),
      format: cfg ? str(cfg.format).trim() : '',
      data: {
        objective: cfg ? str(cfg.objective).trim() : '',
        budget_vnd: million > 0 ? millionToVnd(million) : null,
        spend_vnd: 0,
        leads: null,
        source: 'mp05',
      },
    });
  };
  for (const row of budgetRows(input.sections)) {
    const channel = str(row.channel).trim();
    const cfg = setup.find((s) => norm(s.channel) === norm(channel));
    pushAds(channel, channelBudgetMillion(row), cfg);
  }
  for (const row of setup) pushAds(str(row.channel).trim(), 0, row);

  const mediaSeen = (): ExistingSeedItem[] => [
    ...existing,
    ...items.filter((item) => item.kind === 'media').map((item) => ({ kind: item.kind, title: item.title, data: item.data })),
  ];
  for (const row of asRows(sectionContent(input.sections, 'content').production_rows)) {
    if (!realMediaProduction(row)) continue;
    const title = str(row.name || row.title).trim();
    const id = str(row.id).trim();
    if (hasMedia(mediaSeen(), id, title)) continue;
    items.push({
      kind: 'media',
      title,
      group_code: 'VID',
      channel: str(row.channel || row.platform).trim(),
      format: str(row.format || row.ratio).trim(),
      data: { stage: str(row.stage), source: 'production', production_id: id },
    });
  }

  const pushMedia = (hint: ServiceHint, source: 'mp07' | 'quote') => {
    if (classifyService(hint) !== 'media') return;
    const title = str(hint.title).trim() || str(hint.item_code).trim();
    if (!title) return;
    const identity = str(hint.item_code).trim();
    if (hasMedia(mediaSeen(), identity, title)) return;
    items.push({
      kind: 'media',
      title,
      group_code: str(hint.group_code).trim().toUpperCase() || 'VID',
      channel: '',
      format: '',
      data: { source, item_code: identity },
    });
  };
  for (const hint of workHints(input.sections)) pushMedia(hint, 'mp07');
  for (const hint of (input.services ?? []).filter((s) => s.included !== false)) pushMedia(hint, 'quote');

  const funnel = funnelRecord(input.sections);
  for (const [key, label] of FUNNEL_ROWS) {
    const target = parseLooseNumber(funnel[key]);
    if (target == null) continue;
    if (hasCrm(existing, key, label)) continue;
    items.push({
      kind: 'crm',
      title: label,
      group_code: 'CRM',
      channel: '',
      format: '',
      data: { target, actual: null, qualified: null, converted: null, period: '', source: 'mp06', funnel_key: key },
    });
  }

  const kpis: SeedKpiDraft[] = [];
  const kpiContent = sectionContent(input.sections, 'kpi');
  const mpNamed = asRows(kpiContent.kpis).filter((k) => str(k.name).trim());
  const mpExtra = asRows(kpiContent.kpis_extra).filter((k) => str(k.name).trim());
  if (mpNamed.length || mpExtra.length) {
    const pushMp = (kpi: Record<string, unknown>, groupFallback: string) => {
      const name = str(kpi.name).trim();
      if (hasKpi(input.existingKpis, name, ['mp', 'estimate'])) return;
      kpis.push({
        source: 'mp',
        group_name: str(kpi.group).trim() || groupFallback,
        name,
        unit: str(kpi.unit).trim(),
        target: str(kpi.target).trim(),
        target_num: parseLooseNumber(kpi.target),
        period: str(kpi.frequency).trim(),
        locked: true,
      });
    };
    for (const kpi of mpNamed) pushMp(kpi, '');
    for (const kpi of mpExtra) pushMp(kpi, 'KPI bổ sung (MP)');
  } else {
    for (const kpi of input.campaignKpis ?? []) {
      const name = str(kpi.name).trim();
      if (!name || hasKpi(input.existingKpis, name)) continue;
      kpis.push({
        source: 'estimate',
        group_name: 'Estimated KPI',
        name,
        unit: str(kpi.unit).trim(),
        target: str(kpi.target).trim(),
        target_num: parseLooseNumber(kpi.target),
        period: '',
        locked: true,
      });
    }
  }

  return { items, kpis };
}

export type MoneyChannel = {
  channel: string;
  planned_vnd: number;
  allocated_vnd: number;
  spent_vnd: number;
  remaining_vnd: number;
  burn_pct: number | null;
};

/** Ads ledger rows are not part of ads actuals. */
export function entryCountsTowardSpend(category: string): boolean {
  return category !== 'ads';
}

export function summarizeExecutionMoney(input: {
  mpRows: Array<Record<string, unknown>>;
  ads: Array<{ channel?: string; title?: string; budget_vnd?: unknown; spend_vnd?: unknown }>;
  nonAdsSpentVnd: number;
  productionPlannedVnd: number;
  capVnd: number | null;
}): {
  ads_planned_vnd: number;
  production_planned_vnd: number;
  total_planned_vnd: number;
  ads_spent_vnd: number;
  production_spent_vnd: number;
  total_spent_vnd: number;
  remaining_vnd: number | null;
  burn_pct: number | null;
  over_cap: boolean;
  over_plan: boolean;
  over_spend_cap: boolean;
  by_channel: MoneyChannel[];
} {
  const channels = new Map<string, { channel: string; planned_vnd: number; allocated_vnd: number; spent_vnd: number }>();
  const keyOf = (value: string) => value.trim().toLowerCase() || 'khác';
  for (const row of input.mpRows) {
    const name = str(row.channel).trim();
    if (!name) continue;
    const key = keyOf(name);
    const cur = channels.get(key) ?? { channel: name, planned_vnd: 0, allocated_vnd: 0, spent_vnd: 0 };
    cur.planned_vnd += millionToVnd(channelBudgetMillion(row));
    channels.set(key, cur);
  }
  let adsSpent = 0;
  for (const ad of input.ads) {
    const name = str(ad.channel || ad.title).trim() || 'Khác';
    const key = keyOf(name);
    const cur = channels.get(key) ?? { channel: name, planned_vnd: 0, allocated_vnd: 0, spent_vnd: 0 };
    cur.allocated_vnd += Math.round(parseLooseNumber(ad.budget_vnd) ?? 0);
    const spend = Math.round(parseLooseNumber(ad.spend_vnd) ?? 0);
    cur.spent_vnd += spend;
    adsSpent += spend;
    channels.set(key, cur);
  }
  const byChannel = [...channels.values()]
    .filter((c) => c.planned_vnd > 0 || c.allocated_vnd > 0 || c.spent_vnd > 0)
    .map((c) => {
      const base = c.planned_vnd || c.allocated_vnd;
      return { ...c, remaining_vnd: base - c.spent_vnd, burn_pct: pct(c.spent_vnd, base) };
    });
  const adsPlanned = byChannel.reduce((sum, c) => sum + (c.planned_vnd || c.allocated_vnd), 0);
  const productionPlanned = Math.max(0, Math.round(input.productionPlannedVnd) || 0);
  const productionSpent = Math.max(0, Math.round(input.nonAdsSpentVnd) || 0);
  const totalPlanned = adsPlanned + productionPlanned;
  const totalSpent = adsSpent + productionSpent;
  const cap = input.capVnd != null && input.capVnd > 0 ? input.capVnd : null;
  const base = cap ?? totalPlanned;
  return {
    ads_planned_vnd: adsPlanned,
    production_planned_vnd: productionPlanned,
    total_planned_vnd: totalPlanned,
    ads_spent_vnd: adsSpent,
    production_spent_vnd: productionSpent,
    total_spent_vnd: totalSpent,
    remaining_vnd: base ? base - totalSpent : null,
    burn_pct: pct(totalSpent, base),
    over_cap: cap != null && totalPlanned > cap,
    over_plan: totalPlanned > 0 && totalSpent > totalPlanned,
    over_spend_cap: cap != null && totalSpent > cap,
    by_channel: byChannel,
  };
}

export function needsOverspendConfirm(input: {
  nextSpend: number;
  planned: number;
  previousSpend?: number;
  confirmed?: boolean;
}): boolean {
  if (input.confirmed) return false;
  if (input.previousSpend != null && input.nextSpend === input.previousSpend) return false;
  return input.nextSpend > input.planned;
}

export function needsCapConfirm(input: {
  nextTotalSpent: number;
  planned: number;
  cap: number | null;
  confirmed?: boolean;
}): boolean {
  if (input.confirmed) return false;
  if (input.cap != null && input.cap > 0 && input.nextTotalSpent > input.cap) return true;
  return input.planned > 0 && input.nextTotalSpent > input.planned;
}
