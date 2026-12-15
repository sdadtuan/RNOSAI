import { FakeLlmClient } from './meta-agent-fake-llm';

describe('meta-agent fake llm', () => {
  it('returns the recorded response and does not choose a model', () => {
    const client = new FakeLlmClient({ text: 'mau cau', parsed: { ok: true } });
    expect(client.complete('Khach Test A')).toEqual({ text: 'mau cau', parsed: { ok: true } });
    expect(client.prompts).toEqual(['Khach Test A']);
  });
});
