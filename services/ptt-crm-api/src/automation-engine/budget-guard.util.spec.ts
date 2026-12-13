import { BudgetCap, evaluateBudget, statusAfterBudget } from './budget-guard.util';

const spend = { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: { dailyUsd: 0, monthlyUsd: 0 }, project: { dailyUsd: 0, monthlyUsd: 0 } };

function cap(partial: Partial<BudgetCap> & Pick<BudgetCap, 'scope' | 'provider'>): BudgetCap {
  return {
    scopeId: partial.scope === 'global' ? null : 'c1',
    dailyCapUsd: 10,
    monthlyCapUsd: 100,
    active: true,
    ...partial,
  };
}

describe('evaluateBudget', () => {
  it('blocks when the customer cap is not configured', () => {
    const decision = evaluateBudget({
      provider: 'openai',
      costUsd: 0.01,
      customerId: 'c1',
      projectId: null,
      caps: [cap({ scope: 'global', provider: 'all', scopeId: null })],
      spend,
    });
    expect(decision).toEqual({ allow: false, reason: 'unconfigured', tier: 'customer' });
  });

  it('blocks the project tier without blocking a lower tier that is still under its cap', () => {
    const decision = evaluateBudget({
      provider: 'openai',
      costUsd: 1,
      customerId: 'c1',
      projectId: 'p1',
      caps: [
        cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: 50 }),
        cap({ scope: 'customer', provider: 'openai', scopeId: 'c1', dailyCapUsd: 20 }),
        cap({ scope: 'project', provider: 'openai', scopeId: 'p1', dailyCapUsd: 0.5 }),
      ],
      spend,
    });
    expect(decision).toEqual({ allow: false, reason: 'daily', tier: 'project' });
  });

  it('blocks the global cap when that tier is exceeded', () => {
    const decision = evaluateBudget({
      provider: 'openai',
      costUsd: 5,
      customerId: null,
      projectId: null,
      caps: [cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: 1 })],
      spend,
    });
    expect(decision).toEqual({ allow: false, reason: 'daily', tier: 'global' });
    expect(statusAfterBudget(decision)).toBe('waiting_budget');
  });

  it('blocks the customer cap and the provider-specific cap', () => {
    const customer = evaluateBudget({
      provider: 'gemini',
      costUsd: 3,
      customerId: 'c1',
      projectId: null,
      caps: [
        cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: 100 }),
        cap({ scope: 'customer', provider: 'all', scopeId: 'c1', dailyCapUsd: 1 }),
      ],
      spend,
    });
    expect(customer).toEqual({ allow: false, reason: 'daily', tier: 'customer' });
    const provider = evaluateBudget({
      provider: 'openai',
      costUsd: 2,
      customerId: 'c1',
      projectId: 'p1',
      caps: [
        cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: 100 }),
        cap({ scope: 'customer', provider: 'openai', scopeId: 'c1', dailyCapUsd: 0.5 }),
        cap({ scope: 'customer', provider: 'all', scopeId: 'c1', dailyCapUsd: 50 }),
        cap({ scope: 'project', provider: 'openai', scopeId: 'p1', dailyCapUsd: 20 }),
      ],
      spend,
    });
    expect(provider).toEqual({ allow: false, reason: 'daily', tier: 'customer' });
    expect(statusAfterBudget(provider)).toBe('waiting_budget');
  });

  it('blocks when the project cap for that provider is exceeded', () => {
    const decision = evaluateBudget({
      provider: 'perplexity',
      costUsd: 1,
      customerId: 'c1',
      projectId: 'p1',
      caps: [
        cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: 50 }),
        cap({ scope: 'customer', provider: 'perplexity', scopeId: 'c1', dailyCapUsd: 20 }),
        cap({ scope: 'project', provider: 'perplexity', scopeId: 'p1', dailyCapUsd: 0.25 }),
      ],
      spend,
    });
    expect(decision).toEqual({ allow: false, reason: 'daily', tier: 'project' });
    expect(statusAfterBudget(decision)).toBe('waiting_budget');
  });

  it('blocks when daily_cap_usd is null', () => {
    const decision = evaluateBudget({
      provider: 'openai',
      costUsd: 0.01,
      customerId: null,
      projectId: null,
      caps: [cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: null, monthlyCapUsd: 100 })],
      spend,
    });
    expect(decision).toEqual({ allow: false, reason: 'unconfigured', tier: 'global' });
    expect(statusAfterBudget(decision)).toBe('waiting_budget');
  });

  it('allows PageSpeed and GSC with no cap and still blocks a paid provider', () => {
    const free = evaluateBudget({
      provider: 'pagespeed',
      costUsd: 0,
      customerId: 'c1',
      projectId: null,
      caps: [],
      spend,
    });
    expect(free).toEqual({ allow: true, warn: false });
    expect(statusAfterBudget(free)).toBe('ok');
    const gsc = evaluateBudget({
      provider: 'gsc',
      costUsd: 0,
      customerId: null,
      projectId: null,
      caps: [],
      spend,
    });
    expect(gsc.allow).toBe(true);
    const paid = evaluateBudget({
      provider: 'openai',
      costUsd: 0.01,
      customerId: null,
      projectId: null,
      caps: [],
      spend,
    });
    expect(paid).toEqual({ allow: false, reason: 'unconfigured', tier: 'global' });
    expect(statusAfterBudget(paid)).toBe('waiting_budget');
  });

  it('still enforces an explicit PageSpeed cap when one is configured', () => {
    const decision = evaluateBudget({
      provider: 'pagespeed',
      costUsd: 1,
      customerId: null,
      projectId: null,
      caps: [cap({ scope: 'global', provider: 'pagespeed', scopeId: null, dailyCapUsd: 0.1 })],
      spend,
    });
    expect(decision).toEqual({ allow: false, reason: 'daily', tier: 'global' });
  });

  it('warns at 80 percent and allows under the cap', () => {
    const decision = evaluateBudget({
      provider: 'gemini',
      costUsd: 1,
      customerId: 'c1',
      projectId: null,
      caps: [
        cap({ scope: 'global', provider: 'all', scopeId: null, dailyCapUsd: 10 }),
        cap({ scope: 'customer', provider: 'all', scopeId: 'c1', dailyCapUsd: 10 }),
      ],
      spend: { ...spend, customer: { dailyUsd: 7.5, monthlyUsd: 7.5 } },
    });
    expect(decision).toEqual({ allow: true, warn: true });
  });
});
