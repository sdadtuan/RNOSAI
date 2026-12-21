import { ForbiddenException } from '@nestjs/common';
import { StaffContractCeoApproveGuard } from './staff-contract-ceo-approve.guard';

function ctx(user?: object, via?: 'internal' | 'jwt') {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ staffUser: user, staffAuthVia: via }),
    }),
  };
}

describe('StaffContractCeoApproveGuard', () => {
  const staffAuth = {
    isSuperAdminUser: jest.fn(),
    me: jest.fn(),
  };
  let guard: StaffContractCeoApproveGuard;

  beforeEach(() => {
    jest.resetAllMocks();
    guard = new StaffContractCeoApproveGuard(staffAuth as never);
  });

  it('allows internal key', async () => {
    await expect(guard.canActivate(ctx(undefined, 'internal') as never)).resolves.toBe(true);
  });

  it('allows super admin', async () => {
    staffAuth.isSuperAdminUser.mockResolvedValue(true);
    await expect(guard.canActivate(ctx({ sub: '1' }, 'jwt') as never)).resolves.toBe(true);
  });

  it('allows CEO position', async () => {
    staffAuth.isSuperAdminUser.mockResolvedValue(false);
    staffAuth.me.mockResolvedValue({ position_code: 'CEO' });
    await expect(guard.canActivate(ctx({ sub: '2' }, 'jwt') as never)).resolves.toBe(true);
  });

  it('rejects GDKD', async () => {
    staffAuth.isSuperAdminUser.mockResolvedValue(false);
    staffAuth.me.mockResolvedValue({ position_code: 'GDKD' });
    await expect(guard.canActivate(ctx({ sub: '3' }, 'jwt') as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});