import { resolveTaskPricing, type LibraryPricingConfig, type ResolvedTaskPricing } from './catalog-library-formula';
import { stripCatalogLibraryMoney } from './catalog-library-serialize';

export type LibraryQuoteTaskRow = {
  code: string;
  task: string;
  quote_role_id: string;
  role_name?: string;
  est_hours: string;
  default_hourly_rate?: string | null;
  default_labor_cost?: string | null;
  default_management_fee?: string | null;
  default_sell_price?: string | null;
  override_hourly_rate?: string | null;
  override_labor_cost?: string | null;
  override_management_fee?: string | null;
  override_sell_price?: string | null;
  override_margin_pct?: string | null;
  override_management_fee_pct?: string | null;
};

export type LibraryQuoteRoleRow = {
  role_id: string;
  applied_hourly: string;
};

export type LibraryQuoteLineSnapshot = {
  hours_snapshot: string;
  cost_snapshot: string;
  sell_unit_vnd: string;
  amount_vnd: number;
  price_snapshot_json: {
    source: 'library';
    hourly_rate: string;
    labor_cost: string;
    management_fee: string;
    sell_price: string;
    management_fee_pct: string;
    margin_pct: string;
    pricing_mode: 'auto' | 'override';
  };
  catalog_snapshot_json: {
    code: string;
    task: string;
    quote_role_id: string;
    role_name?: string;
  };
};

export type LibraryQuoteContext = {
  config: LibraryPricingConfig;
  roles: Map<string, string>;
  tasks: Map<string, LibraryQuoteTaskRow>;
};

export function buildLibraryQuoteContext(
  config: LibraryPricingConfig,
  tasks: LibraryQuoteTaskRow[],
  roles: LibraryQuoteRoleRow[],
): LibraryQuoteContext {
  return {
    config,
    roles: new Map(roles.map((row) => [String(row.role_id), String(row.applied_hourly ?? '0')])),
    tasks: new Map(tasks.map((row) => [String(row.code), row])),
  };
}

export function priceLibraryTaskLine(
  task: LibraryQuoteTaskRow,
  hours: number | string,
  qty: number | string,
  ctx: LibraryQuoteContext,
): LibraryQuoteLineSnapshot | null {
  const roleHourly = ctx.roles.get(String(task.quote_role_id)) ?? '0';
  const resolved = resolveTaskPricing(
    String(hours),
    roleHourly,
    {
      hourly_rate: task.default_hourly_rate ?? undefined,
      labor_cost: task.default_labor_cost ?? undefined,
      management_fee: task.default_management_fee ?? undefined,
      sell_price: task.default_sell_price ?? undefined,
    },
    {
      override_hourly_rate: task.override_hourly_rate,
      override_labor_cost: task.override_labor_cost,
      override_management_fee: task.override_management_fee,
      override_sell_price: task.override_sell_price,
      override_margin_pct: task.override_margin_pct,
      override_management_fee_pct: task.override_management_fee_pct,
    },
    ctx.config,
  );
  const q = Number(qty);
  const amount = Math.round(Number(resolved.sell_price) * (Number.isFinite(q) && q > 0 ? q : 1));
  return snapshotFromResolved(task, resolved, amount);
}

export function snapshotFromResolved(
  task: Pick<LibraryQuoteTaskRow, 'code' | 'task' | 'quote_role_id' | 'role_name'>,
  resolved: ResolvedTaskPricing,
  amountVnd: number,
): LibraryQuoteLineSnapshot {
  return {
    hours_snapshot: resolved.hours,
    cost_snapshot: resolved.labor_cost,
    sell_unit_vnd: resolved.sell_price,
    amount_vnd: amountVnd,
    price_snapshot_json: {
      source: 'library',
      hourly_rate: resolved.hourly_rate,
      labor_cost: resolved.labor_cost,
      management_fee: resolved.management_fee,
      sell_price: resolved.sell_price,
      management_fee_pct: resolved.management_fee_pct,
      margin_pct: resolved.margin_pct,
      pricing_mode: resolved.pricing_mode,
    },
    catalog_snapshot_json: {
      code: task.code,
      task: task.task,
      quote_role_id: task.quote_role_id,
      role_name: task.role_name,
    },
  };
}

const QUOTE_SHEET_INTERNAL_ROW_KEYS = [
  'monthly_salary_vnd',
  'hours_per_month',
  'hourly_vnd',
  'price_snapshot_json',
  'cost_snapshot',
  'hours_snapshot',
  'sell_unit_vnd',
] as const;

export function stripQuoteSheetRow<T extends Record<string, unknown>>(row: T, canView: boolean): T {
  if (canView) return row;
  const next = { ...row };
  for (const key of QUOTE_SHEET_INTERNAL_ROW_KEYS) delete next[key];
  return next;
}

export function stripQuoteSheetStaff<T extends Record<string, unknown>>(row: T, canView: boolean): T {
  if (canView) return row;
  const next = { ...row };
  delete next.monthly_salary_vnd;
  delete next.hours_per_month;
  delete next.hourly_vnd;
  return next;
}

export function stripP13PriceSnapshot(value: unknown, canView: boolean): unknown {
  if (canView || value == null || typeof value !== 'object') return value;
  const snap = { ...(value as Record<string, unknown>) };
  const internal = [
    'hourly_rate',
    'labor_cost',
    'management_fee',
    'management_fee_pct',
    'margin_pct',
    'rate',
    'cost',
    'fee',
    'margin',
    'cost_total',
    'cost_snapshot',
  ];
  for (const key of internal) delete snap[key];
  if (snap.catalog && typeof snap.catalog === 'object') {
    snap.catalog = stripCatalogLibraryMoney(snap.catalog as Record<string, unknown>, false);
  }
  if (snap.catalog_snapshot_json && typeof snap.catalog_snapshot_json === 'object') {
    snap.catalog_snapshot_json = stripCatalogLibraryMoney(snap.catalog_snapshot_json as Record<string, unknown>, false);
  }
  const input = snap.input;
  if (input && typeof input === 'object') {
    const nextInput = { ...(input as Record<string, unknown>) };
    delete nextInput.unit_price;
    delete nextInput.third_party_cost;
    snap.input = nextInput;
  }
  return snap;
}