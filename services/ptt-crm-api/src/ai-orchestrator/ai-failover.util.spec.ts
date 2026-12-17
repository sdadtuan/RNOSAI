import { classifyLlmError, normalizeFailover, planProviderOrder, DEFAULT_FAILOVER } from './ai-failover.util';

describe('provider failover utils', () => {
  const now = Date.now();
  it('normalizes list and appends missing providers', () => {
    expect(normalizeFailover(null)).toEqual(DEFAULT_FAILOVER);
    expect(normalizeFailover([{ provider: 'openai', enabled: false }, { provider: 'openai', enabled: true }, 'bogus'])).toEqual([
      { provider: 'openai', enabled: false },
      { provider: 'gemini', enabled: true },
      { provider: 'custom', enabled: true },
    ]);
  });

  it('orders primary first, then enabled backups, skipping the primary duplicate', () => {
    const p = planProviderOrder('gemini', DEFAULT_FAILOVER, {}, now);
    expect(p.order).toEqual(['gemini', 'custom', 'openai']);
    const q = planProviderOrder('openai', [{ provider: 'gemini', enabled: false }, { provider: 'custom', enabled: true }, { provider: 'openai', enabled: true }], {}, now);
    expect(q.order).toEqual(['openai', 'custom']);
  });

  it('moves providers in cooldown to the end (last resort)', () => {
    const health = { gemini: { cooldown_until: new Date(now + 60_000).toISOString() } };
    expect(planProviderOrder('gemini', DEFAULT_FAILOVER, health, now).order).toEqual(['custom', 'openai', 'gemini']);
    const expired = { gemini: { cooldown_until: new Date(now - 1000).toISOString() } };
    expect(planProviderOrder('gemini', DEFAULT_FAILOVER, expired, now).order).toEqual(['gemini', 'custom', 'openai']);
  });

  it('classifies billing/auth vs transient vs other', () => {
    expect(classifyLlmError('LLM HTTP 401: invalid')).toBe('billing_auth');
    expect(classifyLlmError('LLM HTTP 402: billing_not_configured')).toBe('billing_auth');
    expect(classifyLlmError('LLM HTTP 429: insufficient_quota')).toBe('billing_auth');
    expect(classifyLlmError('credit_balance_exhausted')).toBe('billing_auth');
    expect(classifyLlmError('LLM HTTP 429: rate limit')).toBe('transient');
    expect(classifyLlmError('LLM HTTP 503: UNAVAILABLE high demand')).toBe('transient');
    expect(classifyLlmError('request timeout')).toBe('transient');
    expect(classifyLlmError('LLM HTTP 400: bad schema')).toBe('other');
  });
});
