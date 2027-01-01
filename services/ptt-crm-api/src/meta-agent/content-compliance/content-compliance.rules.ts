import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/** Content Agent E4 flag. Compliance is code, so the LLM flag is not required. Default off. */

export const CONTENT_COMPLIANCE_FLAG = 'PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED';
export const CONTENT_COMPLIANCE_DISABLED = 'content_compliance_disabled';
export const CALENDAR_MANAGE_CAP = 'content_calendar:manage';
export const CALENDAR_VIEW_CAP = 'meta_intelligence:view';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function contentComplianceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_COMPLIANCE_FLAG, env, TRUTHY.has((env[CONTENT_COMPLIANCE_FLAG] ?? '').trim().toLowerCase()));
}
