import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { DEFAULT_APPROVAL_TTL_HOURS } from '../automation-engine/automation-engine.repository';

export const SEO_APPROVAL_SETTING_KEY = 'approval_ttl_hours';

/** Same admin setting as the automation engine. 48 only when that setting is absent. */
export function approvalTtlHours(configured: number | null | undefined): number {
  const hours = Number(configured);
  if (Number.isFinite(hours) && hours > 0) return hours;
  return DEFAULT_APPROVAL_TTL_HOURS;
}

export function itemExpiresAt(now: Date, hours: number): Date {
  return new Date(now.getTime() + approvalTtlHours(hours) * 3600 * 1000);
}

export interface AgentDecisionInput {
  positionCode: string | null | undefined;
  status: string;
  expiresAt: Date;
  now: Date;
  decision: 'approved' | 'rejected';
  note: string | null;
}

export interface AgentDecisionResult {
  ok: boolean;
  httpStatus: 200 | 400 | 403 | 409;
  error?: string;
  nextStatus?: 'approved' | 'rejected' | 'expired';
  /** Approving records the decision. It never publishes to a website. */
  siteMutated: false;
}

export function decideAgentItem(input: AgentDecisionInput): AgentDecisionResult {
  if (!isAutomationApprover(input.positionCode)) {
    return { ok: false, httpStatus: 403, error: 'approver_required', siteMutated: false };
  }
  if (input.status === 'expired' || input.expiresAt.getTime() <= input.now.getTime()) {
    return { ok: false, httpStatus: 409, error: 'item_expired', nextStatus: 'expired', siteMutated: false };
  }
  if (input.status !== 'pending') {
    return { ok: false, httpStatus: 409, error: 'item_not_pending', siteMutated: false };
  }
  if (input.decision === 'rejected' && !String(input.note ?? '').trim()) {
    return { ok: false, httpStatus: 400, error: 'decision_note_required', siteMutated: false };
  }
  return { ok: true, httpStatus: 200, nextStatus: input.decision, siteMutated: false };
}
