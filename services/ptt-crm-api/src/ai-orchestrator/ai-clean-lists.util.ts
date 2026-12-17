/**
 * Normalise list fields in AI outputs: trim strings, drop empty strings / lone punctuation,
 * drop empty objects, and de-duplicate. Applied before saving and before QA reads the data.
 */
const LIST_KEYS = new Set([
  'kpis', 'needs', 'risks', 'goals', 'missing', 'channels', 'scope_items', 'services_interested',
  'assumptions', 'phases', 'key_terms', 'warnings', 'blocking_issues', 'non_standard_reasons',
  'custom_clause_reasons', 'deliverables', 'recommendations', 'issues', 'next_steps', 'metrics',
]);

function isJunkString(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  // lone punctuation such as "," ";" "-" "."
  return !/[\p{L}\p{N}]/u.test(t);
}

function dedupeKey(v: unknown): string {
  if (typeof v === 'string') return 's:' + v.trim().toLowerCase().replace(/\s+/g, ' ');
  try {
    return 'j:' + JSON.stringify(v);
  } catch {
    return 'x:' + String(v);
  }
}

export function cleanList(list: unknown[]): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    let v = raw;
    if (typeof v === 'string') {
      v = v.trim();
      if (isJunkString(v as string)) continue;
      // LLMs sometimes return objects as JSON strings inside lists.
      if ((v as string).startsWith('{') && (v as string).endsWith('}')) {
        try {
          const parsed = JSON.parse(v as string);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) v = cleanListsDeep(parsed);
        } catch {
          /* keep the string */
        }
      }
    } else if (v === null || v === undefined) {
      continue;
    } else if (typeof v === 'object') {
      v = cleanListsDeep(v);
      if (!Array.isArray(v) && Object.keys(v as Record<string, unknown>).length === 0) continue;
    }
    const k = dedupeKey(v);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

export function cleanListsDeep<T>(value: T): T {
  if (Array.isArray(value)) return cleanList(value) as unknown as T;
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(v) && LIST_KEYS.has(k)) out[k] = cleanList(v.map((x) => (x && typeof x === 'object' ? cleanListsDeep(x) : x)));
    else if (v && typeof v === 'object') out[k] = cleanListsDeep(v);
    else out[k] = typeof v === 'string' && LIST_KEYS.has(k) ? v.trim() : v;
  }
  return out as unknown as T;
}
