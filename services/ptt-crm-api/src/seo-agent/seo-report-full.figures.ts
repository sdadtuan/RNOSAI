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

export function wf05Engines(snapshot: FullReportSnapshot): Wf05Engine[] {
  const ai = payload<{ wf05?: { engines?: Array<{ engine?: string; results?: number | null; brandMentioned?: number | null; ownDomainCited?: number | null }> } }>(snapshot, 'ai');
  return (ai?.wf05?.engines ?? [])
    .filter((row) => row.engine)
    .map((row) => ({
      engine: String(row.engine),
      results: Number(row.results ?? 0),
      brandMentioned: Number(row.brandMentioned ?? 0),
      ownDomainCited: Number(row.ownDomainCited ?? 0),
    }));
}

export function wf05Display(engine: Wf05Engine): string {
  return `${engine.engine}: ${engine.results} kết quả, nhắc thương hiệu ${engine.brandMentioned}, trích domain ${engine.ownDomainCited}`;
}

export function mappingCount(snapshot: FullReportSnapshot): number | null {
  const mapping = payload<{ approved?: unknown[] }>(snapshot, 'mapping');
  return mapping?.approved ? mapping.approved.length : null;
}

export function profileCount(snapshot: FullReportSnapshot): number | null {
  const profiles = payload<{ comparison?: unknown[] }>(snapshot, 'profiles');
  return profiles?.comparison ? profiles.comparison.length : null;
}

export function auditCount(snapshot: FullReportSnapshot): number | null {
  const content = payload<{ audit?: unknown[] }>(snapshot, 'content');
  return content?.audit ? content.audit.length : null;
}

export function gapCount(snapshot: FullReportSnapshot): number | null {
  const metrics = payload<{ gaps?: unknown[] }>(snapshot, 'metrics');
  return metrics?.gaps ? metrics.gaps.length : null;
}

function walk(value: unknown, out: Set<number>): void {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(value);
    return;
  }
  if (typeof value === 'string' && /^-?\d+(?:[.,]\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim().replace(',', '.'));
    if (Number.isFinite(parsed)) out.add(parsed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) walk(item, out);
  }
}

/** Number keys in the same form `findUnverifiedNumbers` compares. */
export function snapshotNumberKeys(snapshot: FullReportSnapshot): string[] {
  const raw = new Set<number>();
  walk(snapshot.values.map((row) => row.value), raw);
  walk(snapshot.sources.map((row) => row.payload), raw);
  walk(snapshot.acceptance, raw);
  walk(snapshot.contentQuality, raw);
  walk(snapshot.health, raw);
  walk(snapshot.indexRate, raw);
  const keys = new Set<string>();
  for (const n of raw) {
    keys.add(n.toFixed(2));
    keys.add(Math.round(n).toFixed(2));
    keys.add((Math.round(n * 10) / 10).toFixed(2));
  }
  return [...keys];
}
