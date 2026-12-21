import { UnauthorizedException } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from './staff-or-internal-key.guard';

describe('StaffOrInternalKeyGuard', () => {
  const config = { authDisabled: true, internalKey: null as string | null };
  const staffAuth = { verifyAccessToken: jest.fn() };
  const guard = new StaffOrInternalKeyGuard(config as never, staffAuth as never);

  function ctx(headers: Record<string, string> = {}, query: Record<string, string> = {}) {
    const req = { headers, query, path: '/api/crm/leads', staffAuthVia: undefined as string | undefined };
    return {
      switchToHttp: () => ({ getRequest: () => req }),
      req,
    };
  }

  beforeEach(() => {
    jest.resetAllMocks();
    config.authDisabled = false;
    config.internalKey = null;
  });

  it('401 when no JWT, no key, and internal key unset', () => {
    config.authDisabled = true;
    expect(() => guard.canActivate(ctx() as never)).toThrow(UnauthorizedException);
  });

  it('401 when no JWT and wrong internal key', () => {
    config.internalKey = 'expected';
    expect(() => guard.canActivate(ctx({ 'x-ptt-internal-key': 'wrong' }) as never)).toThrow(
      UnauthorizedException,
    );
  });

  it('allows valid internal key without JWT', () => {
    config.internalKey = 'expected';
    const { req, ...ctxRest } = ctx({ 'x-ptt-internal-key': 'expected' });
    const ok = guard.canActivate(ctxRest as never);
    expect(ok).toBe(true);
    expect(req.staffAuthVia).toBe('internal');
  });

  it('allows valid staff JWT without internal key', async () => {
    config.internalKey = 'expected';
    staffAuth.verifyAccessToken.mockResolvedValue({ sub: 'user@ptt.vn', scope: 'staff' });
    const { req, ...ctxRest } = ctx({ authorization: 'Bearer jwt-token' });
    await expect(guard.canActivate(ctxRest as never)).resolves.toBe(true);
    expect(req.staffAuthVia).toBe('jwt');
    expect(staffAuth.verifyAccessToken).toHaveBeenCalledWith('jwt-token');
  });
});