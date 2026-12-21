/** Escape raw newlines/tabs that LLMs sometimes leave inside JSON string values (long Markdown deliverables). */
export function escapeControlCharsInStrings(src: string): string {
  let out = '';
  let inStr = false;
  let esc = false;
  for (const ch of src) {
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}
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
  const repairedDirect = tryParse(escapeControlCharsInStrings(t));
  if (repairedDirect) return repairedDirect;
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    const slice = t.slice(a, b + 1);
    const p = tryParse(slice);
    if (p) return p;
    const noTrailing = slice.replace(/,\s*([}\]])/g, '$1');
    return tryParse(noTrailing) ?? tryParse(escapeControlCharsInStrings(noTrailing));
  }
  return null;
}
