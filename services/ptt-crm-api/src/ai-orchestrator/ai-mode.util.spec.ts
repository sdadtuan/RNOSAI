import {
  detectNonStandardQuoteLines,
  isOverValueThreshold,
  resolveDealMode,
  resolveEffectiveMode,
  resolveStepModes,
  shouldTriggerOnStatus,
  stepBadge,
} from './ai-mode.util';
import { canActAsFinalReviewer, resolveApprovalPolicy } from './ai-approval-policy.util';
import { buildStepSystemPrompt } from './ai-orchestrator.prompts';

describe('ai-mode.util', () => {
  const settings = { global_mode: 'ai_draft' as const, stage_modes: { quote: 'manual' as const, content: 'ai_auto' as const } };

  it('effective mode = deal override ?? stage ?? global', () => {
    expect(resolveEffectiveMode('solution', settings, null)).toBe('ai_draft');
    expect(resolveEffectiveMode('quote', settings, null)).toBe('manual');
    expect(resolveEffectiveMode('content', settings, null)).toBe('ai_auto');
    expect(resolveEffectiveMode('quote', settings, { mode: 'ai_auto', stage_modes: {} })).toBe('ai_auto');
    expect(resolveEffectiveMode('quote', settings, { mode: 'ai_auto', stage_modes: { quote: 'ai_draft' } })).toBe('ai_draft');
    expect(resolveEffectiveMode(null, settings, null)).toBe('ai_draft');
  });

  it('deal mode follows deal override then global', () => {
    expect(resolveDealMode({ global_mode: 'manual', stage_modes: {} }, null)).toBe('manual');
    expect(resolveDealMode({ global_mode: 'manual', stage_modes: {} }, { mode: 'ai_auto', stage_modes: {} })).toBe('ai_auto');
    expect(resolveDealMode({ global_mode: 'ai_auto', stage_modes: {} }, { mode: 'manual', stage_modes: {} })).toBe('manual');
  });

  it('step modes map every step', () => {
    const m = resolveStepModes(settings, null);
    expect(m.brief).toBe('ai_draft');
    expect(m.quote).toBe('manual');
    expect(m.image).toBe('ai_draft');
    expect(m.ceo_package).toBe('ai_draft');
  });

  it('triggers only on transition into configured status', () => {
    expect(shouldTriggerOnStatus('bao_gia', 'chot', ['chot'])).toBe(true);
    expect(shouldTriggerOnStatus('chot', 'chot', ['chot'])).toBe(false);
    expect(shouldTriggerOnStatus('moi', 'bao_gia', ['chot'])).toBe(false);
    expect(shouldTriggerOnStatus('dam_phan', 'WON', ['chot', 'won'])).toBe(true);
  });

  it('threshold', () => {
    expect(isOverValueThreshold(300_000_000, 200_000_000)).toBe(true);
    expect(isOverValueThreshold(100_000_000, 200_000_000)).toBe(false);
    expect(isOverValueThreshold(100_000_000, 0)).toBe(false);
  });

  it('non-standard quote lines', () => {
    expect(detectNonStandardQuoteLines([])).toHaveLength(1);
    expect(detectNonStandardQuoteLines([{ final_price_vnd: 1000 }])).toHaveLength(0);
    expect(detectNonStandardQuoteLines([{ final_price_vnd: 0 }])).toHaveLength(1);
    expect(detectNonStandardQuoteLines([{ final_price_vnd: 5, is_custom: true }])).toHaveLength(1);
  });

  it('badges', () => {
    expect(stepBadge('ai_running')).toBe('ai_processing');
    expect(stepBadge('waiting_human')).toBe('waiting_human');
    expect(stepBadge('done')).toBe('done');
  });
});

describe('ai-approval-policy', () => {
  it('every deal uses the standard chain (ceo_only dropped)', () => {
    expect(resolveApprovalPolicy('manual')).toBe('standard_chain');
    expect(resolveApprovalPolicy('ai_draft')).toBe('standard_chain');
    expect(resolveApprovalPolicy('ai_auto')).toBe('standard_chain');
  });
  it('final reviewer', () => {
    expect(canActAsFinalReviewer('CEO', false, ['ceo'])).toBe(true);
    expect(canActAsFinalReviewer('marketing_leader', false, ['marketing-leader'])).toBe(true);
    expect(canActAsFinalReviewer('sale', false, ['ceo'])).toBe(false);
    expect(canActAsFinalReviewer('', true, ['ceo'])).toBe(true);
  });
});

describe('prompts', () => {
  it('uses agency-agents prompts + Vietnamese adapter', () => {
    const p = buildStepSystemPrompt('quote');
    expect(p).toContain('TIẾNG VIỆT');
    expect(p).toContain('KHÔNG tự bịa giá');
    expect(p.length).toBeGreaterThan(2000);
    expect(buildStepSystemPrompt('brief')).toMatch(/Deal Strategist/i);
  });
});
