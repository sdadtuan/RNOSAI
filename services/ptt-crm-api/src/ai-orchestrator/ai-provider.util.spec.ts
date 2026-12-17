import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_ORCH_MODEL,
  isOpenAiReasoningModel,
  keyLast4,
  maskKeyLast4,
  normalizeBaseUrl,
  normalizeProvider,
  normalizeStageProviders,
  resolveStepProvider,
} from './ai-provider.util';
import { AiOrchestratorLlmClient, OrchLlmError } from './ai-orchestrator-llm.client';
import type { AiLlmClient } from '../ai-intelligence/ai-llm.client';

describe('ai-provider.util', () => {
  it('defaults: orchestrator OpenAI model is gpt-6.3-astra, Gemini is gemini-3.8-flash', () => {
    expect(DEFAULT_OPENAI_ORCH_MODEL).toBe('gpt-6.3-astra');
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.8-flash');
  });

  it('normalizes provider names (chatgpt -> openai)', () => {
    expect(normalizeProvider('gemini')).toBe('gemini');
    expect(normalizeProvider('ChatGPT')).toBe('openai');
    expect(normalizeProvider('openai')).toBe('openai');
    expect(normalizeProvider('claude')).toBeNull();
  });

  it('stage provider override wins over global provider', () => {
    const s = { llm_provider: 'openai' as const, stage_providers: { image: 'gemini' as const } };
    expect(resolveStepProvider('solution', s)).toBe('openai');
    expect(resolveStepProvider('image', s)).toBe('gemini');
    expect(resolveStepProvider('exec_summary', { llm_provider: 'gemini', stage_providers: {} })).toBe('gemini');
  });

  it('normalizeStageProviders drops unknown stages/providers', () => {
    const out = normalizeStageProviders({ image: 'gemini', bogus: 'gemini', quote: 'claude', content: null });
    expect(out.image).toBe('gemini');
    expect((out as Record<string, unknown>).bogus).toBeUndefined();
    expect(out.quote ?? null).toBeNull();
  });

  it('detects OpenAI reasoning models', () => {
    expect(isOpenAiReasoningModel('gpt-6.3-astra')).toBe(true);
    expect(isOpenAiReasoningModel('gpt-5.5')).toBe(true);
    expect(isOpenAiReasoningModel('gpt-4o-mini')).toBe(false);
    expect(isOpenAiReasoningModel('gpt-4o')).toBe(false);
  });

  it('accepts the third provider "custom" (AI khác)', () => {
    expect(normalizeProvider('custom')).toBe('custom');
    expect(normalizeProvider('other')).toBe('custom');
    const s = { llm_provider: 'custom' as const, stage_providers: { video: 'gemini' as const } };
    expect(resolveStepProvider('solution', s)).toBe('custom');
    expect(resolveStepProvider('video', s)).toBe('gemini');
  });

  it('normalizes custom base URLs', () => {
    expect(normalizeBaseUrl('https://api.groq.com/openai/v1/')).toBe('https://api.groq.com/openai/v1');
    expect(normalizeBaseUrl('https://api.x.ai/v1/chat/completions')).toBe('https://api.x.ai/v1');
    expect(normalizeBaseUrl('')).toBe('');
    expect(normalizeBaseUrl('ftp://x.y')).toBeNull();
    expect(normalizeBaseUrl('not a url')).toBeNull();
  });

  it('masks keys to last 4 only', () => {
    expect(keyLast4('AIzaSyDUMMYKEY1234abcd')).toBe('abcd');
    const m = maskKeyLast4('abcd');
    expect(m).toContain('abcd');
    expect(m).toContain('•');
    expect(m).not.toContain('DUMMY');
  });
});

describe('AiOrchestratorLlmClient request shape', () => {
  const shared = { completeJson: jest.fn(async () => ({ parsed: { shared: true }, tokenUsage: {}, modelName: 'x', stubMode: false })) };
  const origFetch = global.fetch;
  const origKey = process.env.AI_LLM_API_KEY;
  let calls: Array<{ url: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    calls = [];
    process.env.AI_LLM_API_KEY = 'sk-test-not-real';
    global.fetch = jest.fn(async (url: unknown, init: { body: string }) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }),
        text: async () => '',
      } as unknown as Response;
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = origFetch;
    if (origKey === undefined) delete process.env.AI_LLM_API_KEY;
    else process.env.AI_LLM_API_KEY = origKey;
  });

  const base = { systemPrompt: 's', userContent: 'u', timeoutMs: 5000, maxTokens: 6000, temperature: 0.3, stubJson: () => ({}) };

  it('gpt-6.3-astra sends max_completion_tokens and no temperature', async () => {
    const c = new AiOrchestratorLlmClient(shared as unknown as AiLlmClient, { get llmApiKey() { return process.env.AI_LLM_API_KEY ?? ""; } } as never);
    const res = await c.completeJson({ ...base, provider: 'openai', model: 'gpt-6.3-astra', geminiKey: null });
    expect(res.parsed).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.max_completion_tokens).toBe(6000);
    expect(calls[0].body).not.toHaveProperty('max_tokens');
    expect(calls[0].body).not.toHaveProperty('temperature');
    expect(shared.completeJson).not.toHaveBeenCalled();
  });

  it('non-reasoning OpenAI model delegates to the shared CRM client', async () => {
    const c = new AiOrchestratorLlmClient(shared as unknown as AiLlmClient, { get llmApiKey() { return process.env.AI_LLM_API_KEY ?? ""; } } as never);
    await c.completeJson({ ...base, provider: 'openai', model: 'gpt-4o-mini', geminiKey: null });
    expect(shared.completeJson).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('Gemini uses the OpenAI-compatible endpoint', async () => {
    const c = new AiOrchestratorLlmClient(shared as unknown as AiLlmClient, { get llmApiKey() { return process.env.AI_LLM_API_KEY ?? ""; } } as never);
    const res = await c.completeJson({ ...base, provider: 'gemini', model: 'gemini-3.8-flash', geminiKey: 'AIza-test' });
    expect(res.parsed).toEqual({ ok: true });
    expect(calls[0].url).toContain('generativelanguage.googleapis.com');
    expect(calls[0].body.model).toBe('gemini-3.8-flash');
  });

  it('custom provider posts to the configured base URL with the stored key', async () => {
    const c = new AiOrchestratorLlmClient(shared as unknown as AiLlmClient, { get llmApiKey() { return process.env.AI_LLM_API_KEY ?? ""; } } as never);
    const res = await c.completeJson({ ...base, provider: 'custom', model: 'deepseek-chat', geminiKey: null, custom: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k-test' } });
    expect(res.provider).toBe('custom');
    expect(calls[0].url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(calls[0].body.model).toBe('deepseek-chat');
  });

  it('custom provider without config throws custom_not_configured and makes no call', async () => {
    const c = new AiOrchestratorLlmClient(shared as unknown as AiLlmClient, { get llmApiKey() { return process.env.AI_LLM_API_KEY ?? ""; } } as never);
    await expect(c.completeJson({ ...base, provider: 'custom', model: '', geminiKey: null, custom: { baseUrl: '', apiKey: null } })).rejects.toMatchObject({
      code: 'custom_not_configured',
    });
    expect(calls).toHaveLength(0);
  });

  it('Gemini without key throws gemini_key_missing and makes no call', async () => {
    const c = new AiOrchestratorLlmClient(shared as unknown as AiLlmClient, { get llmApiKey() { return process.env.AI_LLM_API_KEY ?? ""; } } as never);
    await expect(c.completeJson({ ...base, provider: 'gemini', model: 'gemini-3.8-flash', geminiKey: null })).rejects.toMatchObject({
      code: 'gemini_key_missing',
    });
    await expect(c.completeJson({ ...base, provider: 'gemini', model: 'gemini-3.8-flash', geminiKey: null })).rejects.toBeInstanceOf(OrchLlmError);
    expect(calls).toHaveLength(0);
  });
});
