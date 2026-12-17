import { canViewCatalogLibraryPricing } from './catalog-library-access';
import { stripCatalogLibraryMoney } from './catalog-library-serialize';

describe('catalog-library-access', () => {
  it('allows CEO and SUPER-ADMIN', () => {
    expect(canViewCatalogLibraryPricing('CEO')).toBe(true);
    expect(canViewCatalogLibraryPricing('SUPER-ADMIN')).toBe(true);
  });

  it('denies AE MKL ACM', () => {
    expect(canViewCatalogLibraryPricing('AE')).toBe(false);
    expect(canViewCatalogLibraryPricing('MKL')).toBe(false);
    expect(canViewCatalogLibraryPricing('ACM')).toBe(false);
  });

  it('strips money fields', () => {
    const row = stripCatalogLibraryMoney(
      { code: 'BOT-01-01', default_sell_price: '1', task: 'x' },
      false,
    );
    expect(row.default_sell_price).toBeUndefined();
    expect(row.task).toBe('x');
  });
});