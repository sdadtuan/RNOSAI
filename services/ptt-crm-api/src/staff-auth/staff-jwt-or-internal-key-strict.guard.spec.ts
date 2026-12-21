import { UnauthorizedException } from '@nestjs/common';
import { StaffJwtOrInternalKeyStrictGuard } from './staff-jwt-or-internal-key-strict.guard';

describe('StaffJwtOrInternalKeyStrictGuard', () => {
  const config = { authDisabled: true, internalKey: null as string | null };
  const staffAuth = { verifyAccessToken: jest.fn() };
  const guard = new StaffJwtOrInternalKeyStrictGuard(config as never, staffAuth as never);

  beforeEach(() => {
    jest.resetAllMocks();
    config.authDisabled = true;
    config.internalKey = null;
  });

  function ctx(headers: Record<string, string> = {}, query: Record<string, string> = {}) {
    const req = { headers, query, path: '/api/crm/p13/pricing-library/items' };
    return {
      switchToHttp: () => ({ getRequest: () => req }),
    };
  }

  it('401 when no JWT and no internal key even if authDisabled', () => {
    config.authDisabled = true;
    config.internalKey = null;
    expect(() => guard.canActivate(ctx() as never)).toThrow(UnauthorizedException);
  });

  it('401 when no JWT and wrong internal key', () => {
    config.internalKey = 'expected';
    expect(() => guard.canActivate(ctx({ 'x-ptt-internal-key': 'wrong' }) as never)).toThrow(UnauthorizedException);
  });

  it('allows valid internal key without JWT', () => {
    config.internalKey = 'expected';
    const req = { headers: { 'x-ptt-internal-key': 'expected' }, query: {}, path: '/', staffAuthVia: undefined as string | undefined };
    const ok = guard.canActivate({
      switchToHttp: () => ({ getRequest: () => req }),
    } as never);
    expect(ok).toBe(true);
    expect(req.staffAuthVia).toBe('internal');
  });

  it('allows valid staff JWT', async () => {
    config.internalKey = 'expected';
    staffAuth.verifyAccessToken.mockResolvedValue({ sub: 'u@ptt.vn', scope: 'staff' });
    const req = {
      headers: { authorization: 'Bearer tok' },
      query: {},
      path: '/',
      staffAuthVia: undefined as string | undefined,
    };
    await expect(
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => req }),
      } as never),
    ).resolves.toBe(true);
    expect(req.staffAuthVia).toBe('jwt');
  });
});