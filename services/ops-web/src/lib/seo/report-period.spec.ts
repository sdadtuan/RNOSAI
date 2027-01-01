import { describe, expect, it } from 'vitest';
import { previousSeoReportPeriod } from './report-period';

describe('SEO report default period', () => {
  it('uses the previous month in Vietnam time', () => {
    expect(previousSeoReportPeriod(new Date('2027-01-01T00:30:00+07:00'))).toBe('2026-12');
    expect(previousSeoReportPeriod(new Date('2026-12-31T23:30:00+07:00'))).toBe('2026-11');
    expect(previousSeoReportPeriod(new Date('2027-01-01T00:30:00Z'))).toBe('2026-12');
  });
});
