import {
  buildLibraryQuoteContext,
  priceLibraryTaskLine,
  type LibraryQuoteLineSnapshot,
  type LibraryQuoteTaskRow,
} from '../p13/catalog/catalog-library-quote';
import type { LibraryPricingConfig } from '../p13/catalog/catalog-library-formula';
import { resolveTaskPricing } from '../p13/catalog/catalog-library-formula';

export const QT_LIBRARY_TASK_CODE = /^[A-Z]{2,6}-\d{2}-\d{2}$/;

export type QtLibraryCatalogGroup = {
  key: string;
  code: string;
  title: string;
  description: string;
  icon: string;
  sort_order: number;
  system: boolean;
  service_count: number;
};

export type QtLibraryCatalogService = {
  code: string;
  name: string;
  group_code: string;
  sort_order: number;
  task_count: number;
};

export type QtLibraryCatalogRow = {
  code: string;
  task: string;
  task_description: string | null;
  deliverable: string | null;
  unit: string | null;
  quote_role_id: string;
  role_name: string | null;
  service_code: string;
  service_name: string;
  group_code: string;
  group_name: string;
  group_sort: number;
  service_sort: number;
  item_sort: number;
  est_hours: string;
  default_hourly_rate: string | null;
  default_labor_cost: string | null;
  default_management_fee: string | null;
  default_sell_price: string | null;
  override_hourly_rate: string | null;
  override_labor_cost: string | null;
  override_management_fee: string | null;
  override_sell_price: string | null;
  override_margin_pct: string | null;
  override_management_fee_pct: string | null;
  role_applied_hourly: string | null;
  config_management_fee_pct: string;
  config_target_margin_pct: string;
};

const QT_CATALOG_INTERNAL_KEYS = [
  'default_hourly_rate',
  'default_labor_cost',
  'default_management_fee',
  'override_hourly_rate',
  'override_labor_cost',
  'override_management_fee',
  'override_margin_pct',
  'override_management_fee_pct',
  'role_applied_hourly',
  'resolved_pricing',
  'est_hours',
  'quote_role_id',
  'role_name',
  'pricing_mode',
  'config_management_fee_pct',
  'config_target_margin_pct',
] as const;

export function isQtLibraryTaskCode(value: string | null | undefined): boolean {
  return QT_LIBRARY_TASK_CODE.test(String(value ?? '').trim().toUpperCase());
}

export function isQtLibraryCatalogSnapshot(snap: Record<string, unknown> | null | undefined): boolean {
  if (!snap || typeof snap !== 'object') return false;
  if (String(snap.source ?? '').trim() === 'library') return true;
  if (String(snap.pricing_source ?? '').trim() === 'library') return true;
  const code = String(snap.code ?? snap.item_code ?? snap.dv_code ?? '').trim();
  return isQtLibraryTaskCode(code);
}

export function stripQtCatalogLibraryPresentation<T extends Record<string, unknown>>(
  row: T,
  canViewInternals: boolean,
): T {
  if (canViewInternals) return row;
  const next: Record<string, unknown> = { ...row };
  for (const key of QT_CATALOG_INTERNAL_KEYS) delete next[key];
  const drawer = next.drawer;
  if (drawer && typeof drawer === 'object') {
    const d = { ...(drawer as Record<string, unknown>) };
    const pricing = d.pricing;
    if (pricing && typeof pricing === 'object') {
      const p = { ...(pricing as Record<string, unknown>) };
      delete p.cost_labor_vnd;
      delete p.hourly_rate;
      delete p.labor_cost;
      delete p.management_fee;
      delete p.management_fee_pct;
      delete p.margin_pct;
      p.restricted = true;
      d.pricing = p;
    }
    next.drawer = d;
  }
  return next as T;
}

function pricingConfigFromRow(row: QtLibraryCatalogRow): LibraryPricingConfig {
  return {
    management_fee_pct: String(row.config_management_fee_pct ?? '0.08'),
    target_margin_pct: String(row.config_target_margin_pct ?? '0.40'),
  };
}

function taskRowFromCatalog(row: QtLibraryCatalogRow): LibraryQuoteTaskRow {
  return {
    code: row.code,
    task: row.task,
    quote_role_id: row.quote_role_id,
    role_name: row.role_name ?? undefined,
    est_hours: row.est_hours,
    default_hourly_rate: row.default_hourly_rate,
    default_labor_cost: row.default_labor_cost,
    default_management_fee: row.default_management_fee,
    default_sell_price: row.default_sell_price,
    override_hourly_rate: row.override_hourly_rate,
    override_labor_cost: row.override_labor_cost,
    override_management_fee: row.override_management_fee,
    override_sell_price: row.override_sell_price,
    override_margin_pct: row.override_margin_pct,
    override_management_fee_pct: row.override_management_fee_pct,
  };
}

export function resolveQtLibrarySellPrice(row: QtLibraryCatalogRow): {
  sell_price: string;
  resolved: ReturnType<typeof resolveTaskPricing>;
} {
  const config = pricingConfigFromRow(row);
  const task = taskRowFromCatalog(row);
  const roleHourly = String(row.role_applied_hourly ?? '0');
  const resolved = resolveTaskPricing(
    task.est_hours,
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
    config,
  );
  return { sell_price: resolved.sell_price, resolved };
}

export function presentQtLibraryTask(
  row: QtLibraryCatalogRow,
  canViewInternals: boolean,
): Record<string, unknown> {
  const { sell_price, resolved } = resolveQtLibrarySellPrice(row);
  const sellVnd = Number(sell_price);
  const groupKey = String(row.group_code ?? '').trim().toLowerCase();
  const item: Record<string, unknown> = {
    catalog_source: 'library',
    item_code: row.code,
    dv_code: row.code,
    name_vi: row.task,
    name: row.task,
    task_description: row.task_description,
    deliverable: row.deliverable,
    unit: row.unit,
    service_code: row.service_code,
    service_name: row.service_name,
    library_group_code: row.group_code,
    group: groupKey,
    status: 'active',
    can_add_to_client_quote: true,
    rate_missing: false,
    recommended: false,
    client_visible: true,
    service_slug: String(row.service_code ?? '').toLowerCase(),
    price_vnd: sellVnd,
    price_unit: row.unit ? `/${row.unit}` : '/ task',
    package_tiers: [
      {
        tier: 'standard',
        min_vnd: sellVnd,
        max_vnd: sellVnd,
        suggested_vnd: sellVnd,
        rate_missing: false,
      },
    ],
    sku_codes: [`${row.code}-TC`],
    summary_vi: row.task_description || row.deliverable || row.task,
    est_hours: row.est_hours,
    quote_role_id: row.quote_role_id,
    role_name: row.role_name,
    resolved_pricing: resolved,
    drawer: {
      overview: {
        included: row.deliverable ? [String(row.deliverable)] : [row.task],
        effort: row.est_hours ? `${row.est_hours}h` : null,
      },
      deliverable: { items: row.deliverable ? [String(row.deliverable)] : null },
      pricing: {
        restricted: !canViewInternals,
        package_tiers: [{ tier: 'standard', suggested_vnd: sellVnd, rate_missing: false }],
        cost_labor_vnd: canViewInternals ? Number(resolved.labor_cost) : null,
        hourly_rate: canViewInternals ? resolved.hourly_rate : undefined,
        labor_cost: canViewInternals ? resolved.labor_cost : undefined,
        management_fee: canViewInternals ? resolved.management_fee : undefined,
        management_fee_pct: canViewInternals ? resolved.management_fee_pct : undefined,
        margin_pct: canViewInternals ? resolved.margin_pct : undefined,
      },
      policy: { client_visible: true, studio_sections: ['04', '07'], assumptions_required: false },
    },
  };
  return stripQtCatalogLibraryPresentation(item, canViewInternals);
}

export function buildQtLibraryCatalogTree(rows: QtLibraryCatalogRow[], canViewInternals: boolean) {
  const groupMap = new Map<string, QtLibraryCatalogGroup>();
  const serviceMap = new Map<string, QtLibraryCatalogService>();
  const tasks: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    const gCode = String(row.group_code ?? '').trim();
    const gKey = gCode.toLowerCase();
    if (!groupMap.has(gCode)) {
      groupMap.set(gCode, {
        key: gKey,
        code: gCode,
        title: String(row.group_name ?? gCode),
        description: '',
        icon: '▣',
        sort_order: Number(row.group_sort ?? 0),
        system: true,
        service_count: 0,
      });
    }
    const svcKey = `${gCode}::${row.service_code}`;
    if (!serviceMap.has(svcKey)) {
      serviceMap.set(svcKey, {
        code: String(row.service_code),
        name: String(row.service_name ?? row.service_code),
        group_code: gCode,
        sort_order: Number(row.service_sort ?? 0),
        task_count: 0,
      });
    }
    const svc = serviceMap.get(svcKey)!;
    svc.task_count += 1;
    const grp = groupMap.get(gCode)!;
    grp.service_count = [...serviceMap.values()].filter((s) => s.group_code === gCode).length;
    tasks.push(presentQtLibraryTask(row, canViewInternals));
  }

  const groups = [...groupMap.values()].sort((a, b) => a.sort_order - b.sort_order || a.code.localeCompare(b.code));
  const library_services = [...serviceMap.values()].sort(
    (a, b) => a.group_code.localeCompare(b.group_code) || a.sort_order - b.sort_order || a.code.localeCompare(b.code),
  );
  tasks.sort((a, b) => String(a.dv_code).localeCompare(String(b.dv_code)));

  return {
    catalog_source: 'library' as const,
    schema_version: '2.0.0-library',
    task_count: tasks.length,
    groups,
    library_services,
    group_keys: groups.map((g) => g.key),
    services: tasks,
    families: tasks,
    tasks,
    packages: [] as unknown[],
    drawer_tabs: [
      { id: 'overview', label: 'Tổng quan' },
      { id: 'deliverable', label: 'Deliverable' },
      { id: 'pricing', label: 'Pricing' },
    ],
  };
}

export function libraryLineSnapshotFromExisting(
  snap: Record<string, unknown>,
): { sellUnit: number; costLabor: number | null } | null {
  const priceSnap = snap.price_snapshot_json;
  if (priceSnap && typeof priceSnap === 'object') {
    const sell = Number((priceSnap as Record<string, unknown>).sell_price ?? 0);
    const labor = (priceSnap as Record<string, unknown>).labor_cost;
    if (sell > 0) {
      return {
        sellUnit: sell,
        costLabor: labor == null || labor === '' ? null : Number(labor),
      };
    }
  }
  const rate = snap.rate as Record<string, unknown> | undefined;
  if (rate?.suggested_vnd != null) {
    const sell = Number(rate.suggested_vnd);
    if (sell > 0) {
      const cost = snap.cost as Record<string, unknown> | undefined;
      const labor = cost?.labor_vnd ?? snap.cost_labor_vnd;
      return { sellUnit: sell, costLabor: labor == null ? null : Number(labor) };
    }
  }
  return null;
}

export function mapQtLibraryCatalogRow(row: Record<string, unknown>): QtLibraryCatalogRow {
  return {
    code: String(row.code ?? ''),
    task: String(row.task ?? ''),
    task_description: row.task_description == null ? null : String(row.task_description),
    deliverable: row.deliverable == null ? null : String(row.deliverable),
    unit: row.unit == null ? null : String(row.unit),
    quote_role_id: String(row.quote_role_id ?? ''),
    role_name: row.role_name == null ? null : String(row.role_name),
    service_code: String(row.service_code ?? ''),
    service_name: String(row.service_name ?? ''),
    group_code: String(row.group_code ?? ''),
    group_name: String(row.group_name ?? ''),
    group_sort: Number(row.group_sort ?? 0),
    service_sort: Number(row.service_sort ?? 0),
    item_sort: Number(row.item_sort ?? 0),
    est_hours: String(row.est_hours ?? '0'),
    default_hourly_rate: row.default_hourly_rate == null ? null : String(row.default_hourly_rate),
    default_labor_cost: row.default_labor_cost == null ? null : String(row.default_labor_cost),
    default_management_fee: row.default_management_fee == null ? null : String(row.default_management_fee),
    default_sell_price: row.default_sell_price == null ? null : String(row.default_sell_price),
    override_hourly_rate: row.override_hourly_rate == null ? null : String(row.override_hourly_rate),
    override_labor_cost: row.override_labor_cost == null ? null : String(row.override_labor_cost),
    override_management_fee: row.override_management_fee == null ? null : String(row.override_management_fee),
    override_sell_price: row.override_sell_price == null ? null : String(row.override_sell_price),
    override_margin_pct: row.override_margin_pct == null ? null : String(row.override_margin_pct),
    override_management_fee_pct:
      row.override_management_fee_pct == null ? null : String(row.override_management_fee_pct),
    role_applied_hourly: row.role_applied_hourly == null ? null : String(row.role_applied_hourly),
    config_management_fee_pct: String(row.config_management_fee_pct ?? '0.08'),
    config_target_margin_pct: String(row.config_target_margin_pct ?? '0.40'),
  };
}

export const QT_LIBRARY_CATALOG_SQL = `SELECT i.code, i.task, i.task_description, i.deliverable, i.unit,
              i.quote_role_id, r.name AS role_name, s.code AS service_code, s.name AS service_name,
              g.code AS group_code, g.name AS group_name, g.sort_order AS group_sort,
              s.sort_order AS service_sort, i.sort_order AS item_sort,
              i.est_hours::text AS est_hours,
              i.default_hourly_rate::text, i.default_labor_cost::text, i.default_management_fee::text, i.default_sell_price::text,
              i.override_hourly_rate::text, i.override_labor_cost::text, i.override_management_fee::text, i.override_sell_price::text,
              i.override_margin_pct::text, i.override_management_fee_pct::text,
              c.management_fee_pct::text AS config_management_fee_pct,
              c.target_margin_pct::text AS config_target_margin_pct,
              COALESCE(r.applied_hourly, 0)::text AS role_applied_hourly
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id
         JOIN crm_service_groups g ON g.id = s.group_id
         LEFT JOIN crm_quote_roles r ON r.role_id = i.quote_role_id
         CROSS JOIN crm_quote_pricing_config c
        WHERE i.is_active AND s.is_active AND g.is_active`;

export function qtLibraryLineSnapshot(
  row: QtLibraryCatalogRow,
  qty: number,
): LibraryQuoteLineSnapshot {
  const config = pricingConfigFromRow(row);
  const ctx = buildLibraryQuoteContext(
    config,
    [taskRowFromCatalog(row)],
    [{ role_id: row.quote_role_id, applied_hourly: String(row.role_applied_hourly ?? '0') }],
  );
  const task = taskRowFromCatalog(row);
  const snap = priceLibraryTaskLine(task, row.est_hours, qty, ctx);
  if (!snap) throw new Error('library_price_failed');
  return snap;
}