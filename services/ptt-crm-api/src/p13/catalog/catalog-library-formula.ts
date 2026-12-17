import Decimal from 'decimal.js';

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export type LibraryPricingConfig = {
  management_fee_pct: string;
  target_margin_pct: string;
};

export type TaskPricingDefaults = {
  hours: string;
  hourly_rate: string;
  labor_cost: string;
  management_fee: string;
  sell_price: string;
};

export type TaskPricingOverrides = {
  override_hourly_rate?: string | null;
  override_labor_cost?: string | null;
  override_management_fee?: string | null;
  override_sell_price?: string | null;
  override_margin_pct?: string | null;
  override_management_fee_pct?: string | null;
};

export type ResolvedTaskPricing = TaskPricingDefaults & {
  margin_pct: string;
  management_fee_pct: string;
  pricing_mode: 'auto' | 'override';
};

function dec(value: Decimal.Value): Decimal {
  return new Decimal(value);
}

function money(value: Decimal): string {
  return value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
}

export function computeLibraryPricing(
  hours: number | string,
  hourlyRate: number | string,
  config: LibraryPricingConfig,
): TaskPricingDefaults {
  const h = dec(hours);
  const rate = dec(hourlyRate);
  const feePct = dec(config.management_fee_pct);
  const marginPct = dec(config.target_margin_pct);
  const labor = h.mul(rate);
  const fee = labor.mul(feePct);
  const sell = labor.plus(fee).div(dec(1).minus(marginPct));
  return {
    hours: h.toFixed(2),
    hourly_rate: money(rate),
    labor_cost: money(labor),
    management_fee: money(fee),
    sell_price: money(sell),
  };
}

export function resolveTaskPricing(
  hours: string,
  roleHourly: string,
  defaults: Partial<TaskPricingDefaults>,
  overrides: TaskPricingOverrides,
  config: LibraryPricingConfig,
): ResolvedTaskPricing {
  const feePct = overrides.override_management_fee_pct ?? config.management_fee_pct;
  const marginPct = overrides.override_margin_pct ?? config.target_margin_pct;

  const hasOverride =
    present(overrides.override_hourly_rate) ||
    present(overrides.override_labor_cost) ||
    present(overrides.override_management_fee) ||
    present(overrides.override_sell_price) ||
    present(overrides.override_margin_pct) ||
    present(overrides.override_management_fee_pct);

  const hourly = present(overrides.override_hourly_rate)
    ? String(overrides.override_hourly_rate)
    : present(defaults.hourly_rate)
      ? String(defaults.hourly_rate)
      : roleHourly;

  let labor = present(overrides.override_labor_cost)
    ? String(overrides.override_labor_cost)
    : present(defaults.labor_cost)
      ? String(defaults.labor_cost)
      : '';
  let fee = present(overrides.override_management_fee)
    ? String(overrides.override_management_fee)
    : present(defaults.management_fee)
      ? String(defaults.management_fee)
      : '';
  let sell = present(overrides.override_sell_price)
    ? String(overrides.override_sell_price)
    : present(defaults.sell_price)
      ? String(defaults.sell_price)
      : '';

  if (!labor || !fee || !sell) {
    const base = computeLibraryPricing(hours, hourly, {
      management_fee_pct: feePct,
      target_margin_pct: marginPct,
    });
    if (!labor) labor = base.labor_cost;
    if (!fee) fee = base.management_fee;
    if (!sell) sell = base.sell_price;
  }

  return {
    hours,
    hourly_rate: hourly,
    labor_cost: labor,
    management_fee: fee,
    sell_price: sell,
    margin_pct: marginPct,
    management_fee_pct: feePct,
    pricing_mode: hasOverride ? 'override' : 'auto',
  };
}

function present(value: string | null | undefined): value is string {
  return value != null && String(value).trim() !== '';
}