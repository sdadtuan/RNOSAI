import { assertCompareLabel, defaultCompare, parseTrendsSeries } from './seo-trends';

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
});
