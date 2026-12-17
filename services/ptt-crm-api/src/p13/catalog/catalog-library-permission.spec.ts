import { ForbiddenException } from '@nestjs/common';
import { P13CatalogLibraryService } from './catalog-library.service';

describe('catalog-library permission write', () => {
  const svc = new P13CatalogLibraryService({ databaseUrl: 'postgresql://x' } as never);

  it('403 when AE patches money override', async () => {
    await expect(
      svc.patchItem('BOT-01-01', { override_sell_price: 1000 }, 'ae@local', false),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

});