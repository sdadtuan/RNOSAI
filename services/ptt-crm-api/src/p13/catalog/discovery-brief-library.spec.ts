import { Pool } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { attachServiceItemChildren } from '../../intake/sales-discovery.util';
import {
  EXPAND_BRIEF_CODES_TO_ITEM_CODES_SQL,
  EXPAND_BRIEF_CODES_TO_SERVICES_SQL,
  LIBRARY_BRIEF_ITEMS_SQL,
} from './library-brief-options';

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    for (const line of readFileSync(join(__dirname, '..', '..', '..', '.env'), 'utf8').split(/\r?\n/)) {
      const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
      if (m) return m[1].trim();
    }
  } catch {
    /* no local .env */
  }
  return '';
}

const dbUrl = loadDatabaseUrl();
const dbDescribe = dbUrl ? describe : describe.skip;

dbDescribe('discovery brief library (db)', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: dbUrl, max: 1 });
  });

  afterAll(async () => {
    await pool.end().catch(() => undefined);
  });

  it('brief picker children are item slugs only', async () => {
    const itemRows = await pool.query(LIBRARY_BRIEF_ITEMS_SQL);
    const groups = await pool.query(`SELECT code, name FROM crm_service_groups WHERE is_active ORDER BY sort_order`);
    const services = groups.rows.map((row: { code: string; name: string }) => ({
      slug: String(row.code).trim().toUpperCase(),
      name: String(row.name ?? row.code),
    }));
    const scoped = attachServiceItemChildren(services, itemRows.rows);
    for (const svc of scoped) {
      for (const child of svc.children ?? []) {
        expect(child.slug).toMatch(/^item:\d+$/);
        expect(child.slug).not.toMatch(/^phase:/i);
        expect(child.slug).not.toMatch(/^scope:/i);
        expect(String(child.code ?? '').length).toBeGreaterThan(0);
      }
    }
  });

  it('SEO task list includes SEO-02-02 by item slug', async () => {
    const itemRow = await pool.query(
      `SELECT i.id, i.code, i.task
         FROM crm_service_groups g
         JOIN crm_services s ON s.group_id = g.id AND s.is_active
         JOIN crm_service_items i ON i.service_id = s.id AND i.is_active
        WHERE upper(trim(g.code)) = 'SEO' AND i.code = 'SEO-02-02'
        LIMIT 1`,
    );
    const itemId = Number(itemRow.rows[0]?.id);
    expect(itemId).toBeGreaterThan(0);
    const itemRows = await pool.query(LIBRARY_BRIEF_ITEMS_SQL);
    const seoItems = itemRows.rows.filter(
      (row: { service_code: string }) => String(row.service_code ?? '').trim().toUpperCase() === 'SEO',
    );
    const slugs = new Set(
      attachServiceItemChildren([{ slug: 'SEO', name: 'SEO' }], seoItems)[0]?.children?.map((c) => c.slug),
    );
    expect(slugs.has(`item:${itemId}`)).toBe(true);
  });

  it('expands legacy phase brief codes to parent group and item rows', async () => {
    const expanded = await pool.query<{ service_code: string }>(EXPAND_BRIEF_CODES_TO_SERVICES_SQL, [
      ['phase:EM:K', 'scope:161'],
    ]);
    const codes = expanded.rows.map((row) => row.service_code);
    expect(codes).toContain('EM');
    expect(codes).not.toContain('SCOPE:161');

    const items = await pool.query<{ item_code: string }>(EXPAND_BRIEF_CODES_TO_ITEM_CODES_SQL, [['phase:EM:K']]);
    expect(items.rows.length).toBeGreaterThan(0);
  });
});