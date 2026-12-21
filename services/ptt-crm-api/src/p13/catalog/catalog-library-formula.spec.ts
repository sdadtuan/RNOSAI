import { computeLibraryPricing, resolveTaskPricing } from './catalog-library-formula';

describe('catalog-library-formula', () => {
  it('matches Excel BOT-01-02', () => {
    const out = computeLibraryPricing(2.5, 150000, { management_fee_pct: '0.08', target_margin_pct: '0.40' });
    expect(out.labor_cost).toBe('375000');
    expect(out.management_fee).toBe('30000');
    expect(out.sell_price).toBe('675000');
  });

  it('uses default_sell_price before recomputing', () => {
    const out = resolveTaskPricing(
      '4.5',
      '150000',
      { sell_price: '1336500' },
      {},
      { management_fee_pct: '0.08', target_margin_pct: '0.40' },
    );
    expect(out.sell_price).toBe('1336500');
  });
});