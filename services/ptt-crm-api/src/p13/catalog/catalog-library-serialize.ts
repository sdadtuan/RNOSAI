const MONEY_KEYS = [
  'default_hourly_rate',
  'default_labor_cost',
  'default_management_fee',
  'default_sell_price',
  'override_hourly_rate',
  'override_labor_cost',
  'override_management_fee',
  'override_sell_price',
  'override_margin_pct',
  'override_management_fee_pct',
  'reference_hourly',
  'applied_hourly',
  'reference_rate',
  'applied_rate',
  'labor_cost',
  'management_fee',
  'sell_price',
  'hourly_rate',
  'management_fee_pct',
  'target_margin_pct',
  'pricing',
  'resolved_pricing',
] as const;

export function stripCatalogLibraryMoney<T extends Record<string, unknown>>(row: T, canView: boolean): T {
  if (canView) return row;
  const next = { ...row };
  for (const key of MONEY_KEYS) delete next[key];
  return next;
}

export function stripCatalogLibraryList<T extends Record<string, unknown>>(rows: T[], canView: boolean): T[] {
  return rows.map((row) => stripCatalogLibraryMoney(row, canView));
}