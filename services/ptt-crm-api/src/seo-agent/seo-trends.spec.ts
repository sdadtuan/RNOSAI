import { assertCompareLabel, defaultCompare, parseTrendsCsv, parseTrendsSeries, trendsWindow } from './seo-trends';

describe('GĐ2-E trends', () => {
  it('requires a comparison period and defaults to the same month last year', () => {
    expect(defaultCompare('2026-12')).toEqual({ label: '2026-12 so với 2025-12', from: '2025-12-01', to: '2025-12-31' });
    expect(() => assertCompareLabel('')).toThrow('compare_period_required');
    expect(assertCompareLabel('2026-12 so với 2025-12')).toBe('2026-12 so với 2025-12');
  });

  it('treats an empty Trends payload as missing data', () => {
    expect(parseTrendsSeries(JSON.stringify({ tasks: [{ result: [] }] }))).toBeNull();
    expect(parseTrendsSeries('not-json')).toBeNull();
  });

  it('parses a Trends CSV into a series and asks for about 12 months', () => {
    expect(parseTrendsCsv('keyword,value\nspa,10\nmassage,4')).toEqual([
      { keyword: 'spa', date: null, value: 10 },
      { keyword: 'massage', date: null, value: 4 },
    ]);
    expect(trendsWindow('2026-12')).toEqual({ date_from: '2026-01-01', date_to: '2026-12-31' });
  });
});

