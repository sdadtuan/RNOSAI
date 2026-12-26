/**
 * Numeric coercion for values written to Postgres columns.
 * Lighthouse and PageSpeed return fractional milliseconds (e.g. 1970.0098), which Postgres
 * rejects for INT columns with "invalid input syntax for type integer".
 */

const PG_INT_MIN = -2147483648;
const PG_INT_MAX = 2147483647;

/** Whole number for an INT column. null, undefined, blank, NaN and out-of-range values become null. Floats are rounded. */
export function toIntOrNull(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value === 'boolean') return null;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(number)) return null;
  const rounded = Math.round(number);
  if (rounded < PG_INT_MIN || rounded > PG_INT_MAX) return null;
  return rounded;
}

/** Same as toIntOrNull for an INT NOT NULL DEFAULT 0 column. */
export function toIntOrZero(value: unknown): number {
  return toIntOrNull(value) ?? 0;
}

/** Fixed-scale number for a NUMERIC(p, digits) column. null and non-finite values become null. */
export function toDecimalOrNull(value: unknown, digits: number): number | null {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

/** Milliseconds for lcp_ms, inp_ms, crux_lcp_p75_ms and crux_inp_p75_ms (all INT). */
export const roundMs = toIntOrNull;
