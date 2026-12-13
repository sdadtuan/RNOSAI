import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ExecutionContext } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-approver.util';
import { StaffAutomationApproverGuard } from './staff-automation-approver.guard';

function context(req: object): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext;
}

describe('StaffAutomationApproverGuard', () => {
  const staffAuth = {
    me: jest.fn(),
    hasCap: jest.fn(),
  };
  const guard = new StaffAutomationApproverGuard(staffAuth as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 403 when a non-approver activates or decides', async () => {
    staffAuth.me.mockResolvedValue({ position_code: 'super-admin', caps: [] });
    staffAuth.hasCap.mockReturnValue(true);
    await expect(
      guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } })),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('returns 403 when a non-approver edits the budget', () => {
    expect(() => assertAutomationApprover('super-admin', 'budget_edit_denied')).toThrow(ForbiddenException);
    try {
      assertAutomationApprover('admin', 'budget_edit_denied');
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getStatus()).toBe(403);
      expect((err as ForbiddenException).getResponse()).toMatchObject({ error: 'budget_edit_denied' });
    }
  });

  it.each(['ceo', 'ceo-x', 'ceo_x', 'mkl'])('allows %s without the configure cap', async (position) => {
    staffAuth.me.mockResolvedValue({ position_code: position, caps: [] });
    staffAuth.hasCap.mockReturnValue(false);
    await expect(guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } }))).resolves.toBe(true);
    expect(staffAuth.hasCap).not.toHaveBeenCalled();
  });

  it.each(['admin', 'super-admin', 'mkt-01', 'mkt01'])('denies %s even with configure', async (position) => {
    staffAuth.me.mockResolvedValue({ position_code: position, caps: [] });
    staffAuth.hasCap.mockReturnValue(true);
    await expect(
      guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('does not treat an internal key as an approver', async () => {
    await expect(guard.canActivate(context({ staffAuthVia: 'internal' }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
