import { ForbiddenException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { SeoAgentController } from './seo-agent.controller';
import { decideTestRun, normalizeSiteDomain } from './seo-onboarding.util';

describe('onboarding site and test-run rules', () => {
  it('normalizes hostnames and rejects empty or invalid domains', () => {
    expect(normalizeSiteDomain('https://www.pttstore.com/')).toBe('pttstore.com');
    expect(normalizeSiteDomain('pttstore.com:8080')).toBe('pttstore.com');
    expect(normalizeSiteDomain('pttstore.com?utm=1')).toBe('pttstore.com');
    expect(normalizeSiteDomain('pttstore.com#top')).toBe('pttstore.com');
    expect(normalizeSiteDomain('user@pttstore.com')).toBe('pttstore.com');
    expect(normalizeSiteDomain('//pttstore.com')).toBe('pttstore.com');
    expect(normalizeSiteDomain('HTTPS://WWW.PTTSTORE.COM/a')).toBe('pttstore.com');
    expect(normalizeSiteDomain('https://münchen.de/path')).toBe('xn--mnchen-3ya.de');
    expect(() => normalizeSiteDomain('ftp://x')).toThrow(UnprocessableEntityException);
    expect(() => normalizeSiteDomain('')).toThrow(UnprocessableEntityException);
    expect(() => normalizeSiteDomain('   ')).toThrow(UnprocessableEntityException);
  });

  it('lets PageSpeed and GSC pass without a cap and still checks later paid nodes', () => {
    const free = decideTestRun({
      workerEnabled: true,
      customerId: '42',
      caps: [],
      nodes: [
        { provider: 'pagespeed', costUsd: 0 },
        { provider: 'gsc', costUsd: 0 },
      ],
    });
    expect(free.status).toBe('dry_run');
    expect(free.message).toContain('Đủ điều kiện chạy');
    const mixed = decideTestRun({
      workerEnabled: true,
      customerId: '42',
      caps: [],
      nodes: [
        { provider: 'pagespeed', costUsd: 0 },
        { provider: 'openai', costUsd: 0.02 },
      ],
    });
    expect(mixed.status).toBe('waiting_budget');
    expect(mixed.message).toContain('Thiếu trần ngân sách');
  });

  it('stops a paid provider when no cap is configured', () => {
    const decision = decideTestRun({
      workerEnabled: true,
      customerId: '42',
      caps: [],
      nodes: [{ provider: 'openai', costUsd: 0.02 }],
    });
    expect(decision.status).toBe('waiting_budget');
    expect(decision.nodes).toEqual([{ provider: 'openai', costUsd: 0.02 }]);
  });

  it('says the worker is off instead of queueing', () => {
    const decision = decideTestRun({
      workerEnabled: false,
      customerId: '42',
      caps: [],
      nodes: [{ provider: 'pagespeed', costUsd: 0 }],
    });
    expect(decision.status).toBe('worker_disabled');
    expect(decision.message).toContain('AUTOMATION_WORKER_ENABLED');
    expect(decision.message).toContain('không xếp hàng');
  });

  it('requires an approver on the test-run route and on key-page edits', () => {
    const testRun = Reflect.getMetadata(GUARDS_METADATA, SeoAgentController.prototype.testRun) as unknown[];
    const setKey = Reflect.getMetadata(GUARDS_METADATA, SeoAgentController.prototype.setPageKey) as unknown[];
    expect(testRun).toContain(StaffAutomationApproverGuard);
    expect(setKey).toContain(StaffAutomationApproverGuard);
  });

  it('rejects a non-approver and an internal key', async () => {
    const guard = new StaffAutomationApproverGuard({
      me: async () => ({ position_code: 'sales' }),
    } as never);
    const context = (user: unknown, via: 'jwt' | 'internal') => ({
      switchToHttp: () => ({ getRequest: () => ({ staffUser: user, staffAuthVia: via }) }),
    });
    await expect(guard.canActivate(context({ sub: '1' }, 'jwt') as never)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(context(null, 'internal') as never)).rejects.toBeInstanceOf(UnauthorizedException);
    const allowed = new StaffAutomationApproverGuard({
      me: async () => ({ position_code: 'ceo-hn' }),
    } as never);
    await expect(allowed.canActivate(context({ sub: '1' }, 'jwt') as never)).resolves.toBe(true);
  });
});
