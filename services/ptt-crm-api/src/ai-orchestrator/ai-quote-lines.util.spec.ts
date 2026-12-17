import { collectServiceRefs, monthsFromText, parseServiceRef } from './ai-quote-lines.util';

const groups = new Set(['ADS', 'BI', 'CS', 'SEO']);

describe('AI quote price-list resolution', () => {
  it('parses item ids, item codes, group codes and legacy slugs', () => {
    expect(parseServiceRef('item:676', groups)).toMatchObject({ kind: 'item', id: 676 });
    expect(parseServiceRef('bi-01-01', groups)).toMatchObject({ kind: 'item_code', code: 'BI-01-01' });
    expect(parseServiceRef('ads', groups)).toMatchObject({ kind: 'group', code: 'ADS' });
    expect(parseServiceRef('facebook-ads', groups)).toMatchObject({ kind: 'group', code: 'ADS' });
    expect(parseServiceRef('Quản lý Fanpage', groups)).toMatchObject({ kind: 'unknown' });
  });

  it('uses explicit catalog item picks from the brief and de-duplicates', () => {
    const refs = collectServiceRefs(
      { presalesSlug: 'item:676', briefSlug: 'item:676', interested: ['item:676', 'item:677', 'item:677', 'Quản lý Fanpage'] },
      groups,
    );
    expect(refs.map((r) => r.raw)).toEqual(['item:676', 'item:677']);
  });

  it('falls back to the deal service slug when interested services are free text', () => {
    const refs = collectServiceRefs(
      { presalesSlug: 'facebook-ads', briefSlug: 'facebook-ads', interested: ['Quản lý Fanpage Facebook & Instagram'] },
      groups,
    );
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ kind: 'group', code: 'ADS' });
  });

  it('keeps unknown slugs so they can be reported as missing', () => {
    const refs = collectServiceRefs({ presalesSlug: 'dich-vu-la', interested: [] }, groups);
    expect(refs[0]).toMatchObject({ kind: 'unknown', raw: 'dich-vu-la' });
  });

  it('reads months from timeline text', () => {
    expect(monthsFromText('05/01/2027 – 31/03/2027 (3 tháng)')).toBe(3);
    expect(monthsFromText('Ngay trong tháng')).toBeNull();
  });
});

import { isTransientLlmError } from './ai-sales-brief.util';

describe('all-providers-failed retry classification', () => {
  it('retries when the failover summary is marked transient even if another provider is out of credit', () => {
    expect(isTransientLlmError('Tất cả AI dự phòng đều lỗi: Groq: LLM HTTP 429 TPM | ChatGPT: no credits remaining [transient-all]')).toBe(true);
    expect(isTransientLlmError('Tất cả AI dự phòng đều lỗi: ChatGPT: no credits remaining')).toBe(false);
  });
});
