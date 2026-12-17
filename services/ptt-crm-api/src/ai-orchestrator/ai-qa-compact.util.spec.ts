import { compactForQa, compactQuoteForQa } from './ai-qa-compact.util';

describe('QA compaction', () => {
  it('drops quote narrative and keeps totals', () => {
    const q = compactQuoteForQa({ narrative: 'x'.repeat(3000), total_vnd: 23940360, lines_subtotal_vnd: 22167000, vat_vnd: 1773360 }) as Record<string, unknown>;
    expect(q.narrative).toBeUndefined();
    expect(q.total_vnd).toBe(23940360);
    expect(q.lines_subtotal_vnd).toBe(22167000);
  });
  it('shortens long strings and drops narratives recursively', () => {
    const out = compactForQa({ contract: { narrative: 'n', body: 'b'.repeat(900) }, list: ['ok'] }) as { contract: Record<string, unknown>; list: string[] };
    expect(out.contract.narrative).toBeUndefined();
    expect(String(out.contract.body).length).toBeLessThan(520);
    expect(out.list).toEqual(['ok']);
  });
});
