import { ForbiddenException } from '@nestjs/common';
import { canViewCatalogLibraryPricing } from './catalog-library-access';
import { stripCatalogLibraryMoney } from './catalog-library-serialize';
import { stripQuoteSheetRow, stripP13PriceSnapshot } from './catalog-library-quote';
import { P13CatalogLibraryService } from './catalog-library.service';

const sampleItem = {
  code: 'BOT-01-02',
  task: 'Sample',
  default_sell_price: '675000',
  default_hourly_rate: '150000',
  labor_cost: '375000',
  resolved_pricing: { sell_price: '675000', labor_cost: '375000' },
};

describe('catalog-library API visibility (T436)', () => {
  it.each(['AE', 'ACM', 'MKL', 'GDKD'])('strips internal money for %s', (position) => {
    expect(canViewCatalogLibraryPricing(position)).toBe(false);
    const row = stripCatalogLibraryMoney(sampleItem, false);
    expect(row.default_sell_price).toBeUndefined();
    expect(row.default_hourly_rate).toBeUndefined();
    expect((row as { resolved_pricing?: unknown }).resolved_pricing).toBeUndefined();
    const sheetRow = stripQuoteSheetRow(
      { item_code: 'BOT-01-02', amount_vnd: 675000, hourly_vnd: 150000, monthly_salary_vnd: 1 },
      false,
    );
    expect(sheetRow.hourly_vnd).toBeUndefined();
    expect(sheetRow.amount_vnd).toBe(675000);
  });

  it.each(['CEO', 'SUPER-ADMIN'])('keeps internal money for %s', (position) => {
    expect(canViewCatalogLibraryPricing(position)).toBe(true);
    const row = stripCatalogLibraryMoney(sampleItem, true);
    expect(row.default_sell_price).toBe('675000');
  });

  it('strips P13 price snapshot internals', () => {
    const stripped = stripP13PriceSnapshot(
      {
        hourly_rate: '150000',
        labor_cost: '375000',
        sell_price: '675000',
        catalog_snapshot_json: { code: 'BOT-01-02', default_sell_price: '1' },
      },
      false,
    ) as Record<string, unknown>;
    expect(stripped.hourly_rate).toBeUndefined();
    expect(stripped.labor_cost).toBeUndefined();
    expect((stripped.catalog_snapshot_json as Record<string, unknown>).default_sell_price).toBeUndefined();
  });

  it('PATCH pricing as AE → 403', async () => {
    const svc = new P13CatalogLibraryService({ databaseUrl: 'postgresql://x' } as never);
    await expect(svc.patchConfig({ management_fee_pct: 0.1 }, 'ae@local', false)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});