import { acceptDueAt, addBusinessHours, businessCalendar } from '../leads-funnel/business-hours.util';
import {
  IMPL_LEADER_ACCEPT_MINUTES,
  IMPL_PLAN_SLA_HOURS,
  implPlanSlaDueAt,
  isInviteStale,
  leaderInviteExpiresAt,
  pickNextLeaderStaff,
  resolveCanAccept,
  resolveCanCeoAssign,
} from './impl-project-rr.util';

function ict(y: number, m: number, d: number, hh: number, mm: number): Date {
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - 7 * 60 * 60 * 1000);
}

describe('Flow B SLA helpers', () => {
  const cal = businessCalendar('marketing');

  it('invite expiry uses +15 working minutes', () => {
    const now = ict(2026, 11, 11, 10, 0);
    const due = leaderInviteExpiresAt(now, cal);
    expect(due.toISOString()).toBe(acceptDueAt(now, IMPL_LEADER_ACCEPT_MINUTES, cal).toISOString());
  });

  it('plan SLA uses +4 working hours from accept', () => {
    const now = ict(2026, 11, 11, 10, 0);
    const due = implPlanSlaDueAt(now, cal);
    expect(due.toISOString()).toBe(addBusinessHours(now, IMPL_PLAN_SLA_HOURS, cal).toISOString());
  });
});

describe('pickNextLeaderStaff', () => {
  it('skips already invited staff in order', () => {
    expect(pickNextLeaderStaff([3, 7, 9], [])).toBe(3);
    expect(pickNextLeaderStaff([3, 7, 9], [3])).toBe(7);
    expect(pickNextLeaderStaff([3, 7, 9], [3, 7, 9])).toBeNull();
  });
});

describe('permissions', () => {
  it('CEO can assign in Flow B states', () => {
    expect(resolveCanCeoAssign('CHO_CEO_PHAN_CONG', true)).toBe(true);
    expect(resolveCanCeoAssign('CHO_TRIEN_KHAI', true)).toBe(true);
    expect(resolveCanCeoAssign('DA_NHAN_LEADER', true)).toBe(true);
    expect(resolveCanCeoAssign('CHO_CEO_PHAN_CONG', false)).toBe(false);
  });

  it('accept only for current invitee with unexpired pending invite', () => {
    const now = new Date('2026-11-11T03:00:00.000Z');
    const exp = new Date(now.getTime() + 60_000).toISOString();
    expect(resolveCanAccept(5, 'pending', exp, 5, now)).toBe(true);
    expect(resolveCanAccept(5, 'pending', exp, 6, now)).toBe(false);
    expect(resolveCanAccept(5, 'pending', new Date(now.getTime() - 1).toISOString(), 5, now)).toBe(false);
    expect(isInviteStale('pending', new Date(now.getTime() - 1).toISOString(), now)).toBe(true);
    expect(isInviteStale('expired', exp, now)).toBe(true);
  });
});