import {
  acceptDueAt,
  addBusinessHours,
  businessCalendar,
  type BusinessCalendar,
} from '../leads-funnel/business-hours.util';

export const IMPL_LEADER_ACCEPT_MINUTES = 15;
export const IMPL_PLAN_SLA_HOURS = 4;

export type ImplInviteStatus = 'pending' | 'accepted' | 'expired' | 'cancelled';

export type ImplInviteRow = {
  id: number;
  project_id: number;
  staff_id: number;
  round_order: number;
  status: ImplInviteStatus;
  invited_at: string;
  expires_at: string;
  responded_at: string | null;
};

export function leaderInviteExpiresAt(
  now: Date,
  cal: BusinessCalendar = businessCalendar('marketing'),
): Date {
  return acceptDueAt(now, IMPL_LEADER_ACCEPT_MINUTES, cal);
}

export function implPlanSlaDueAt(
  from: Date,
  cal: BusinessCalendar = businessCalendar('marketing'),
): Date {
  return addBusinessHours(from, IMPL_PLAN_SLA_HOURS, cal);
}

export function pickNextLeaderStaff(pool: number[], alreadyInvited: number[]): number | null {
  const tried = new Set(alreadyInvited);
  for (const id of pool) {
    if (!tried.has(id)) return id;
  }
  return null;
}

export function resolveCanCeoAssign(status: string, actorIsCeo: boolean): boolean {
  if (!actorIsCeo) return false;
  return status === 'CHO_CEO_PHAN_CONG' || status === 'CHO_TRIEN_KHAI' || status === 'DA_NHAN_LEADER';
}

export function resolveCanAccept(
  inviteStaffId: number | null | undefined,
  inviteStatus: string | null | undefined,
  expiresAtIso: string | null | undefined,
  actorStaffId: number | null,
  now: Date,
): boolean {
  if (!actorStaffId || !inviteStaffId || actorStaffId !== inviteStaffId) return false;
  if (inviteStatus !== 'pending') return false;
  if (expiresAtIso) {
    const exp = new Date(expiresAtIso);
    if (!Number.isNaN(exp.getTime()) && exp.getTime() <= now.getTime()) return false;
  }
  return true;
}

export function isInviteStale(
  inviteStatus: string | null | undefined,
  expiresAtIso: string | null | undefined,
  now: Date,
): boolean {
  if (inviteStatus !== 'pending') return true;
  if (!expiresAtIso) return false;
  const exp = new Date(expiresAtIso);
  return !Number.isNaN(exp.getTime()) && exp.getTime() <= now.getTime();
}