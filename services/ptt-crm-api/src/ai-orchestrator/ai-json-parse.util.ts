/** Lenient JSON object parse: strips code fences / prose around the object. */
export function parseJsonObjectLenient(content: string): Record<string, unknown> | null {
  const fence = String.fromCharCode(96).repeat(3);
  let t = String(content ?? '').trim();
  if (t.startsWith(fence)) {
    t = t.slice(3).replace(/^json/i, '').trim();
  }
  if (t.endsWith(fence)) t = t.slice(0, -3).trim();
  const tryParse = (x: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(x) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(t);
  if (direct) return direct;
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    const slice = t.slice(a, b + 1);
    const p = tryParse(slice);
    if (p) return p;
    return tryParse(slice.replace(/,\s*([}\]])/g, '$1'));
  }
  return null;
}
