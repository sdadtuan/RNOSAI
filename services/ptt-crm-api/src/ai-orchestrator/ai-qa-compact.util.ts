/**
 * Keep QA requests within Groq's 8k tokens/minute budget.
 * Drops bulky prose (narratives) and long strings; keeps codes, prices, totals and lists.
 */
export function compactQuoteForQa(quote: unknown): unknown {
  if (!quote || typeof quote !== 'object') return quote;
  const q = { ...(quote as Record<string, unknown>) };
  delete q.narrative;
  if (typeof q.rationale === 'string' && q.rationale.length > 400) q.rationale = q.rationale.slice(0, 400) + '…';
  return q;
}

export function compactForQa(v: unknown, maxStr = 500): unknown {
  if (typeof v === 'string') return v.length > maxStr ? v.slice(0, maxStr) + '…' : v;
  if (Array.isArray(v)) return v.map((x) => compactForQa(x, maxStr));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'narrative' || k === 'proposal_narrative') continue;
      out[k] = compactForQa(val, maxStr);
    }
    return out;
  }
  return v;
}
