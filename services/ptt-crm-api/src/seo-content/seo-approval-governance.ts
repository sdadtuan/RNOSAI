import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { isAccountManagerPosition } from '../b2b-projects/b2b-director.util';
import { canTransition } from './seo-content.constants';

export const REAPPROVAL_WARNING = 'Đã chỉnh sửa sau khi duyệt — cần duyệt lại';

const APPROVED_LIKE = new Set(['approved', 'published', 'monitoring']);
const REVIEW_LIKE = new Set(['seo_review', 'aeo_review', 'technical_review', 'client_review']);

export function statusAfterApprovedEdit(current: string): string | null {
  if (APPROVED_LIKE.has(current) || REVIEW_LIKE.has(current)) {
    if (canTransition(current, 'in_writing')) return 'in_writing';
    if (canTransition(current, 'refresh_required')) return 'refresh_required';
    if (canTransition(current, 'seo_review')) return 'seo_review';
  }
  return null;
}

export function latestVersionApproved(input: {
  latestVersionId?: number | null;
  latestVersionNumber?: number | null;
  approvedVersionId?: number | null;
  approvedVersionNumber?: number | null;
  needsReapproval?: boolean | null;
}): boolean {
  if (input.needsReapproval) return false;
  if (input.latestVersionId == null && input.latestVersionNumber == null) {
    return input.approvedVersionId != null || input.approvedVersionNumber != null;
  }
  if (input.approvedVersionId != null && input.latestVersionId != null) {
    return Number(input.approvedVersionId) === Number(input.latestVersionId);
  }
  if (input.approvedVersionNumber != null && input.latestVersionNumber != null) {
    return Number(input.approvedVersionNumber) === Number(input.latestVersionNumber);
  }
  return false;
}

export function publishBlockedReason(input: {
  workflowStatus: string;
  latestVersionId?: number | null;
  latestVersionNumber?: number | null;
  approvedVersionId?: number | null;
  approvedVersionNumber?: number | null;
  needsReapproval?: boolean | null;
}): string | null {
  if (input.needsReapproval) return REAPPROVAL_WARNING;
  if (input.workflowStatus !== 'approved' && input.workflowStatus !== 'published') {
    return null;
  }
  if (!latestVersionApproved(input) && (input.latestVersionId != null || input.latestVersionNumber != null)) {
    return REAPPROVAL_WARNING;
  }
  return null;
}

export function isHighLevelSeoApprover(positionCode: string | null | undefined): boolean {
  return isAutomationApprover(positionCode);
}

export function isRegularSeoApprover(positionCode: string | null | undefined): boolean {
  return isAutomationApprover(positionCode) || isAccountManagerPosition(positionCode);
}

export interface EscalationInput {
  proposalType?: string | null;
  title?: string | null;
  severity?: string | null;
  payload?: Record<string, unknown> | null;
  brief?: Record<string, unknown> | null;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function truthyCost(value: unknown): boolean {
  const n = Number(value);
  return Number.isFinite(n) && n > 0;
}

export function detectSeoEscalation(input: EscalationInput): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const payload = input.payload ?? {};
  const brief = input.brief ?? {};
  const haystack = `${input.proposalType ?? ''} ${input.title ?? ''} ${JSON.stringify(payload)} ${JSON.stringify(brief)}`.toLowerCase();
  const redirects = asList(payload.redirects ?? payload.redirect_rules ?? brief.redirects);
  if (redirects.length >= 3 || /redirect hàng loạt|bulk redirect|redirect_batch/.test(haystack)) {
    reasons.push('Redirect hàng loạt');
  }
  if (
    payload.site_structure_change === true ||
    brief.site_structure_change === true ||
    /cấu trúc site|site structure|ia change|navigation overhaul/.test(haystack)
  ) {
    reasons.push('Thay đổi cấu trúc site lớn');
  }
  if (
    truthyCost(payload.estimated_cost_usd) ||
    truthyCost(payload.cost_usd) ||
    truthyCost(payload.cost) ||
    truthyCost(brief.estimated_cost_usd) ||
    /phát sinh chi phí|paid tool|ngân sách/.test(haystack)
  ) {
    reasons.push('Có phát sinh chi phí');
  }
  if (payload.escalation_required === true || brief.escalation_required === true) {
    reasons.push('Được gắn cờ leo thang');
  }
  return { required: reasons.length > 0, reasons };
}

export function assertApprovalAuthority(input: {
  positionCode?: string | null;
  isBackupApprover?: boolean;
  escalationRequired?: boolean;
}): { ok: true; backup: boolean } | { ok: false; error: string; httpStatus: 403 } {
  const high = isHighLevelSeoApprover(input.positionCode);
  const regular = isRegularSeoApprover(input.positionCode);
  const backup = Boolean(input.isBackupApprover);
  if (!high && !regular && !backup) {
    return { ok: false, error: 'approver_required', httpStatus: 403 };
  }
  if (input.escalationRequired && !high) {
    return { ok: false, error: 'escalation_required', httpStatus: 403 };
  }
  return { ok: true, backup: backup && !regular };
}

export function buildApprovalAuditPayload(input: {
  actorId: string;
  actorName: string;
  role: string;
  action: 'approved' | 'rejected' | 'changes_requested';
  versionId?: number | null;
  versionNumber?: number | null;
  notes?: string;
  backup?: boolean;
  escalationReasons?: string[];
  at?: string;
}): Record<string, unknown> {
  return {
    actor_id: input.actorId,
    actor_name: input.actorName,
    role: input.role,
    action: input.action,
    version_id: input.versionId ?? null,
    version_number: input.versionNumber ?? null,
    notes: input.notes ?? '',
    backup_approver: Boolean(input.backup),
    escalation_reasons: input.escalationReasons ?? [],
    decided_at_ict: input.at ?? '',
  };
}
