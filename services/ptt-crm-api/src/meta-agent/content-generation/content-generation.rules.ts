import { runtimeFlagOn } from '../../feature-flags/feature-flag-overlay';
/** Content Agent E3 flags. Generation is effective only when the LLM flag is also on. Both default off. */

export const CONTENT_GENERATION_FLAG = 'PTT_META_AGENT_CONTENT_GENERATION_ENABLED';
export const CONTENT_VERIFIER_FLAG = 'PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED';
export const LLM_FLAG = 'PTT_META_AGENT_LLM_ENABLED';
export const CONTENT_GENERATION_DISABLED = 'content_generation_disabled';
export const CONTENT_VERIFIER_DISABLED = 'content_claim_verifier_disabled';
export const CALENDAR_MANAGE_CAP = 'content_calendar:manage';
export const CALENDAR_VIEW_CAP = 'meta_intelligence:view';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function on(value: string | undefined): boolean {
  return TRUTHY.has((value ?? '').trim().toLowerCase());
}

export function contentGenerationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_GENERATION_FLAG, env, on(env[CONTENT_GENERATION_FLAG]))
    && runtimeFlagOn(LLM_FLAG, env, on(env[LLM_FLAG]));
}

export function contentVerifierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(CONTENT_VERIFIER_FLAG, env, on(env[CONTENT_VERIFIER_FLAG]));
}

export function contentGenerationModuleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return contentGenerationEnabled(env) || contentVerifierEnabled(env);
}

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
