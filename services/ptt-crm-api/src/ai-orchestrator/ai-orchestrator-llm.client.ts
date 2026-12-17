import { Injectable } from '@nestjs/common';
import { AiIntelligenceConfigService } from '../ai-intelligence/ai-intelligence.config';
import { AiLlmClient } from '../ai-intelligence/ai-llm.client';
import { parseJsonObjectLenient } from './ai-json-parse.util';
import { GEMINI_OPENAI_BASE_URL, isOpenAiReasoningModel, type AiProvider } from './ai-provider.util';

export type OrchLlmResult = {
  parsed: Record<string, unknown>;
  modelName: string;
  stubMode: boolean;
  provider: AiProvider;
};

export class OrchLlmError extends Error {
  constructor(
    message: string,
    readonly code: 'llm_not_configured' | 'gemini_key_missing' | 'custom_not_configured' | 'llm_error',
  ) {
    super(message);
    this.name = 'OrchLlmError';
  }
}

type ChatArgs = {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userContent: string;
  timeoutMs: number;
  maxTokens?: number;
  temperature?: number;
  reasoning: boolean;
  noJsonMode?: boolean;
};

/**
 * Orchestrator-only LLM caller.
 * - OpenAI non-reasoning models: delegates to the shared AiLlmClient (same as the other CRM AI features).
 * - OpenAI reasoning models (gpt-5x / gpt-6x): same endpoint/key, but sends max_completion_tokens and omits temperature.
 * - Gemini: Google's OpenAI-compatible endpoint with the stored Gemini key.
 * - custom ("AI khác"): any OpenAI-compatible endpoint configured by CEO/Admin (base URL + key + model).
 */
@Injectable()
export class AiOrchestratorLlmClient {
  constructor(
    private readonly shared: AiLlmClient,
    private readonly aiConfig: AiIntelligenceConfigService,
  ) {}

  get openAiKeyPresent(): boolean {
    return Boolean(this.aiConfig.llmApiKey);
  }

  async completeJson(input: {
    provider: AiProvider;
    model: string;
    geminiKey: string | null;
    systemPrompt: string;
    userContent: string;
    timeoutMs: number;
    maxTokens: number;
    temperature: number;
    stubJson: () => Record<string, unknown>;
    custom?: { baseUrl: string; apiKey: string | null } | null;
  }): Promise<OrchLlmResult> {
    if (input.provider === 'custom') {
      const c = input.custom;
      if (!c || !c.baseUrl || !c.apiKey || !input.model) {
        throw new OrchLlmError(
          'Đã chọn "AI khác" nhưng chưa cấu hình đủ Base URL, API key hoặc tên model. CEO/Admin vào Cài đặt AI Agent quản lý để cấu hình.',
          'custom_not_configured',
        );
      }
      const parsed = await this.chat({
        baseUrl: c.baseUrl,
        apiKey: c.apiKey,
        model: input.model,
        systemPrompt: input.systemPrompt,
        userContent: input.userContent,
        timeoutMs: input.timeoutMs,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
        reasoning: false,
      });
      return { parsed, modelName: input.model, stubMode: false, provider: 'custom' };
    }
    if (input.provider === 'gemini') {
      if (!input.geminiKey) {
        throw new OrchLlmError(
          'Đã chọn Gemini nhưng chưa có Gemini API key. CEO/Admin vào Cài đặt AI Agent quản lý để nhập key (hoặc đặt GEMINI_API_KEY).',
          'gemini_key_missing',
        );
      }
      const base = (process.env.PTT_AI_ORCH_GEMINI_BASE_URL ?? '').trim() || GEMINI_OPENAI_BASE_URL;
      const parsed = await this.chat({
        baseUrl: base,
        apiKey: input.geminiKey,
        model: input.model,
        systemPrompt: input.systemPrompt,
        userContent: input.userContent,
        timeoutMs: input.timeoutMs,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
        reasoning: false,
      });
      return { parsed, modelName: input.model, stubMode: false, provider: 'gemini' };
    }

    const reasoning = isOpenAiReasoningModel(input.model);
    if (!reasoning) {
      const res = await this.shared.completeJson({
        systemPrompt: input.systemPrompt,
        userContent: input.userContent,
        model: input.model,
        stubJson: input.stubJson,
        timeoutMs: input.timeoutMs,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
      });
      return { parsed: res.parsed, modelName: res.modelName, stubMode: res.stubMode, provider: 'openai' };
    }
    const key = this.aiConfig.llmApiKey;
    if (!key) {
      return { parsed: input.stubJson(), modelName: input.model + '-stub', stubMode: true, provider: 'openai' };
    }
    const base = (process.env.PTT_AI_LLM_BASE_URL ?? '').trim() || 'https://api.openai.com/v1';
    const parsed = await this.chat({
      baseUrl: base,
      apiKey: key,
      model: input.model,
      systemPrompt: input.systemPrompt,
      userContent: input.userContent,
      timeoutMs: input.timeoutMs,
      maxTokens: input.maxTokens,
      reasoning: true,
    });
    return { parsed, modelName: input.model, stubMode: false, provider: 'openai' };
  }

  /** Tiny server-side key check (never returns the key). */
  async testKey(
    provider: AiProvider,
    model: string,
    geminiKey: string | null,
    custom?: { baseUrl: string; apiKey: string | null } | null,
  ): Promise<{ ok: boolean; message: string; latency_ms: number }> {
    const t0 = Date.now();
    try {
      const res = await this.completeJson({
        provider,
        model,
        geminiKey,
        custom: custom ?? null,
        systemPrompt: 'Reply JSON only.',
        userContent: 'Return {"ok":true}',
        timeoutMs: 60000,
        maxTokens: 200,
        temperature: 0,
        stubJson: () => ({ ok: false, stub: true }),
      });
      if (res.stubMode) return { ok: false, message: 'Chưa có OpenAI key (AI_LLM_API_KEY) trong cấu hình CRM.', latency_ms: Date.now() - t0 };
      return { ok: true, message: 'OK — ' + provider + ' / ' + model + ' trả lời hợp lệ.', latency_ms: Date.now() - t0 };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message.slice(0, 400) : String(err), latency_ms: Date.now() - t0 };
    }
  }

  private async chat(a: ChatArgs): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), a.timeoutMs);
    const root = a.baseUrl.replace(/\/+$/, '');
    const body: Record<string, unknown> = {
      model: a.model,
      messages: [
        { role: 'system', content: a.noJsonMode ? a.systemPrompt + '\nTrả lời CHỈ bằng một JSON object hợp lệ, ngắn gọn, không markdown, không giải thích.' : a.systemPrompt },
        { role: 'user', content: a.userContent },
      ],
    };
    if (!a.noJsonMode) body.response_format = { type: 'json_object' };
    if (a.reasoning) {
      if (a.maxTokens) body.max_completion_tokens = a.maxTokens;
    } else {
      body.temperature = a.temperature ?? 0.2;
      if (a.maxTokens) body.max_tokens = a.maxTokens;
    }
    try {
      const response = await fetch(root + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + a.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await response.text();
        // Groq JSON mode sometimes fails to validate generated JSON (HTTP 400 json_validate_failed).
        // Retry once without response_format, asking for compact JSON, then parse leniently.
        if (!a.noJsonMode && response.status === 400 && /json_validate_failed|Failed to generate JSON/i.test(detail)) {
          clearTimeout(timer);
          return this.chat({ ...a, noJsonMode: true });
        }
        throw new OrchLlmError('LLM HTTP ' + response.status + ': ' + detail.slice(0, 300), 'llm_error');
      }
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      };
      const choice = payload.choices?.[0];
      const content = choice?.message?.content ?? '';
      if (!content.trim()) {
        throw new OrchLlmError('LLM trả về rỗng (finish_reason=' + String(choice?.finish_reason ?? '') + ')', 'llm_error');
      }
      const parsed = parseJsonObjectLenient(content);
      if (!parsed) {
        throw new OrchLlmError('LLM không trả về JSON object (json_validate_failed parse)', 'llm_error');
      }
      return parsed;
    } catch (err) {
      if (err instanceof OrchLlmError) throw err;
      if (err instanceof Error && err.name === 'AbortError') throw new OrchLlmError('LLM timeout sau ' + a.timeoutMs + 'ms', 'llm_error');
      throw new OrchLlmError(err instanceof Error ? err.message : String(err), 'llm_error');
    } finally {
      clearTimeout(timer);
    }
  }
}
