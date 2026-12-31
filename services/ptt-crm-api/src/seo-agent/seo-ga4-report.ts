export interface Ga4MetricTotals {
  sessions: number;
  engagedSessions: number;
  engagementRate: number | null;
  eventCount: number;
  keyEvents: number;
}

export interface Ga4ChannelRow {
  channel: string;
  sessions: number;
  engagedSessions: number;
  engagementRate: number | null;
  eventCount: number;
  keyEvents: number;
}

export interface Ga4Report {
  flagOn: boolean;
  period: string;
  synced: boolean;
  reason: string | null;
  channels: Ga4ChannelRow[];
  channelTotals: Ga4MetricTotals | null;
  propertyTotals: Ga4MetricTotals | null;
  reconciled: boolean | null;
  reconcileNote: string | null;
  previousPropertySessions: number | null;
  sessionsChangeLabel: string | null;
}

function sum(rows: Array<{ sessions: number; engagedSessions: number; eventCount: number; keyEvents: number }>): Ga4MetricTotals {
  const sessions = rows.reduce((total, row) => total + row.sessions, 0);
  const engagedSessions = rows.reduce((total, row) => total + row.engagedSessions, 0);
  return {
    sessions,
    engagedSessions,
    engagementRate: sessions > 0 ? engagedSessions / sessions : null,
    eventCount: rows.reduce((total, row) => total + row.eventCount, 0),
    keyEvents: rows.reduce((total, row) => total + row.keyEvents, 0),
  };
}

function sameTotals(left: Ga4MetricTotals, right: Ga4MetricTotals): boolean {
  return left.sessions === right.sessions
    && left.engagedSessions === right.engagedSessions
    && left.eventCount === right.eventCount
    && left.keyEvents === right.keyEvents;
}

/** Q10 for GA4 session change. null means no previous period, so no growth label. */
export function sessionsChangeLabel(current: number | null, previous: number | null): string | null {
  if (current == null || previous == null) return null;
  if (current < 30 || previous < 30) return 'chưa đủ mẫu';
  const pct = Math.round(((current - previous) / previous) * 1000) / 10;
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

export function buildGa4Report(input: {
  flagOn: boolean;
  period: string;
  channels: Array<{ channel: string; sessions: number; engagedSessions: number; eventCount: number; keyEvents: number }>;
  propertyDays: Array<{ sessions: number; engagedSessions: number; eventCount: number; keyEvents: number }>;
  previousPropertySessions: number | null;
}): Ga4Report {
  if (!input.flagOn) {
    return {
      flagOn: false,
      period: input.period,
      synced: false,
      reason: null,
      channels: [],
      channelTotals: null,
      propertyTotals: null,
      reconciled: null,
      reconcileNote: null,
      previousPropertySessions: null,
      sessionsChangeLabel: null,
    };
  }
  if (!input.propertyDays.length) {
    return {
      flagOn: true,
      period: input.period,
      synced: false,
      reason: 'Chưa có dữ liệu. Lý do: GA4 chưa đồng bộ.',
      channels: [],
      channelTotals: null,
      propertyTotals: null,
      reconciled: null,
      reconcileNote: null,
      previousPropertySessions: input.previousPropertySessions,
      sessionsChangeLabel: null,
    };
  }
  const byChannel = new Map<string, { channel: string; sessions: number; engagedSessions: number; eventCount: number; keyEvents: number }>();
  for (const row of input.channels) {
    const current = byChannel.get(row.channel) ?? { channel: row.channel, sessions: 0, engagedSessions: 0, eventCount: 0, keyEvents: 0 };
    current.sessions += row.sessions;
    current.engagedSessions += row.engagedSessions;
    current.eventCount += row.eventCount;
    current.keyEvents += row.keyEvents;
    byChannel.set(row.channel, current);
  }
  const channels = [...byChannel.values()]
    .sort((a, b) => b.sessions - a.sessions || a.channel.localeCompare(b.channel))
    .map((row) => ({ ...row, engagementRate: row.sessions > 0 ? row.engagedSessions / row.sessions : null }));
  const channelTotals = sum(channels);
  const propertyTotals = sum(input.propertyDays);
  const reconciled = sameTotals(channelTotals, propertyTotals);
  return {
    flagOn: true,
    period: input.period,
    synced: true,
    reason: null,
    channels,
    channelTotals,
    propertyTotals,
    reconciled,
    reconcileNote: reconciled ? null : 'Tổng kênh khác tổng property. Giữ cả hai số, không tự sửa.',
    previousPropertySessions: input.previousPropertySessions,
    sessionsChangeLabel: sessionsChangeLabel(propertyTotals.sessions, input.previousPropertySessions),
  };
}
