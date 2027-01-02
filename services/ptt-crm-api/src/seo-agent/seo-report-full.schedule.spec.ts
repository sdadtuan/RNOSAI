import { isFirstThreeWeekdaysOfMonth } from './seo-report-full.schedule';

describe('draft schedule window', () => {
  it('uses the first three weekdays in Vietnam time and skips the weekend', () => {
    // 2027-01-01 is Friday. Next weekdays are 2027-01-04 and 2027-01-05.
    expect(isFirstThreeWeekdaysOfMonth(new Date('2027-01-01T08:00:00+07:00'))).toBe(true);
    expect(isFirstThreeWeekdaysOfMonth(new Date('2027-01-02T08:00:00+07:00'))).toBe(false);
    expect(isFirstThreeWeekdaysOfMonth(new Date('2027-01-04T08:00:00+07:00'))).toBe(true);
    expect(isFirstThreeWeekdaysOfMonth(new Date('2027-01-05T08:00:00+07:00'))).toBe(true);
    expect(isFirstThreeWeekdaysOfMonth(new Date('2027-01-06T08:00:00+07:00'))).toBe(false);
  });

  it('does not use the UTC date when Vietnam is already the next day', () => {
    expect(isFirstThreeWeekdaysOfMonth(new Date('2026-12-31T18:30:00Z'))).toBe(true);
  });
});
