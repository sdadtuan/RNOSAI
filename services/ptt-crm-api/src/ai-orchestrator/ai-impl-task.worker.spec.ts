import { AiImplTaskWorker } from './ai-impl-task.worker';

function makeWorker(task: any) {
  const repo = {
    pickNextAiImplTask: jest.fn(async () => task),
    loadLeadContext: jest.fn(async () => ({ lead: { full_name: 'Trà sữa Đắc Nhân Tâm' } })),
    getSettings: jest.fn(async () => ({ llm_provider: 'openai', openai_model: 'gpt-test', gemini_model: 'g', custom_model: 'c', provider_failover: [] })),
    getProviderHealth: jest.fn(async () => ({})),
    getGeminiKey: jest.fn(async () => ({ key: null })),
    getCustomKey: jest.fn(async () => null),
    markImplTaskBlocker: jest.fn(async () => undefined),
    markReturnedImplTaskInProgress: jest.fn(async () => undefined),
  };
  const orchLlm = {
    openAiKeyPresent: true,
    completeJson: jest.fn(async (input: { stubJson: () => Record<string, unknown> }) => ({
      parsed: input.stubJson(),
      tokenUsage: {},
      modelName: 'gpt-test',
      stubMode: true,
      provider: 'openai',
    })),
  };
  const implTasks = {
    accept: jest.fn(async (..._args: unknown[]) => ({})),
    submit: jest.fn(async (..._args: unknown[]) => ({})),
    addLog: jest.fn(async (..._args: unknown[]) => ({})),
    review: jest.fn(),
  };
  const contractsPg = { ceoAuthUserIds: jest.fn(async () => ['ceo-1']) };
  const notifications = { create: jest.fn(async () => ({})) };
  const worker = new AiImplTaskWorker(repo as never, orchLlm as never, implTasks as never, contractsPg as never, notifications as never);
  return { worker, repo, orchLlm, implTasks, notifications };
}

const baseTask = {
  id: 77,
  project_id: 9,
  lead_id: 42,
  title: 'Viết bài PR khai trương',
  group_code: 'CC',
  item_code: 'CC-001',
  role_id: 'CC',
  status: 'CHO_NHAN',
  planned_hours: 2,
  acceptance_criteria: 'Đúng giọng thương hiệu, có CTA rõ ràng',
  notes: '',
  staff_id: 136,
  staff_name: 'AI Content Creator',
  staff_email: 'ai.cc@ai-agent.local',
  position_id: 12,
  user_id: 'uuid-cc',
  agent_persona: 'marketing-social-media-strategist',
  return_reason: null as string | null,
};

describe('AiImplTaskWorker', () => {
  beforeAll(() => { process.env.PTT_AI_ORCH_ALLOW_STUB = '1'; });
  afterAll(() => { delete process.env.PTT_AI_ORCH_ALLOW_STUB; });

  it('accepts a CHO_NHAN text task, generates markdown deliverable, submits for CEO review, and never calls review', async () => {
    const { worker, implTasks } = makeWorker({ ...baseTask });
    expect(await worker.tick()).toBe(1);
    expect(implTasks.accept).toHaveBeenCalledTimes(1);
    expect(implTasks.submit).toHaveBeenCalledTimes(1);
    const body = implTasks.submit.mock.calls[0][1] as unknown as { attachments: Array<{ name: string; mime: string }> };
    expect(body.attachments[0].name).toBe('ai-task-77-deliverable.md');
    expect(body.attachments[0].mime).toBe('text/markdown');
    expect(implTasks.review).not.toHaveBeenCalled();
  });

  it('reworks a CAN_SUA task incorporating the return reason without calling accept again', async () => {
    const { worker, repo, implTasks, orchLlm } = makeWorker({
      ...baseTask,
      status: 'CAN_SUA',
      return_reason: 'Bổ sung ưu đãi mua 1 tặng 1',
    });
    await worker.tick();
    expect(implTasks.accept).not.toHaveBeenCalled();
    expect(repo.markReturnedImplTaskInProgress).toHaveBeenCalledWith(77);
    expect((orchLlm.completeJson.mock.calls[0][0] as unknown as { userContent: string }).userContent).toContain('Bổ sung ưu đãi mua 1 tặng 1');
    expect(implTasks.submit).toHaveBeenCalledTimes(1);
  });

  it('hands off image task with a Vietnamese blocker when Flux/Leonardo keys are not configured', async () => {
    const prevLeo = process.env.PTT_VD_LEONARDO_API_KEY;
    const prevRep = process.env.REPLICATE_API_TOKEN;
    delete process.env.PTT_VD_LEONARDO_API_KEY;
    delete process.env.REPLICATE_API_TOKEN;
    const prevFree = process.env.PTT_FREE_IMAGE_FALLBACK;
    process.env.PTT_FREE_IMAGE_FALLBACK = '0';
    try {
      const { worker, repo, implTasks, notifications } = makeWorker({
        ...baseTask,
        role_id: 'GD',
        title: 'Thiết kế banner khai trương',
      });
      await worker.tick();
      expect(implTasks.submit).not.toHaveBeenCalled();
      expect(repo.markImplTaskBlocker).toHaveBeenCalledWith(77, expect.stringContaining('PTT_VD_LEONARDO_API_KEY'));
      expect(notifications.create).toHaveBeenCalled();
    } finally {
      if (prevLeo) process.env.PTT_VD_LEONARDO_API_KEY = prevLeo;
      if (prevRep) process.env.REPLICATE_API_TOKEN = prevRep;
      if (prevFree === undefined) delete process.env.PTT_FREE_IMAGE_FALLBACK;
      else process.env.PTT_FREE_IMAGE_FALLBACK = prevFree;
    }
  });

  it('hands off video task when Kling/Runway/Leonardo keys are not configured', async () => {
    const prevK = process.env.PTT_VD_KLING_API_KEY;
    const prevR = process.env.PTT_VD_RUNWAY_API_KEY;
    const prevL = process.env.PTT_VD_LEONARDO_API_KEY;
    delete process.env.PTT_VD_KLING_API_KEY;
    delete process.env.PTT_VD_RUNWAY_API_KEY;
    delete process.env.PTT_VD_LEONARDO_API_KEY;
    try {
      const { worker, repo, implTasks } = makeWorker({
        ...baseTask,
        role_id: 'VE',
        title: 'Dựng clip TikTok giới thiệu sản phẩm',
      });
      await worker.tick();
      expect(implTasks.submit).not.toHaveBeenCalled();
      expect(repo.markImplTaskBlocker).toHaveBeenCalledWith(77, expect.stringContaining('PTT_VD_KLING_API_KEY'));
    } finally {
      if (prevK) process.env.PTT_VD_KLING_API_KEY = prevK;
      if (prevR) process.env.PTT_VD_RUNWAY_API_KEY = prevR;
      if (prevL) process.env.PTT_VD_LEONARDO_API_KEY = prevL;
    }
  });
});
