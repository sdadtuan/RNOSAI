import { SeoEnv } from './seo-providers';

/** SEO Agent never reads the shared OPENAI_API_KEY. Missing dedicated key means the node is not configured. */
export function seoOpenAiKey(env: SeoEnv | NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  return String(env.SEO_OPENAI_API_KEY ?? '').trim();
}

export function seoOpenAiAuthHeader(env: SeoEnv | NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  return `Bearer ${seoOpenAiKey(env)}`;
}

export function seoOpenAiConfigured(env: SeoEnv | NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  return seoOpenAiKey(env).length > 0;
}
