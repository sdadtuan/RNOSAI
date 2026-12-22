import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { isAutomationApprover } from '../../automation-engine/automation-approver.util';
import { StaffAutomationApproverGuard } from '../../automation-engine/guards/staff-automation-approver.guard';
import { assertSeoApprover, isSeoApprover } from '../seo-approver.util';
import { StaffSeoApproverGuard } from './staff-seo-approver.guard';

function context(req: object): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext;
}

const JWT = { staffAuthVia: 'jwt', staffUser: { sub: 'u1' } };

describe('StaffSeoApproverGuard', () => {
  it.each(['acm', 'ACM', 'KD-01', 'kd01', 'ceo', 'ceo-hn', 'ceo_x', 'mkl', 'MKL'])('allows %s', async (code) => {
    const guard = new StaffSeoApproverGuard({ me: async () => ({ position_code: code, caps: [] }) } as never);
    await expect(guard.canActivate(context(JWT))).resolves.toBe(true);
  });

  it.each(['ae', 'AE', 'sales', 'mkt-01', 'mkt01', 'admin', 'super-admin', 'gdkd', ''])('returns 403 for %p', async (code) => {
    const guard = new StaffSeoApproverGuard({ me: async () => ({ position_code: code, caps: [] }) } as never);
    await expect(guard.canActivate(context(JWT))).rejects.toMatchObject({
      status: 403,
      response: { error: 'approver_required' },
    });
  });

  it('does not treat an internal key or a missing user as an approver', async () => {
    const guard = new StaffSeoApproverGuard({ me: jest.fn() } as never);
    await expect(guard.canActivate(context({ staffAuthVia: 'internal' }))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(guard.canActivate(context({ staffAuthVia: 'jwt' }))).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('isSeoApprover', () => {
  it('adds Account Manager on top of the automation approvers', () => {
    expect(isSeoApprover('acm')).toBe(true);
    expect(isSeoApprover({ position_code: 'KD-01' })).toBe(true);
    expect(isSeoApprover('ceo')).toBe(true);
    expect(isSeoApprover('mkl')).toBe(true);
    expect(isSeoApprover('ae')).toBe(false);
    expect(isSeoApprover(null)).toBe(false);
    expect(() => assertSeoApprover('ae')).toThrow(ForbiddenException);
    expect(() => assertSeoApprover('kd01')).not.toThrow();
  });
});

describe('automation approval stays CEO / MKL', () => {
  it.each(['acm', 'ACM', 'KD-01', 'kd-01', 'kd01'])('isAutomationApprover(%s) is still false', (code) => {
    expect(isAutomationApprover(code)).toBe(false);
    expect(isAutomationApprover({ position_code: code })).toBe(false);
  });

  it.each(['acm', 'KD-01', 'kd01'])('StaffAutomationApproverGuard still returns 403 for %s', async (code) => {
    const guard = new StaffAutomationApproverGuard({ me: async () => ({ position_code: code, caps: [] }) } as never);
    await expect(guard.canActivate(context(JWT))).rejects.toBeInstanceOf(ForbiddenException);
  });
});
