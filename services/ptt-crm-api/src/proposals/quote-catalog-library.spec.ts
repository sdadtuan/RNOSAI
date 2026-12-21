import {
  buildQtLibraryCatalogTree,
  isQtLibraryTaskCode,
  libraryLineSnapshotFromExisting,
  mapQtLibraryCatalogRow,
  presentQtLibraryTask,
  resolveQtLibrarySellPrice,
  stripQtCatalogLibraryPresentation,
} from './quote-catalog-library';

const bot102 = mapQtLibraryCatalogRow({
  code: 'BOT-01-02',
  task: 'Bot task',
  task_description: 'Desc',
  deliverable: null,
  unit: 'times',
  quote_role_id: 'AE',
  role_name: 'Account Executive',
  service_code: 'BOT-01',
  service_name: 'Bot setup',
  group_code: 'BOT',
  group_name: 'Bot / Automation',
  group_sort: 1,
  service_sort: 1,
  item_sort: 2,
  est_hours: '2.5',
  role_applied_hourly: '150000',
  config_management_fee_pct: '0.08',
  config_target_margin_pct: '0.40',
});

const bot101 = {
  ...bot102,
  code: 'BOT-01-01',
  item_sort: 1,
  est_hours: '4.5',
  task: 'Bot primary',
  default_sell_price: '1336500',
};

describe('quote-catalog-library (T438)', () => {
  it('detects library task codes', () => {
    expect(isQtLibraryTaskCode('BOT-01-02')).toBe(true);
    expect(isQtLibraryTaskCode('DV04')).toBe(false);
  });

  it('prices BOT-01-02 sell at 675000', () => {
    expect(Number(resolveQtLibrarySellPrice(bot102).sell_price)).toBe(675_000);
  });

  it('prices BOT-01-01 sell at 1336500', () => {
    const row = mapQtLibraryCatalogRow({ ...bot101 });
    expect(Number(resolveQtLibrarySellPrice(row).sell_price)).toBe(1_336_500);
  });

  it('strips internals for non-CEO presentation but keeps sell price', () => {
    const row = presentQtLibraryTask(bot102, false);
    expect(row.price_vnd).toBe(675_000);
    expect((row as { resolved_pricing?: unknown }).resolved_pricing).toBeUndefined();
    expect((row.drawer as { pricing?: { cost_labor_vnd?: unknown } }).pricing?.cost_labor_vnd ?? null).toBeNull();
    const stripped = stripQtCatalogLibraryPresentation(row as Record<string, unknown>, false);
    expect(stripped.est_hours).toBeUndefined();
    expect(stripped.price_vnd).toBe(675_000);
  });

  it('builds catalog tree with task count', () => {
    const tree = buildQtLibraryCatalogTree([bot101, bot102], true);
    expect(tree.catalog_source).toBe('library');
    expect(tree.task_count).toBe(2);
    expect(tree.groups.length).toBe(1);
    expect(tree.library_services.length).toBe(1);
  });

  it('preserves frozen snapshot sell on re-open', () => {
    const frozen = libraryLineSnapshotFromExisting({
      source: 'library',
      rate: { suggested_vnd: 999_000 },
      price_snapshot_json: { sell_price: '888000', labor_cost: '100' },
    });
    expect(frozen?.sellUnit).toBe(888_000);
  });
});