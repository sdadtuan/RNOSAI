/** Named model and price constants. Caps stay in the database. Config UI is deferred. */

export const SEO_MODEL_OPENAI = 'gpt-4o-mini';
export const SEO_MODEL_EMBEDDING = 'text-embedding-3-small';
export const SEO_EMBEDDING_DIMS = 256;
export const SEO_MODEL_GEMINI = 'gemini-2.0-flash';
export const SEO_MODEL_PERPLEXITY = 'sonar';

/** USD per 1,000 tokens. Used only to estimate a reserve and to price a returned usage object. */
export const OPENAI_INPUT_USD_PER_1K = 0.00015;
export const OPENAI_OUTPUT_USD_PER_1K = 0.0006;
export const GEMINI_USD_PER_1K = 0.0001;
export const PERPLEXITY_USD_PER_CALL = 0.005;
export const DATAFORSEO_USD_PER_TASK = 0.002;
/** Depth 100 SERP reserve. Separate from the depth-30 task price. Ten result pages at the task unit. */
export const DATAFORSEO_USD_PER_DEPTH_100_TASK = 0.02;
/** SERP live advanced with load_async_ai_overview. Higher than the regular SERP task price. */
export const DATAFORSEO_USD_PER_AI_OVERVIEW_TASK = 0.004;
/** OpenAI web_search tool fee per call, on top of token usage. */
export const OPENAI_WEB_SEARCH_USD_PER_CALL = 0.01;

export function openaiEstimateUsd(inputTokens: number, outputTokens: number): number {
  const input = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const output = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  return Math.round((input / 1000) * OPENAI_INPUT_USD_PER_1K * 1e6) / 1e6
    + Math.round((output / 1000) * OPENAI_OUTPUT_USD_PER_1K * 1e6) / 1e6;
}

export function costFromUsage(usage: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number; total_tokens?: number } | null | undefined, fallback: number): number {
  if (!usage) return fallback;
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
  if (input > 0 || output > 0) return openaiEstimateUsd(input, output);
  return fallback;
}
