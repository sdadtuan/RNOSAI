import { cronMatchesVn, nextCronRunVn, vnClock } from './cron-vn.util';

describe('cron in Asia/Ho_Chi_Minh', () => {
  it('treats 02:00 UTC as 09:00 ICT', () => {
    const at = new Date('2026-01-15T02:00:00.000Z');
    expect(vnClock(at)).toMatchObject({ hour: 9, minute: 0 });
    expect(cronMatchesVn('0 9 * * *', at)).toBe(true);
    expect(cronMatchesVn('0 9 * * *', new Date('2026-01-15T09:00:00.000Z'))).toBe(false);
  });

  it('schedules the next 09:00 ICT, not 09:00 UTC', () => {
    const from = new Date('2026-01-15T01:59:00.000Z');
    const next = nextCronRunVn('0 9 * * *', from);
    expect(next.toISOString()).toBe('2026-01-15T02:00:00.000Z');
    expect(vnClock(next).hour).toBe(9);
  });
});
