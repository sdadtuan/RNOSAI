/** A real UUID. A lookalike with the wrong version or variant is rejected before any cast. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_LOOKALIKE = /^[0-9a-z]{8}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{12}$/i;

export type ClientRef =
  | { kind: 'empty' }
  | { kind: 'invalid_uuid' }
  | { kind: 'uuid'; value: string }
  | { kind: 'code'; value: string };

export function isRecordUuid(value: string | null | undefined): boolean {
  return UUID_RE.test(String(value ?? '').trim());
}

export function classifyClientRef(raw: string | null | undefined): ClientRef {
  const value = String(raw ?? '').trim();
  if (!value) return { kind: 'empty' };
  if (UUID_RE.test(value)) return { kind: 'uuid', value: value.toLowerCase() };
  if (UUID_LOOKALIKE.test(value)) return { kind: 'invalid_uuid' };
  return { kind: 'code', value };
}
