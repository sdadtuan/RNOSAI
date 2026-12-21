import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { P13PricingLibraryManageGuard, P13PricingLibraryViewGuard } from './catalog-library.guard';
import { P13CatalogLibraryController } from './catalog-library.controller';

describe('pricing-library auth (T436 follow-up)', () => {
  const staffAuth = {
    me: jest.fn(),
    hasCap: jest.fn((_caps: unknown, section: string, action: string) => {
      if (section === 'p13_catalog' && action === 'manage') return false;
      if (section === 'p13_catalog' && action === 'view') return true;
      return false;
    }),
  };
  const viewGuard = new P13PricingLibraryViewGuard(staffAuth as never);
  const manageGuard = new P13PricingLibraryManageGuard(staffAuth as never);

  function req(over: Record<string, unknown> = {}) {
    return { staffUser: { sub: '1', email: 'ae@local' }, staffAuthVia: 'jwt' as const, ...over };
  }

  function ctx(request: Record<string, unknown>) {
    return { switchToHttp: () => ({ getRequest: () => request }) };
  }

  it('anonymous view → 401', async () => {
    await expect(viewGuard.canActivate(ctx({}) as never)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('AE view → ok without manage', async () => {
    staffAuth.me.mockResolvedValue({ position_code: 'AE', caps: [] });
    await expect(viewGuard.canActivate(ctx(req()) as never)).resolves.toBe(true);
  });

  it('AE manage → 403', async () => {
    staffAuth.me.mockResolvedValue({ position_code: 'AE', caps: [] });
    await expect(manageGuard.canActivate(ctx(req()) as never)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('controller access denies money for AE and internal', async () => {
    const library = { assertCanViewMoney: (code: string) => code === 'CEO' || code === 'SUPER-ADMIN', listItems: jest.fn() };
    const ctrl = new P13CatalogLibraryController(library as never, staffAuth as never);
    staffAuth.me.mockResolvedValue({ position_code: 'AE' });
    const aeAccess = await (ctrl as unknown as { access: (r: unknown) => Promise<{ money: boolean }> }).access(req());
    expect(aeAccess.money).toBe(false);
    const internalAccess = await (ctrl as unknown as { access: (r: unknown) => Promise<{ money: boolean }> }).access({
      staffAuthVia: 'internal',
    });
    expect(internalAccess.money).toBe(false);
  });

  it('uses strict auth guard at controller level', () => {
    const meta = Reflect.getMetadata('__guards__', P13CatalogLibraryController);
    expect(meta?.map((g: { name: string }) => g.name)).toEqual(
      expect.arrayContaining(['StaffJwtOrInternalKeyStrictGuard', 'P13EnabledGuard']),
    );
  });
});