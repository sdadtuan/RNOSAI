import { BadRequestException } from '@nestjs/common';
import { assertBudgetWrite, assertPublicHostname } from './budget-write.util';

describe('assertBudgetWrite', () => {
  it('accepts a paid cap, a customer id, and a public host', () => {
    expect(() => assertBudgetWrite({
      caps: [
        { scope: 'global', provider: 'openai', daily_cap_usd: 1, monthly_cap_usd: 10 },
        { scope: 'customer', scope_id: '42', provider: 'gemini', daily_cap_usd: null, monthly_cap_usd: 0 },
      ],
      hosts: ['hooks.example.com'],
      approval_ttl_hours: 48,
    })).not.toThrow();
    expect(assertPublicHostname('Hooks.Example.com.')).toBe('hooks.example.com');
  });

  it('rejects unknown scope or provider, negative and NaN amounts, and a missing customer id', () => {
    expect(() => assertBudgetWrite({ caps: [{ scope: 'team', provider: 'openai' }] })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ caps: [{ scope: 'global', provider: 'claude' }] })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ caps: [{ scope: 'global', provider: 'openai', daily_cap_usd: -1 }] })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ caps: [{ scope: 'global', provider: 'openai', monthly_cap_usd: Number.NaN }] })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ caps: [{ scope: 'customer', provider: 'openai', scope_id: '' }] })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ caps: [{ scope: 'customer', provider: 'openai', scope_id: 'ptt' }] })).toThrow(BadRequestException);
  });

  it('rejects TTL outside 1-720 and private, local, or wildcard hosts', () => {
    expect(() => assertBudgetWrite({ approval_ttl_hours: 0 })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ approval_ttl_hours: 721 })).toThrow(BadRequestException);
    expect(() => assertBudgetWrite({ approval_ttl_hours: 1.5 })).toThrow(BadRequestException);
    for (const host of ['*.example.com', 'localhost', 'db.internal', '127.0.0.1', '10.1.2.3', '192.168.0.4', '172.16.0.1', '::1']) {
      expect(() => assertBudgetWrite({ hosts: [host] })).toThrow(BadRequestException);
    }
  });
});
