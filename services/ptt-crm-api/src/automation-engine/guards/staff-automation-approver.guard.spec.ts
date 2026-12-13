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

  it('returns 403 when the configure cap is missing', async () => {
    staffAuth.me.mockResolvedValue({ position_code: 'ceo', caps: [] });
    staffAuth.hasCap.mockReturnValue(false);
    await expect(
      guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows a CEO who also has configure', async () => {
    staffAuth.me.mockResolvedValue({ position_code: 'ceo', caps: [] });
    staffAuth.hasCap.mockReturnValue(true);
    await expect(guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } }))).resolves.toBe(true);
  });

  it('does not treat an internal key as an approver', async () => {
    await expect(guard.canActivate(context({ staffAuthVia: 'internal' }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
