import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/**
 * Content Agent E2 (TC.1) rules with no I/O: flag, channels, weights, input checks and the calendar proposal.
 * Same rules as ptt_meta/content_planning.py; content-planning.rules.spec.ts pins the proposal to the Python output.
 *
 * Channels: the API says facebook_page / instagram, the E1 tables store fb_page / ig (FR-18.12: nothing else).
 * Weights: the API says weight_pct (0..100), content_pillars stores target_share (0..1).
 */

export const CONTENT_PLANNING_FLAG = 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED';
export const CONTENT_PLANNING_DISABLED = 'content_planning_disabled';
export const CALENDAR_MANAGE_CAP = 'content_calendar:manage';
/** Read-only access to pillars, calendar and templates (account manager). */
export const CALENDAR_VIEW_CAP = 'meta_intelligence:view';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const CHANNEL_TO_DB: Readonly<Record<string, string>> = { facebook_page: 'fb_page', instagram: 'ig' };
export const CHANNEL_FROM_DB: Readonly<Record<string, string>> = { fb_page: 'facebook_page', ig: 'instagram' };
export const OBJECTIVES = ['awareness', 'engagement', 'lead', 'sales'] as const;
export const FORMATS = ['post', 'photo', 'carousel', 'reel', 'story'] as const;
export const SLOT_STATUSES = ['proposed', 'planned', 'approved'] as const;
export const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const MAX_RANGE_DAYS = 92;
export const MAX_POSTS_PER_WEEK = 21;

export function contentPlanningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_PLANNING_FLAG, env, TRUTHY.has((env[CONTENT_PLANNING_FLAG] ?? '').trim().toLowerCase()));
}

/** A refused call. `status` is the HTTP status the controller answers with. */
export class PlanningError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export function channelToDb(value: unknown): string {
  if (typeof value !== 'string' || !(value in CHANNEL_TO_DB)) throw new PlanningError('channel_not_supported', 400, String(value));
  return CHANNEL_TO_DB[value];
}

export function uuid(name: string, value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!UUID_RE.test(text)) throw new PlanningError('invalid_id', 400, name);
  return text.toLowerCase();
}

export function text(name: string, value: unknown, maxLen = 200, required = true): string | null {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    if (required) throw new PlanningError('required', 400, name);
    return null;
  }
  if (typeof value !== 'string') throw new PlanningError('invalid_text', 400, name);
  const out = value.trim();
  if (out.length > maxLen) throw new PlanningError('too_long', 400, name);
  return out;
}

export function choice<T extends string>(name: string, value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new PlanningError('invalid_value', 400, name);
  return value as T;
}

export function intIn(name: string, value: unknown, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) {
    throw new PlanningError('invalid_value', 400, name);
  }
  return value;
}

/** weight_pct -> target_share, or null when not given. */
export function weightToShare(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const pct = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  const hundredths = pct * 100;
  const rounded = Math.round(hundredths);
  // pct * 100 is not exact in binary floating point (8.2 * 100 !== 820). Compare with a tolerance
  // far smaller than 0.01 so a third decimal is still refused.
  if (!Number.isFinite(pct) || pct < 0 || pct > 100 || Math.abs(hundredths - rounded) > 1e-7) {
    throw new PlanningError('invalid_weight', 400, 'weight_pct');
  }
  return rounded / 10000;
}

export function shareToWeight(share: unknown): number | null {
  if (share === null || share === undefined) return null;
  return Math.round(Number(share) * 100 * 100) / 100;
}

export function zone(value: unknown): string {
  const tz = text('timezone', value ?? DEFAULT_TIMEZONE, 64) as string;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new PlanningError('invalid_timezone', 400, tz);
  }
  return tz;
}

/** ISO timestamp with an offset -> Date. */
export function instant(name: string, value: unknown): Date {
  if (typeof value !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(value.trim())) {
    throw new PlanningError(typeof value === 'string' ? 'datetime_needs_offset' : 'invalid_datetime', 400, name);
  }
  const textValue = value.trim();
  const datePart = textValue.slice(0, 10);
  try {
    day(name, datePart);
  } catch {
    throw new PlanningError('invalid_datetime', 400, name);
  }
  const parsed = new Date(textValue);
  if (Number.isNaN(parsed.getTime())) throw new PlanningError('invalid_datetime', 400, name);
  return parsed;
}

export function day(name: string, value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new PlanningError('invalid_date', 400, name);
  }
  const [year, month, date] = value.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, date));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== date) {
    throw new PlanningError('invalid_date', 400, name);
  }
  return value;
}

export function examples(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) throw new PlanningError('invalid_value', 400, 'examples');
  return value.map((item) => text('examples', item, 500) as string);
}

// ---- time zone helpers (no dependency; Node ships the IANA database) ------------------------------------------

function offsetMs(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Local wall time (date + HH:MM in tz) -> UTC Date. */
export function zonedToUtc(dayText: string, hh: number, mm: number, tz: string): Date {
  const [y, m, d] = dayText.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let guess = wall - offsetMs(wall, tz);
  guess = wall - offsetMs(guess, tz);
  return new Date(guess);
}

/** Local midnight of a date in tz -> UTC Date. */
export function zonedMidnight(dayText: string, tz: string): Date {
  return zonedToUtc(dayText, 0, 0, tz);
}

function addDays(dayText: string, n: number): string {
  const [y, m, d] = dayText.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function isoWeekday(dayText: string): number {
  const [y, m, d] = dayText.split('-').map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
}

/** Local wall time text with offset, e.g. 2027-03-01T09:00:00+07:00. */
export function localText(utc: Date, tz: string): string {
  const off = offsetMs(utc.getTime(), tz);
  const shifted = new Date(utc.getTime() + off).toISOString().slice(0, 19);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off) / 60000;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// ---- proposal ---------------------------------------------------------------------------------------------------

export interface ProposalPillar {
  id: string;
  name: string;
  objective: string;
  target_share: number | null;
}

export interface SeasonRow {
  date_from: string;
  date_to: string;
  label: string;
}

export interface ProposalInput {
  date_from: unknown;
  date_to: unknown;
  timezone?: unknown;
  channels: unknown;
  posts_per_week: unknown;
  post_times: unknown;
  weekdays: unknown;
  pillars: ProposalPillar[];
  seasonality?: SeasonRow[];
  campaign_ref?: string | null;
}

export interface ProposedSlot {
  channel: string;
  planned_at: string;
  planned_local: string;
  timezone: string;
  pillar_id: string | null;
  pillar_name: string | null;
  objective: string | null;
  campaign_ref: string | null;
  seasonality: string[];
  status: 'proposed';
}

/**
 * Same algorithm as build_proposal in ptt_meta/content_planning.py:
 * - days in [date_from, date_to] whose ISO weekday is in weekdays;
 * - posts_per_week[channel] slots per 7-day block counted from date_from, spread evenly over the block's days, extra
 *   slots on the next post time;
 * - pillar of slot n = largest deficit (share x (n + 1) - given), ties by name; unweighted pillars share the rest;
 * - seasonality labels of the slot's local date. Every slot is 'proposed'.
 */
export function buildProposal(input: ProposalInput): ProposedSlot[] {
  const dateFrom = day('date_from', input.date_from);
  const dateTo = day('date_to', input.date_to);
  const tz = zone(input.timezone);
  if (dateTo < dateFrom) throw new PlanningError('invalid_range', 400, 'date_to before date_from');
  const span = Math.round((Date.parse(`${dateTo}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86400000) + 1;
  if (span > MAX_RANGE_DAYS) throw new PlanningError('range_too_long', 400, String(MAX_RANGE_DAYS));
  if (!Array.isArray(input.channels) || input.channels.length === 0) throw new PlanningError('required', 400, 'channels');
  const channels = input.channels.map((c) => {
    channelToDb(c);
    return c as string;
  });
  if (new Set(channels).size !== channels.length) throw new PlanningError('invalid_value', 400, 'channels');
  if (!Array.isArray(input.post_times) || input.post_times.length === 0) throw new PlanningError('required', 400, 'post_times');
  const times = input.post_times.map((t) => {
    const match = HHMM.exec(String(t));
    if (!match) throw new PlanningError('invalid_time', 400, String(t));
    return [Number(match[1]), Number(match[2])] as const;
  });
  if (!Array.isArray(input.weekdays)) throw new PlanningError('required', 400, 'weekdays');
  const weekdays = [...new Set(input.weekdays.map((d) => intIn('weekdays', d, 1, 7)))].sort((a, b) => a - b);
  if (weekdays.length === 0) throw new PlanningError('required', 400, 'weekdays');
  const perWeek = (input.posts_per_week ?? {}) as Record<string, unknown>;
  const counts = new Map<string, number>();
  for (const channel of channels) {
    if (!(channel in perWeek)) throw new PlanningError('required', 400, `posts_per_week.${channel}`);
    counts.set(channel, intIn(`posts_per_week.${channel}`, perWeek[channel], 0, MAX_POSTS_PER_WEEK));
  }
  const seasonality = input.seasonality ?? [];

  const slots: ProposedSlot[] = [];
  for (const channel of channels) {
    let perChannel = 0;
    let blockStart = dateFrom;
    while (blockStart <= dateTo) {
      const blockEndRaw = addDays(blockStart, 6);
      const blockEnd = blockEndRaw < dateTo ? blockEndRaw : dateTo;
      const days: string[] = [];
      for (let d = blockStart; d <= blockEnd; d = addDays(d, 1)) if (weekdays.includes(isoWeekday(d))) days.push(d);
      const n = counts.get(channel) ?? 0;
      if (days.length > 0 && n > 0) {
        for (let k = 0; k < n; k += 1) {
          const dayText = n <= days.length ? days[Math.floor((k * days.length) / n)] : days[k % days.length];
          const lap = n <= days.length ? 0 : Math.floor(k / days.length);
          const [hh, mm] = times[lap % times.length];
          const utc = zonedToUtc(dayText, hh, mm, tz);
          const pillar = pickPillar(input.pillars, perChannel);
          slots.push({
            channel,
            planned_at: utc.toISOString(),
            planned_local: localText(utc, tz),
            timezone: tz,
            pillar_id: pillar?.id ?? null,
            pillar_name: pillar?.name ?? null,
            objective: pillar?.objective ?? null,
            campaign_ref: input.campaign_ref ?? null,
            seasonality: seasonality.filter((s) => s.date_from <= dayText && dayText <= s.date_to).map((s) => s.label),
            status: 'proposed',
          });
          perChannel += 1;
        }
      }
      blockStart = addDays(blockEnd, 1);
    }
  }
  slots.sort((a, b) => (a.planned_at < b.planned_at ? -1 : a.planned_at > b.planned_at ? 1 : a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0));
  return slots;
}

function shares(pillars: ProposalPillar[]): Array<[ProposalPillar, number]> {
  const ordered = [...pillars].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (ordered.length === 0) return [];
  const weighted = ordered.filter((p) => p.target_share !== null);
  const total = weighted.reduce((sum, p) => sum + Number(p.target_share), 0);
  const rest = Math.max(0, 1 - total);
  const unweighted = ordered.length - weighted.length;
  return ordered.map((p) => {
    if (p.target_share !== null) return [p, total <= 1 ? Number(p.target_share) : Number(p.target_share) / total];
    return [p, rest > 0 ? rest / unweighted : 1 / ordered.length];
  });
}

function pickPillar(pillars: ProposalPillar[], index: number): ProposalPillar | null {
  const list = shares(pillars);
  if (list.length === 0) return null;
  const given = new Map(list.map(([p]) => [p.id, 0]));
  let chosen = list[0][0];
  for (let n = 0; n <= index; n += 1) {
    let best: [number, ProposalPillar] | null = null;
    for (const [p, share] of list) {
      const deficit = share * (n + 1) - (given.get(p.id) ?? 0);
      if (best === null || deficit > best[0]) best = [deficit, p];
    }
    chosen = (best as [number, ProposalPillar])[1];
    given.set(chosen.id, (given.get(chosen.id) ?? 0) + 1);
  }
  return chosen;
}
