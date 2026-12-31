import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/** Content Agent E6 flag. Default off. Approval routes do not read the CA1 auto flag. */

export const CONTENT_APPROVAL_FLAG = 'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED';
export const CONTENT_APPROVAL_DISABLED = 'content_approval_disabled';
export const CONTENT_COMPLIANCE_FLAG = 'PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED';
export const CALENDAR_MANAGE_CAP = 'content_calendar:manage';
export const CALENDAR_VIEW_CAP = 'meta_intelligence:view';
export const CA1_CAP = 'content:approve_ca1';
export const CA2_EDITOR_CAP = 'content:approve_ca2_editor';
export const CA2_AM_CAP = 'content:approve_ca2_am';
export const CA3_CAP = 'content:approve_ca3';
export const HOURS_CAP = 'content_calendar_hours:manage';
export const DELEGATION_CAP = 'content_delegation:manage';
export const EXPEDITE_CAP = 'content:expedite_ca3';
export const CRISIS_CAP = 'content:crisis_mode';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function contentApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_APPROVAL_FLAG, env, TRUTHY.has((env[CONTENT_APPROVAL_FLAG] ?? '').trim().toLowerCase()));
}

export function contentComplianceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_COMPLIANCE_FLAG, env, TRUTHY.has((env[CONTENT_COMPLIANCE_FLAG] ?? '').trim().toLowerCase()));
}

export function canReadApprovals(caps: ReadonlySet<string>): boolean {
  return [CALENDAR_MANAGE_CAP, CALENDAR_VIEW_CAP, CA1_CAP, CA2_EDITOR_CAP, CA2_AM_CAP, CA3_CAP, HOURS_CAP].some((cap) =>
    caps.has(cap),
  );
}

export function canRaiseLevel(caps: ReadonlySet<string>): boolean {
  return [CALENDAR_MANAGE_CAP, CA2_EDITOR_CAP, CA2_AM_CAP, CA3_CAP, CRISIS_CAP].some((cap) => caps.has(cap));
}
