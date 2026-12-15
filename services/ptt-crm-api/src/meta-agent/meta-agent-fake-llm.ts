/**
 * Recorded LLM client for tests. complete() does not call a provider.
 * Production modules must not import this file.
 */

export interface FakeLlmResponse {
  readonly text: string;
  readonly parsed?: Record<string, unknown> | null;
}

export class FakeLlmClient {
  readonly prompts: string[] = [];

  constructor(private readonly response: FakeLlmResponse) {}

  complete(prompt: string): FakeLlmResponse {
    this.prompts.push(prompt);
    return this.response;
  }
}
