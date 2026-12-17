import { UnauthorizedException } from '@nestjs/common';
import { InternalKeyGuard } from './internal-key.guard';

describe('InternalKeyGuard', () => {
  const config = { authDisabled: true, internalKey: null as string | null };
  const guard = new InternalKeyGuard(config as never);

  it('401 when key unset even if authDisabled', () => {
    config.authDisabled = true;
    config.internalKey = null;
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: {} }),
      }),
    };
    expect(() => guard.canActivate(ctx as never)).toThrow(UnauthorizedException);
  });

  it('401 when configured key but header missing', () => {
    config.internalKey = 'expected';
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: {} }),
      }),
    };
    expect(() => guard.canActivate(ctx as never)).toThrow(UnauthorizedException);
  });

  it('allows matching internal key', () => {
    config.internalKey = 'expected';
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: { 'x-ptt-internal-key': 'expected' } }),
      }),
    };
    expect(guard.canActivate(ctx as never)).toBe(true);
  });
});