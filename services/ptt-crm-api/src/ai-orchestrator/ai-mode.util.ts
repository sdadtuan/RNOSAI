import {
  AI_MODES,
  AI_STAGES,
  AI_STEP_STAGE,
  type AiBadge,
  type AiDealOverride,
  type AiMode,
  type AiOrchSettings,
  type AiRunStatus,
  type AiStage,
  type AiStepKey,
  type AiStepStatus,
} from './ai-orchestrator.types';

export const DEFAULT_AI_ORCH_SETTINGS: AiOrchSettings = {
  global_mode: 'manual',
  stage_modes: {},
  value_threshold_vnd: 200_000_000,
  trigger_statuses: ['chot'],
  final_reviewer_positions: ['ceo', 'marketing-leader', 'mkt-leader', 'leader'],
  llm_provider: 'openai',
  stage_providers: {},
  openai_model: 'gpt-6.3-astra',
  gemini_model: 'gemini-3.8-flash',
  gemini_fallback_openai: false,
  custom_base_url: '',
  custom_model: '',
  custom_fallback_openai: false,
  provider_failover: [
    { provider: 'gemini', enabled: true },
    { provider: 'custom', enabled: true },
    { provider: 'openai', enabled: true },
  ],
  updated_by: '',
  updated_at: null,
};

export function normalizeAiMode(raw: unknown): AiMode | null {
  const v = String(raw ?? '').trim().toLowerCase();
  return (AI_MODES as readonly string[]).includes(v) ? (v as AiMode) : null;
}

export function normalizeStageModes(raw: unknown): Partial<Record<AiStage, AiMode | null>> {
  const out: Partial<Record<AiStage, AiMode | null>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const stage of AI_STAGES) {
    const mode = normalizeAiMode((raw as Record<string, unknown>)[stage]);
    if (mode) out[stage] = mode;
  }
  return out;
}

/**
 * Effective mode = deal override ?? stage setting ?? global.
 * Deal override: per-stage deal value first, then the deal-wide mode.
 */
export function resolveEffectiveMode(
  stage: AiStage | null,
  settings: Pick<AiOrchSettings, 'global_mode' | 'stage_modes'>,
  deal?: Pick<AiDealOverride, 'mode' | 'stage_modes'> | null,
): AiMode {
  if (stage) {
    const dealStage = deal?.stage_modes?.[stage];
    if (dealStage) return dealStage;
  }
  if (deal?.mode) return deal.mode;
  if (stage) {
    const st = settings.stage_modes?.[stage];
    if (st) return st;
  }
  return settings.global_mode;
}

/** Mode for the whole deal (used to decide whether to start orchestration at all). */
export function resolveDealMode(
  settings: Pick<AiOrchSettings, 'global_mode' | 'stage_modes'>,
  deal?: Pick<AiDealOverride, 'mode' | 'stage_modes'> | null,
): AiMode {
  return deal?.mode ?? settings.global_mode;
}

export function resolveStepModes(
  settings: Pick<AiOrchSettings, 'global_mode' | 'stage_modes'>,
  deal?: Pick<AiDealOverride, 'mode' | 'stage_modes'> | null,
): Record<AiStepKey, AiMode> {
  const out = {} as Record<AiStepKey, AiMode>;
  for (const [key, stage] of Object.entries(AI_STEP_STAGE) as Array<[AiStepKey, AiStage | null]>) {
    out[key] = resolveEffectiveMode(stage, settings, deal);
  }
  return out;
}

export function shouldTriggerOnStatus(
  prevStatus: string | null | undefined,
  nextStatus: string | null | undefined,
  triggerStatuses: string[],
): boolean {
  const prev = String(prevStatus ?? '').trim().toLowerCase();
  const next = String(nextStatus ?? '').trim().toLowerCase();
  if (!next || prev === next) return false;
  return triggerStatuses.map((s) => s.trim().toLowerCase()).includes(next);
}

export function isOverValueThreshold(valueVnd: number, thresholdVnd: number): boolean {
  if (!Number.isFinite(thresholdVnd) || thresholdVnd <= 0) return false;
  return Number.isFinite(valueVnd) && valueVnd > thresholdVnd;
}

export function stepBadge(status: AiStepStatus): AiBadge {
  switch (status) {
    case 'ai_running':
      return 'ai_processing';
    case 'waiting_human':
    case 'failed':
      return 'waiting_human';
    case 'waiting_approval':
      return 'waiting_approval';
    case 'done':
      return 'done';
    case 'rejected':
      return 'rejected';
    case 'skipped':
      return 'skipped';
    default:
      return 'pending';
  }
}

export function runBadge(status: AiRunStatus): AiBadge {
  switch (status) {
    case 'running':
      return 'ai_processing';
    case 'waiting_human':
      return 'waiting_human';
    case 'waiting_ceo':
    case 'waiting_final_review':
      return 'waiting_approval';
    case 'completed':
      return 'done';
    default:
      return 'skipped';
  }
}

/** Quote lines that are not standard price-list items → human. */
export function detectNonStandardQuoteLines(
  lines: Array<{ unit_price_vnd?: number | null; final_price_vnd?: number | null; is_custom?: boolean | null; dv_code?: string | null; source?: string | null }>,
): string[] {
  const reasons: string[] = [];
  if (!lines.length) reasons.push('Không dựng được dòng báo giá từ bảng giá (thiếu dịch vụ / gói trong price list).');
  lines.forEach((l, i) => {
    const price = Number(l.final_price_vnd ?? l.unit_price_vnd ?? 0);
    if (!(price > 0)) reasons.push('Dòng ' + (i + 1) + ' có giá 0 / chưa có giá trong bảng giá.');
    if (l.is_custom === true || String(l.source ?? '').toLowerCase() === 'custom') {
      reasons.push('Dòng ' + (i + 1) + ' là hạng mục tùy chỉnh (không có trong bảng giá).');
    }
  });
  return reasons;
}
