import { createHash } from 'crypto';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/** Stable hash of a full-report snapshot. closedAt is excluded so a recompute can detect data changes. */
export function fullSnapshotHash(snapshot: { closedAt?: string } & Record<string, unknown>): string {
  const { closedAt: _closedAt, ...rest } = snapshot;
  return createHash('sha256').update(JSON.stringify(canonical(rest))).digest('hex');
}
