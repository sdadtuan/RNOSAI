import { AiOrchestratorService } from './ai-orchestrator.service';
import { AI_STEP_KEYS, AI_STEP_STAGE, type AiMode, type AiRunRow, type AiStepKey, type AiStepRow } from './ai-orchestrator.types';
import { resolveStepModes } from './ai-mode.util';
import { emptySections, validateSectionsForSubmit } from '../marketing-plans/marketing-plan-sections.util';
import { patchSection } from '../marketing-plans/marketing-plan-workspace.pg';

const AI_STAFF = 501;
const AI_LEADER = 502;

function makeFakeRepo(modes: Record<string, AiMode>, settingsOver: Record<string, unknown> = {}, opts: { noAiStaff?: boolean } = {}) {
  const run: AiRunRow = {
    id: 1, lead_id: 42, status: 'running', current_step: 'brief', approval_policy: 'standard_chain', modes_json: modes,
    context_json: { value_threshold_vnd: 200_000_000 }, handoff_code: null, handoff_reason: null, ceo_decision: null,
    ceo_decision_by: null, ceo_decision_at: null, ceo_decision_notes: null, final_decision: null, final_decision_by: null,
    final_decision_at: null, final_decision_notes: null, created_by: 'sale@ptt.vn', created_at: '', updated_at: '', completed_at: null,
  };
  const steps: AiStepRow[] = AI_STEP_KEYS.map((k, i) => ({
    id: i + 1, run_id: 1, step_key: k, stage: AI_STEP_STAGE[k], mode: modes[k], status: 'pending', output_json: {},
    handoff_code: null, handoff_reason: null, error_text: null, attempts: 0, started_at: null, finished_at: null, updated_at: '',
  }));
  const events: Array<{ kind: string; message: string }> = [];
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
    addEvent: async (_id: number, kind: string, _actor: string, message: string) => { events.push({ kind, message }); },
    loadLeadContext: async () => ({ lead: { sqlite_lead_id: 42, full_name: 'ACME', meta_json: '{}' }, presales: { service_slug: 'item:1' } }),
    listEvents: async () => [],
    listLibraryGroups: async () => [],
    findLibraryItemsByIds: async () => [{ id: 1, code: 'A1', task: 'Quản trị fanpage', unit: 'month', default_qty: 1, phase_code: '', sell_price: 10_000_000, group_code: 'G1' }],
    findLibraryItemsByCodes: async () => [],
    listLibraryItemsByGroup: async () => [],
    listRelatedLibraryItems: async () => [],
    quoteCatalogItemsByCodes: async (codes: string[]) => codes.includes('A1')
      ? [{ code: 'A1', service_code: 'SV1', est_hours: 10, default_qty: 1, unit: 'month', billable: true, client_only: false, role_code: 'AM' }]
      : [],
    getAiStaff: async (persona: string) => {
      if (opts.noAiStaff) return null;
      if (persona === 'marketing-leader') return { staff_id: AI_LEADER, name: 'AI Marketing Leader', email: 'ai.leader@ai-agent.local', position_id: 11, user_id: 'uuid-ai-leader' };
      return { staff_id: AI_STAFF, name: 'AI Account Manager', email: 'ai.am@ai-agent.local', position_id: 10, user_id: 'uuid-ai' };
    },
    staffName: async (id: number) => (id === 108 ? 'Marketing Leader Local' : ''),
    ensureStandardSteps: async () => false,
    assignUnclaimedSolutionToAi: jest.fn(async () => true),
    handOverClaimedSolutionToAi: jest.fn(async () => true),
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
    inviteAiLeaderIfUnassigned: jest.fn(async () => ({ status: 'invited' as const })),
    getOfficialMarketingPlanForLead: jest.fn(async () => null as { id: number; mp_workflow_status: string; mp_return_notes: string } | null),
    startAiDelivery: jest.fn(async () => ({ status: 'started' as const, lifecycle_id: 300, official_plan_id: 90, project_id: 7, contract_id: 5, reused_lifecycle: false }) as
      | { status: 'started'; lifecycle_id: number; official_plan_id: number | null; project_id: number; contract_id: number | null; reused_lifecycle: boolean }
      | { status: 'human_owner'; leader_id: number }
      | { status: 'error'; reason: string }),
    listEnabledAiStaffByRole: jest.fn(async () => new Map<string, number>([['CC', 601], ['AM', AI_STAFF]])),
  };
  return repo;
}

type Ps = Record<string, unknown>;

function makeFunnel(opts: { quoteTotal?: number; failQuoteFile?: boolean; owner?: number; handoff?: string } = {}) {
  const ps: Ps = { id: 248, handoff_status: opts.handoff ?? 'pending', solution_owner_staff_id: opts.owner ?? 108, quote_assignee_staff_id: null };
  let plan: Record<string, unknown> = { id: 74, name: '', strategy_framework_json: {} };
  let sheet: { service_codes: string[]; lines: Array<{ item_code: string; staff_id: number | null; included: boolean; qty: number }> } | null = null;
  const files: Record<string, { file_name: string; storage_path: string; created_at: string } | null> = { quote: null, contract: null };
  const calls: string[] = [];
  const stamp = () => new Date(Date.now() + calls.length).toISOString();
  const funnel = {
    calls,
    claimSolution: jest.fn(async (_l: number, staffId: number) => { calls.push('claim'); ps.handoff_status = 'with_solution'; ps.solution_owner_staff_id = staffId; }),
    getMarketingPlan: async () => ({ ok: true, plan }),
    patchMarketingPlan: jest.fn(async (_l: number, body: { strategy_framework?: Record<string, string>; name?: string }) => {
      calls.push('patch_plan');
      plan = { ...plan, ...(body.name ? { name: body.name } : {}), strategy_framework_json: { ...(plan.strategy_framework_json as object), ...(body.strategy_framework ?? {}) } };
    }),
    exportSolutionProposal: async () => ({ buffer: Buffer.from('%PDF-1.4'), filename: 'Solution PTT Ads - ACME.pdf' }),
    releaseToSales: jest.fn(async () => { calls.push('release'); ps.handoff_status = 'released'; ps.solution_released_at = stamp(); }),
    acceptQuoteCase: jest.fn(async (_l: number, staffId: number) => { calls.push('accept_quote'); ps.quote_accepted_at = stamp(); ps.quote_assignee_staff_id = staffId; }),
    saveQuoteSheet: jest.fn(async (_l: number, _s: number, body: typeof sheet) => { calls.push('save_sheet'); sheet = body; }),
    getQuoteSheet: async () => {
      const rows = (sheet?.lines ?? []).map((l) => ({ item_code: l.item_code, task: 'Quản trị fanpage', qty: l.qty, unit: 'tháng', amount_vnd: 10_000_000, staff_name: 'AI Account Manager', included: l.included }));
      const total = opts.quoteTotal ?? 11_000_000;
      return { groups: [{ rows }], included_count: rows.filter((r) => r.included).length, missing_staff_count: (sheet?.lines ?? []).filter((l) => l.included && !l.staff_id).length, total_vnd: 10_000_000, vat_vnd: 1_000_000, grand_total_vnd: total, selected_service_codes: sheet?.service_codes ?? [] };
    },
    createQuoteDealFile: jest.fn(async () => {
      if (opts.failQuoteFile) throw new Error('excel export failed');
      calls.push('quote_file');
      files.quote = { file_name: 'bao-gia-42-v1.xlsx', storage_path: 'x', created_at: stamp() };
    }),
    regenerateContractDealFile: jest.fn(async () => {
      calls.push('contract_file');
      files.contract = { file_name: 'hop-dong-42.docx', storage_path: 'y', created_at: stamp() };
      return { contract: { current: files.contract } };
    }),
    sendQuoteToSales: jest.fn(async () => { calls.push('send_ceo'); ps.quote_sent_back_at = stamp(); }),
    approveQuote: jest.fn(),
    approveSubmittedSolution: jest.fn(),
  };
  const funnelPg = {
    getPresalesSnapshot: async () => ({ presales: { ...ps } }),
    getPreliminaryPlan: async () => plan,
    latestDealFile: async (_l: number, kind: 'quote' | 'contract') => (files[kind] ? { ...files[kind] } : null),
  };
  return { funnel, funnelPg, ps, files, getPlan: () => plan };
}

function makeService(repo: ReturnType<typeof makeFakeRepo>, f: ReturnType<typeof makeFunnel>) {
  const llm = { completeJson: async (input: { stubJson: () => Record<string, unknown> }) => ({ parsed: input.stubJson(), tokenUsage: {}, modelName: 'stub', stubMode: true }) };
  const state = {
    contract: null as { id: number; status: string } | null,
    approval: null as { id: number; status: string; decided_by?: string; decision_notes?: string; created_at?: string } | null,
    implProject: null as { id: number; marketing_leader_id: number | null; status: string } | null,
    mpSections: emptySections(),
    mpStatus: 'draft' as 'draft' | 'pending_ceo' | 'returned' | 'approved',
    mpReturnNotes: '',
    implPlan: { editable: null as any, submitted: null as any, returned: null as any, effective: null as any, versions: [] as any[], rows: [] as any[] },
    tasksActivatedAt: null as string | null,
  };
  repo.getOfficialMarketingPlanForLead.mockImplementation(async () => ({
    id: 90,
    mp_workflow_status: state.mpStatus,
    mp_return_notes: state.mpReturnNotes,
  }));
  const contracts = {
    getContractForLead: async () => ({ contract: state.contract, approval: state.approval }),
    createDraft: jest.fn(async () => { state.contract = { id: 5, status: 'draft' }; return state.contract; }),
    patchContract: jest.fn(async () => state.contract ?? { id: 5 }),
    approve: jest.fn(),
    submit: jest.fn(async () => {
      state.approval = { id: 11, status: 'pending', created_at: new Date().toISOString() };
      return state.approval;
    }),
    getImplProject: jest.fn(async () => (state.implProject ? { project: state.implProject } : null)),
    acceptImplProjectLeader: jest.fn(async () => {
      if (state.implProject) state.implProject.marketing_leader_id = AI_LEADER;
      return { project: state.implProject };
    }),
  };
  const mpWorkspace = {
    detailWithWorkspace: jest.fn(async () => ({
      id: 90,
      workspace: {
        sections: state.mpSections,
        workflow_status: state.mpStatus,
        return_notes: state.mpReturnNotes,
        missing: validateSectionsForSubmit(state.mpSections),
      },
    })),
    patchSection: jest.fn(async (_id: number, key: any, body: any) => {
      state.mpSections = patchSection(state.mpSections, key, body);
    }),
    submitToCeo: jest.fn(async () => { state.mpStatus = 'pending_ceo'; }),
    ceoApprove: jest.fn(),
  };
  const implPlan = {
    getPlan: jest.fn(async () => ({ ...state.implPlan })),
    createDraft: jest.fn(async () => {
      const v = { id: 1, status: 'draft' };
      state.implPlan.editable = v;
      state.implPlan.versions = [v];
      state.implPlan.rows = [{ id: 10, title: 'Quản trị fanpage', role_id: 'CC', planned_hours: 10, acceptance_criteria: '' }];
      return { version: v, rows: state.implPlan.rows };
    }),
    revise: jest.fn(async () => {
      const v = { id: state.implPlan.versions.length + 1, status: 'draft' };
      state.implPlan.editable = v;
      state.implPlan.returned = null;
      state.implPlan.versions.push(v);
      return { version: v, rows: state.implPlan.rows };
    }),
    getProposal: jest.fn(async () => ({ rows: [] })),
    updateRows: jest.fn(async (_l: number, _v: number, rows: any[]) => { state.implPlan.rows = rows; return { rows }; }),
    submit: jest.fn(async (_l: number, vid: number) => {
      const v = { id: vid, status: 'submitted' };
      state.implPlan.editable = null;
      state.implPlan.submitted = v;
      state.implPlan.versions = state.implPlan.versions.map((x) => (x.id === vid ? v : x));
      return { ok: true, version: v };
    }),
    approve: jest.fn(),
    markAiPreparedDraftReady: jest.fn(async (_l: number, vid: number) => {
      const v = { id: vid, status: 'draft' };
      state.implPlan.editable = v;
      state.implPlan.effective = v;
      (state.implPlan as Record<string, unknown>).effective_version_id = vid;
      return { ok: true };
    }),
  };
  const implTasks = {
    listForLead: jest.fn(async () => ({ project: { id: 7, tasks_activated_at: state.tasksActivatedAt }, tasks: [] })),
    activate: jest.fn(async () => { state.tasksActivatedAt = new Date().toISOString(); return { activated: true, task_count: 1 }; }),
  };
  const contractsPg = { ceoAuthUserIds: async () => ['u1'], authUserIdByEmail: async () => 'u2' };
  const notifications = { create: jest.fn(async () => ({})) };
  const svc = new AiOrchestratorService(
    repo as never, llm as never, {} as never, contracts as never, contractsPg as never,
    mpWorkspace as never, {} as never, {} as never, {} as never, {} as never, notifications as never,
    {
      openAiKeyPresent: true,
      completeJson: async (input: { stubJson: () => Record<string, unknown>; provider: string; model: string }) => ({
        parsed: input.stubJson(), tokenUsage: {}, modelName: input.model, stubMode: true, provider: input.provider,
      }),
    } as never,
    f.funnel as never, f.funnelPg as never, implPlan as never, implTasks as never,
  );
  return { svc, contracts, mpWorkspace, implPlan, implTasks, state };
}

const st = (repo: ReturnType<typeof makeFakeRepo>) => Object.fromEntries(repo.steps.map((s) => [s.step_key, s.status]));

describe('AiOrchestratorService standard chain (Giao AI = Giao AM flow)', () => {
  beforeAll(() => { process.env.PTT_AI_ORCH_ALLOW_STUB = '1'; });
  afterAll(() => { delete process.env.PTT_AI_ORCH_ALLOW_STUB; });

  it('AI AM claims, writes the Solution into the plan, attaches the PDF, releases to Sales and waits for Sales', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    expect(repo.assignUnclaimedSolutionToAi).toHaveBeenCalledWith(248, AI_STAFF);
    expect(f.funnel.claimSolution.mock.calls[0][1]).toBe(AI_STAFF);
    const sf = f.getPlan().strategy_framework_json as Record<string, string>;
    expect(JSON.parse(sf.solution_ai).status).toBe('ready');
    expect(JSON.parse(sf.mkt_files)[0].name).toContain('.pdf');
    expect(f.ps.handoff_status).toBe('released');
    expect(st(repo).solution_review).toBe('ai_running');
    expect(repo.run.status).toBe('running');
    expect((repo.run.context_json.waiting_on as { who: string }).who).toBe('Sales');
    expect(f.funnel.approveSubmittedSolution).not.toHaveBeenCalled();
  });

  it('after Sales approves: quote sheet as AI staff, early contract + DOCX, all 3 files, then send to CEO and wait', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc, contracts } = makeService(repo, f);
    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    expect(f.funnel.acceptQuoteCase.mock.calls[0][1]).toBe(AI_STAFF);
    const body = f.funnel.saveQuoteSheet.mock.calls[0][2] as { service_codes: string[]; lines: Array<{ staff_id: number }> };
    expect(body.service_codes).toEqual(['SV1']);
    expect(body.lines[0].staff_id).toBe(AI_STAFF);
    expect(contracts.createDraft).toHaveBeenCalled();
    const order = f.funnel.calls;
    expect(order.indexOf('contract_file')).toBeLessThan(order.indexOf('send_ceo'));
    expect(order.indexOf('quote_file')).toBeLessThan(order.indexOf('send_ceo'));
    expect(st(repo).quote_submit).toBe('done');
    expect(st(repo).quote_review).toBe('ai_running');
    expect((repo.run.context_json.waiting_on as { who: string }).who).toBe('CEO');
    const files = repo.run.context_json.files as Record<string, string>;
    expect(files.quote_xlsx).toContain('.xlsx');
    expect(files.contract_docx).toContain('.docx');
    expect(files.solution).toBeTruthy();
    expect(f.funnel.approveQuote).not.toHaveBeenCalled();
    expect(contracts.approve).not.toHaveBeenCalled();
    expect(contracts.submit).not.toHaveBeenCalled();
  });

  it('CEO request-quote-edits makes the AI redo the quote and resubmit; CEO approve completes the phase', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    f.ps.quote_sent_back_at = null;
    f.ps.quote_change_note = 'Giảm phạm vi tháng đầu';
    await svc.processRun(1);
    expect(repo.events.some((e) => e.kind === 'rework' && e.message.includes('Giảm phạm vi'))).toBe(true);
    expect(f.funnel.saveQuoteSheet).toHaveBeenCalledTimes(2);
    expect(f.funnel.sendQuoteToSales).toHaveBeenCalledTimes(2);
    expect(f.funnel.regenerateContractDealFile.mock.calls.length).toBeGreaterThanOrEqual(2);
    f.ps.quote_approved_at = new Date().toISOString();
    await svc.processRun(1);
    expect(st(repo).quote_review).toBe('done');
    // Fast path: no GDKD contract gate; delivery starts and the chain runs on to task activation.
    expect(st(repo).delivery_start).toBe('done');
    expect(st(repo).contract_submit).toBeUndefined();
    expect(repo.run.status).toBe('completed');
  });

  it('post-quote AI fast path: stubbed CEO quote approval → delivery start → official MP (working doc) → AI Leader plan → activation, no fake GDKD/CEO approvals, contract stays draft', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc, contracts, mpWorkspace, implPlan, implTasks, state } = makeService(repo, f);
    state.contract = null;

    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    // Before CEO quote approval nothing of the delivery chain runs.
    expect(repo.startAiDelivery).not.toHaveBeenCalled();
    expect(st(repo).quote_review).toBe('ai_running');

    // Stubbed CEO quote approval.
    f.ps.quote_approved_at = new Date().toISOString();
    await svc.processRun(1);

    expect(repo.startAiDelivery).toHaveBeenCalledWith(42, AI_LEADER, 'ai.am@ai-agent.local');
    expect(st(repo).delivery_start).toBe('done');
    expect(repo.events.some((e) => e.kind === 'ai_delivery_started' && e.message.includes('giữ trạng thái nháp'))).toBe(true);
    // No GDKD submission / approval and no CEO submission of MP or plan.
    expect(contracts.submit).not.toHaveBeenCalled();
    expect(contracts.approve).not.toHaveBeenCalled();
    expect(mpWorkspace.submitToCeo).not.toHaveBeenCalled();
    expect(mpWorkspace.ceoApprove).not.toHaveBeenCalled();
    expect(implPlan.submit).not.toHaveBeenCalled();
    expect(implPlan.approve).not.toHaveBeenCalled();
    expect(state.mpStatus).toBe('draft');
    expect((state.contract as { status: string } | null)?.status).toBe('draft');

    expect(st(repo).mkt_plan).toBe('done');
    expect(mpWorkspace.patchSection).toHaveBeenCalled();
    expect(implPlan.createDraft).toHaveBeenCalledTimes(1);
    expect((implPlan.updateRows.mock.calls[0][2] as Array<{ assignee_staff_id: number }>)[0].assignee_staff_id).toBe(601);
    expect(implPlan.markAiPreparedDraftReady).toHaveBeenCalledTimes(1);
    expect(st(repo).impl_plan).toBe('done');
    expect(implTasks.activate).toHaveBeenCalledTimes(1);
    expect((implTasks.activate.mock.calls[0] as unknown[])[1]).toMatchObject({ email: 'ai.leader@ai-agent.local' });
    expect(st(repo).impl_activate).toBe('done');
    expect(repo.run.status).toBe('completed');
    // Removed human gates are not part of the chain any more.
    for (const k of ['contract_submit', 'contract_review', 'leader_accept', 'mkt_plan_review', 'impl_plan_review']) {
      expect(st(repo)[k]).toBeUndefined();
    }
  });

  it('post-quote AI fast path: project already led by a human → handoff human_owner, nothing taken over', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc, implPlan } = makeService(repo, f);
    repo.startAiDelivery.mockImplementation(async () => ({ status: 'human_owner' as const, leader_id: 108 }));
    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    f.ps.quote_approved_at = new Date().toISOString();
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('human_owner');
    expect(repo.run.current_step).toBe('delivery_start');
    expect(implPlan.createDraft).not.toHaveBeenCalled();
  });

  it('solution submit records files.solution so the AI card shows the Solution tick', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    const files = repo.run.context_json.files as Record<string, unknown>;
    expect(files.solution_pdf).toBeTruthy();
    expect(files.solution).toBeTruthy();
  });

  it('Sales request-solution-edits sends the AI back to the Solution step', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    f.ps.handoff_status = 'with_solution';
    f.ps.solution_revision_note = 'Thêm kênh TikTok';
    await svc.processRun(1);
    expect(repo.events.some((e) => e.kind === 'rework' && e.message.includes('TikTok'))).toBe(true);
    expect(f.funnel.releaseToSales).toHaveBeenCalledTimes(2);
    expect(st(repo).solution_review).toBe('ai_running');
  });

  it('ai_draft mode does not add an extra orchestrator review stop', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_draft', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBeNull();
    expect(st(repo).solution_review).toBe('ai_running');
  });

  it('a case claimed by a human AM is not taken by the AI', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel({ handoff: 'with_solution', owner: 108 });
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('human_owner');
    expect(repo.run.handoff_reason).toContain('Marketing Leader Local');
    expect(f.funnel.claimSolution).not.toHaveBeenCalled();
    expect(repo.handOverClaimedSolutionToAi).not.toHaveBeenCalled();
  });

  it('never sends the quote to the CEO while a file is missing', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel({ failQuoteFile: true });
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    expect(repo.run.status).toBe('waiting_human');
    expect(repo.run.current_step).toBe('quote_submit');
    expect(repo.run.handoff_reason).toContain('Thiếu file báo giá');
    expect(f.funnel.sendQuoteToSales).not.toHaveBeenCalled();
  });

  it('manual stage hands off to a human', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: { quote: 'manual' } }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    expect(repo.run.status).toBe('waiting_human');
    expect(repo.run.current_step).toBe('quote');
    expect(repo.run.handoff_code).toBe('stage_manual');
  });

  it('deal value over threshold hands off', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel({ quoteTotal: 500_000_000 });
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    f.ps.solution_approved_at = new Date().toISOString();
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('value_over_threshold');
  });

  it('no AI staff → handoff, nothing is claimed', async () => {
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null), {}, { noAiStaff: true });
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('ai_staff_missing');
    expect(f.funnel.claimSolution).not.toHaveBeenCalled();
  });

  it('LLM not configured → handoff when stub not allowed', async () => {
    delete process.env.PTT_AI_ORCH_ALLOW_STUB;
    const repo = makeFakeRepo(resolveStepModes({ global_mode: 'ai_auto', stage_modes: {} }, null));
    const f = makeFunnel();
    const { svc } = makeService(repo, f);
    await svc.processRun(1);
    expect(repo.run.handoff_code).toBe('llm_not_configured');
    process.env.PTT_AI_ORCH_ALLOW_STUB = '1';
  });
});
