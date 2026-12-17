import { timingSafeEqual } from 'node:crypto';

export const INTERNAL_KEY_HEADER = 'x-ptt-internal-key';

export function readInternalKeyHeader(headers: Record<string, unknown>): string {
  const raw = headers[INTERNAL_KEY_HEADER] ?? headers['X-PTT-Internal-Key'];
  return String(raw ?? '').trim();
}

/** Constant-time compare; empty expected or provided always fails. */
export function internalKeyMatches(provided: string, expected: string | null | undefined): boolean {
  const exp = String(expected ?? '').trim();
  const got = String(provided ?? '').trim();
  if (!exp || !got) return false;
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(exp, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}