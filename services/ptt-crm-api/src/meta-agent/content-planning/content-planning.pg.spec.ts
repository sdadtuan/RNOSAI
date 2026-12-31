/**
 * Content planning on a throwaway Postgres. Skipped unless PTT_META_CONTENT_E2_TEST_DATABASE_URL is set.
 * Two service instances, two pools, same tenant and client: concurrent proposals must leave one set of slots.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { AppConfigService } from '../../config/app-config.service';
import { MetaPrincipalService } from '../meta-principal.service';
import { CLIENT_A1, TENANT_A, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { ContentPlanningService } from './content-planning.service';

const DB_URL = (process.env.PTT_META_CONTENT_E2_TEST_DATABASE_URL ?? '').trim();
const describeDb = DB_URL ? describe : describe.skip;
const FLAG = 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED';
async function withTenant(pool: Pool, tenant: string, sql: string, values: unknown[] = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
    const result = await client.query(sql, values);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const PROPOSAL = {
  client_id: CLIENT_A1,
  date_from: '2027-03-01',
  date_to: '2027-03-14',
  timezone: 'Asia/Ho_Chi_Minh',
  channels: ['facebook_page'],
  posts_per_week: { facebook_page: 3 },
  post_times: ['09:00'],
  weekdays: [1, 2, 3, 4, 5],
};

function safeUrl(url: string): string {
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, '');
  if (!name.includes('test')) throw new Error('database name must contain test');
  if (parsed.port === '5432' || parsed.port === '5433' || !parsed.port) throw new Error('refusing ports 5432/5433');
  return url;
}

describeDb('content planning concurrent propose', () => {
  let admin: Pool;
  const saved = process.env[FLAG];

  beforeAll(async () => {
    admin = new Pool({ connectionString: safeUrl(DB_URL) });
    const up = readFileSync(resolve(__dirname, '../../../../../docs/specs/2026-12-22-meta-agent-content-e2-planning.sql'), 'utf8');
    await admin.query(up);
    await admin.query('INSERT INTO tenants (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [TENANT_A, 'FAKE tenant E2 nest']);
    await admin.query(
      'INSERT INTO clients (id, code, name, tenant_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
      [CLIENT_A1, 'E2-NEST', 'FAKE client E2 nest', TENANT_A],
    );
  });

  afterAll(async () => {
    await withTenant(admin, TENANT_A, 'DELETE FROM content_calendar WHERE tenant_id = $1', [TENANT_A]);
    await withTenant(admin, TENANT_A, 'DELETE FROM content_pillars WHERE tenant_id = $1', [TENANT_A]);
    await admin.query('DELETE FROM clients WHERE id = $1', [CLIENT_A1]);
    await admin.query('DELETE FROM tenants WHERE id = $1', [TENANT_A]);
    await admin.end();
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  beforeEach(async () => {
    process.env[FLAG] = '1';
    await withTenant(admin, TENANT_A, 'DELETE FROM content_calendar WHERE tenant_id = $1', [TENANT_A]);
    await withTenant(admin, TENANT_A, 'DELETE FROM content_pillars WHERE tenant_id = $1', [TENANT_A]);
    await withTenant(
      admin,
      TENANT_A,
      `INSERT INTO content_pillars (tenant_id, client_id, name, objective, target_share)
       VALUES ($1, $2, 'FAKE A', 'awareness', 1)`,
      [TENANT_A, CLIENT_A1],
    );
  });

  function service(): ContentPlanningService {
    const config = { databaseUrl: DB_URL } as AppConfigService;
    const principals = {
      resolve: async () => principal({ caps: new Set(['content_calendar:manage']), tenantWide: true, clientIds: [CLIENT_A1] }),
    } as unknown as MetaPrincipalService;
    return new ContentPlanningService(config, principals);
  }

  it.each([false, true])('two proposals at once leave one set of slots (replace_proposed=%s)', async (replace) => {
    const left = service();
    const right = service();
    const staff = staffJwt(USER_A);
    const results = await Promise.allSettled([
      left.proposeCalendar(staff, { ...PROPOSAL, replace_proposed: replace }),
      right.proposeCalendar(staff, { ...PROPOSAL, replace_proposed: replace }),
    ]);
    await left.onModuleDestroy();
    await right.onModuleDestroy();
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    for (const item of rejected) {
      const code = item.reason?.code ?? item.reason?.response?.error ?? String(item.reason);
      expect(code).toBe('calendar_range_not_empty');
    }
    const rows = await withTenant(
      admin,
      TENANT_A,
      'SELECT channel, planned_at FROM content_calendar WHERE tenant_id = $1 AND client_id = $2',
      [TENANT_A, CLIENT_A1],
    );
    const keys = rows.rows.map((r) => `${r.channel}|${new Date(r.planned_at).toISOString()}`);
    expect(rows.rowCount).toBe(6);
    expect(new Set(keys).size).toBe(6);
  });
});
