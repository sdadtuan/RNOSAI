import { AiOrchestratorService } from './ai-orchestrator.service';
import { AI_STEP_KEYS, AI_STEP_STAGE, type AiMode, type AiRunRow, type AiStepKey, type AiStepRow } from './ai-orchestrator.types';
import { resolveStepModes } from './ai-mode.util';

function makeFakeRepo(modes: Record<string, AiMode>, settingsOver: Record<string, unknown> = {}) {
  const run: AiRunRow = {
    id: 1, lead_id: 42, status: 'running', current_step: 'brief', approval_policy: 'ceo_only', modes_json: modes,
    context_json: { value_threshold_vnd: 200_000_000 }, handoff_code: null, handoff_reason: null, ceo_decision: null,
    ceo_decision_by: null, ceo_decision_at: null, ceo_decision_notes: null, final_decision: null, final_decision_by: null,
    final_decision_at: null, final_decision_notes: null, created_by: 'sale@ptt.vn', created_at: '', updated_at: '', completed_at: null,
  };
  const steps: AiStepRow[] = AI_STEP_KEYS.map((k, i) => ({
    id: i + 1, run_id: 1, step_key: k, stage: AI_STEP_STAGE[k], mode: modes[k], status: 'pending', output_json: {},
    handoff_code: null, handoff_reason: null, error_text: null, attempts: 0, started_at: null, finished_at: null, updated_at: '',
  }));
  const events: string[] = [];
  const repo = {
    run, steps, events,
    getSettings: async () => ({ global_mode: 'ai_auto', stage_modes: {}, value_threshold_vnd: 200_000_000, trigger_statuses: ['chot'], final_reviewer_positions: ['ceo'], updated_by: '', updated_at: null, ...settingsOver }),
    getRun: async () => ({ ...run, context_json: { ...run.context_json } }),
    listSteps: async () => steps.map((s) => ({ ...s })),
    patchRun: async (_id: number, patch: Record<string, unknown>, ctx?: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(patch)) if (k !== 'completed' && k !== 'next_tick_at') (run as unknown as Record<string, unknown>)[k] = v;
      if (ctx) run.context_json = { ...run.context_json, ...ctx };
      return run;
    },
    patchStep: async (_id: number, key: AiStepKey, patch: Record<string, unknown>) => {
      const s = steps.find((x) => x.step_key === key)!;
      if (patch.status) s.status = patch.status as AiStepRow['status'];
      if ('handoff_code' in patch) s.handoff_code = patch.handoff_code as string | null;
      if ('handoff_reason' in patch) s.handoff_reason = patch.handoff_reason as string | null;
      if (patch.output) s.output_json = { ...s.output_json, ...(patch.output as Record<string, unknown>) };
    },
    addEvent: async (_id: number, kind: string) => { events.push(kind); },
    loadLeadContext: async () => ({ lead: { sqlite_lead_id: 42, full_name: 'ACME', meta_json: '{}' }, presales: { service_slug: '' } }),
    ensureOfficialMarketingPlan: async () => 7,
    marketingPlanWorkflowStatus: async () => 'draft',
    listEvents: async () => [],
    listLibraryGroups: async () => [],
    findLibraryItemsByIds: async () => [],
    findLibraryItemsByCodes: async () => [],
    listLibraryItemsByGroup: async () => [],
    recalcQuoteHeaderTotal: async () => null,
    getProviderHealth: async () => ({}),
    saveProviderHealth: async () => undefined,
    saveFailover: async () => undefined,
    loadSalesDiscoveryBrief: async () => null,
    setStepOutput: async (_id: number, key: AiStepKey, output: Record<string, unknown>) => {
      const s = steps.find((x) => x.step_key === key)!;
      s.output_json = { ...output };
    },
    setRunModes: async () => undefined,
    getDealOverride: async () => null,
    getLatestRunForLead: async () => run,
  };
  return repo;
}

function makeService(repo: ReturnType<typeof makeFakeRepo>, opts: { total?: number; linePrice?: number } = {}) {
  const llm = { completeJson: async (input: { stubJson: () => Record<string, unknown> }) => ({ parsed: input.stubJson(), tokenUsage: {}, modelName: 'stub', stubMode: true }) };
  const proposals = {
    create: async () => ({ id: 99 }),
    detail: async () => ({ id: 99, status: 'draft', total_vnd: opts.total ?? 50_000_000, lines: [{ dv_code: 'DV1', final_price_vnd: opts.linePrice ?? 50_000_000 }] }),
    patchStatus: async () => ({}),
  };
  let created = false;
  const contracts = {
    getContractForLead: async () => ({ contract: created ? { id: 5, status: 'draft' } : null, approval: null }),
    createDraft: async () => { created = true; return { id: 5 }; },
    approve: async () => ({ lifecycle_id: 77 }),
  };
  const contractsPg = { ceoAuthUserIds: async () => ['u1'], authUserIdByEmail: async () => 'u2', submitForApproval: async () => ({ id: 11 }) };
  const notifications = { create: jest.fn(async () => ({})) };
  const svc = new AiOrchestratorService(
    repo as never, llm as never, proposals as never, contracts as never, contractsPg as never,
    {} as never, {} as never, {} as never, {} as never, {} as never, notifications as never,
    {
      openAiKeyPresent: true,
      completeJson: async (input: { stubJson: () => Record<string, unknown>; provider: string; model: string }) => ({
        parsed: input.stubJson(), tokenUsage: {}, modelName: input.model, stubMode: true, provider: input.provider,
      }),
    } as never,
  );
  return { svc, notifications };
}

describe('AiOrchestratorService state machine', () => {
  beforeAll(() => { process.env.PTT_AI_ORCH_ALLOW_STUB = '1'; });
  afterAll(() => { delete process.env.PTT_AI_ORCH_ALLOW_STUB; });

  it('ai_auto runs all pre-CEO steps and stops at the CEO gate', async () => {
    const modes = resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null);
    const repo = makeFakeRepo(modes);
    const { svc, notifications } = makeService(repo);
    await svc.processRun(1);
    expect(repo.run.status).toBe('waiting_ceo');
    const st = Object.fromEntries(repo.steps.map((s) => [s.step_key, s.status]));
    expect(st.brief).toBe('done');
    expect(st.quote).toBe('done');
    expect(st.contract).toBe('done');
    expect(st.exec_summary).toBe('done');
    expect(st.ceo_package).toBe('waiting_approval');
    expect((repo.run.context_json.quote as Record<string, unknown>).price_source).toBe('crm_price_list');
    expect(notifications.create).toHaveBeenCalled();
  });

  it('ai_draft pauses after each AI step for human review', async () => {
    const modes = resolveStepModes({ global_mode: 'ai_draft', stage_modes: {} }, null);
    const repo = makeFakeRepo(modes);
    const { svc } = makeService(repo);
    await svc.processRun(1);
    expect(repo.run.status).toBe('waiting_human');
    expect(repo.run.handoff_code).toBe('draft_review');
    expect(repo.steps[0].status).toBe('waiting_human');
    await svc.resume(1, 'sale@ptt.vn', 'ok');
    await new Promise((r) => setTimeout(r, 50));
    expect(repo.steps[0].status).toBe('done');
    expect(repo.steps[1].step_key).toBe('solution');
    expect(repo.steps[1].status).toBe('waiting_human');
  });

  it('manual stage hands off to a human', async () => {
    const modes = resolveStepModes({ global_mode: 'ai_auto', stage_modes: { quote: 'manual' } }, null);
    const repo = makeFakeRepo(modes);
    const { svc } = makeService(repo);
    await svc.processRun(1);
    expect(repo.run.status).toBe('waiting_human');
    expect(repo.run.current_step).toBe('quote');
    expect(repo.run.handoff_code).toBe('stage_manual');
  });

  it('deal value over threshold hands off', async () => {
    const modes = resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null);
    const repo = makeFakeRepo(modes);
    const { svc } = makeService(repo, { total: 500_000_000, linePrice: 500_000_000 });
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('value_over_threshold');
  });

  it('zero-price line (not in price list) hands off as non-standard', async () => {
    const modes = resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null);
    const repo = makeFakeRepo(modes);
    const { svc } = makeService(repo, { linePrice: 0 });
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('non_standard_pricing');
  });

  it('LLM not configured → handoff when stub not allowed', async () => {
    delete process.env.PTT_AI_ORCH_ALLOW_STUB;
    const modes = resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null);
    const repo = makeFakeRepo(modes);
    const { svc } = makeService(repo);
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('llm_not_configured');
    process.env.PTT_AI_ORCH_ALLOW_STUB = '1';
  });

  it('CEO reject returns to human with reason; CEO approve applies contract approval', async () => {
    const modes = resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null);
    const repo = makeFakeRepo(modes);
    const { svc } = makeService(repo);
    await svc.processRun(1);
    await svc.ceoDecision(1, 'reject', 'ceo@ptt.vn', 'Giá chưa hợp lý');
    expect(repo.run.status).toBe('waiting_human');
    expect(repo.run.handoff_reason).toContain('Giá chưa hợp lý');
    await svc.resume(1, 'sale@ptt.vn');
    await new Promise((r) => setTimeout(r, 50));
    expect(repo.run.status).toBe('waiting_ceo');
    await svc.ceoDecision(1, 'approve', 'ceo@ptt.vn');
    await new Promise((r) => setTimeout(r, 100));
    expect(repo.steps.find((s) => s.step_key === 'apply_approvals')!.status).toBe('done');
    expect(repo.run.context_json.lifecycle_id).toBe(77);
  });
});
