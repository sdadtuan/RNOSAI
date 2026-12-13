import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { SeoAgentController } from './seo-agent.controller';
import { decideTestRun, normalizeSiteDomain } from './seo-onboarding.util';

describe('onboarding site and test-run rules', () => {
  it('normalizes a domain without inventing a path', () => {
    expect(normalizeSiteDomain('https://PTTStore.com/san-pham/')).toBe('pttstore.com');
    expect(normalizeSiteDomain(' PTTStore.com. ')).toBe('pttstore.com');
  });

  it('lets PageSpeed and GSC run without a cap', () => {
    for (const provider of ['pagespeed', 'gsc']) {
      expect(decideTestRun({
        workerEnabled: true,
        provider,
        costUsd: 0,
        customerId: '42',
        caps: [],
      }).status).toBe('dry_run');
    }
  });

  it('stops a paid provider in waiting_budget when no cap is configured', () => {
    const decision = decideTestRun({
      workerEnabled: true,
      provider: 'openai',
      costUsd: 0.02,
      customerId: '42',
      caps: [],
    });
    expect(decision.status).toBe('waiting_budget');
  });

  it('says the worker is off instead of queueing', () => {
    const decision = decideTestRun({
      workerEnabled: false,
      provider: 'pagespeed',
      costUsd: 0,
      customerId: '42',
      caps: [],
    });
    expect(decision.status).toBe('worker_disabled');
    expect(decision.message).toContain('AUTOMATION_WORKER_ENABLED');
  });

  it('requires an approver on the test-run route', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, SeoAgentController.prototype.testRun) as unknown[];
    expect(guards).toContain(StaffAutomationApproverGuard);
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
