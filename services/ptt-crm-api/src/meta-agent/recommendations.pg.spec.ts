import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { MetaPrincipalService } from './meta-principal.service';
import { RecommendationsService } from './recommendations.service';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, TENANT_B, staffJwt } from './meta-agent-testkit-spec';

/**
 * Runs the REAL SQL of the recommendation API on a local Postgres test database, with the real DDL files
 * of C1, C4 and staff_user_clients. Skipped unless PTT_META_TENANT_TEST_DATABASE_URL is set.
 * The database name must contain "test". NEVER point this at production.
 */
const DB_URL = (process.env.PTT_META_TENANT_TEST_DATABASE_URL ?? '').trim();
function dbNameLooksSafe(value: string): boolean {
  try {
    return /test/i.test(new URL(value).pathname);
  } catch {
    return false;
  }
}
const SAFE = DB_URL !== '' && dbNameLooksSafe(DB_URL);
const describeDb = SAFE ? describe : describe.skip;

const SPECS = path.resolve(__dirname, '../../../../docs/specs');
const ddl = (name: string) => fs.readFileSync(path.join(SPECS, name), 'utf8');

/** FORCE RLS binds the table owner. Fixture writes and admin reads set the row tenant. */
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

const ADMIN_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const APPROVER_A1 = 'aaaaaaaa-0000-4000-8000-000000000002';
const NO_ASSIGNMENT = 'aaaaaaaa-0000-4000-8000-000000000003';
const CROSS_ROW = 'aaaaaaaa-0000-4000-8000-000000000004';
const ADMIN_B = 'bbbbbbbb-0000-4000-8000-000000000001';
const VIEWER_A1 = 'aaaaaaaa-0000-4000-8000-000000000005';

const rec = (n: number) => `e0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const R = {
  a1Pending: rec(1),
  a1Expired: rec(2),
  a1Deny: rec(3),
  a2Pending: rec(4),
  b1Pending: rec(5),
  a1Pending2: rec(6),
};

describeDb('recommendations API against real Postgres', () => {
  let admin: Pool;
  let principals: MetaPrincipalService;
  let api: RecommendationsService;
  const saved: Record<string, string | undefined> = {};

  async function fresh() {
    for (const tenant of [TENANT_A, TENANT_B]) {
      await withTenant(admin, tenant, 'DELETE FROM meta_recommendation_feedback');
      await withTenant(admin, tenant, 'DELETE FROM meta_policy_evaluations');
      await withTenant(admin, tenant, 'DELETE FROM meta_recommendations');
    }
    await admin.query(`
      DELETE FROM staff_user_clients;
      DELETE FROM tenant_role_assignments;
      DELETE FROM staff_users;
      DELETE FROM clients;
    `);
    for (const [id, tenant, name] of [
      [CLIENT_A1, TENANT_A, 'Khách mẫu A1'],
      [CLIENT_A2, TENANT_A, 'Khách mẫu A2'],
      [CLIENT_B1, TENANT_B, 'Khách mẫu B1'],
    ]) {
      await admin.query('INSERT INTO clients (id, tenant_id, name) VALUES ($1, $2, $3)', [id, tenant, name]);
    }
    for (const id of [ADMIN_A, APPROVER_A1, NO_ASSIGNMENT, CROSS_ROW, ADMIN_B, VIEWER_A1]) {
      await admin.query('INSERT INTO staff_users (id) VALUES ($1)', [id]);
    }
    const roles: Array<[string, string, string]> = [
      [TENANT_A, ADMIN_A, 'admin_tenant'],
      [TENANT_A, APPROVER_A1, 'approver'],
      [TENANT_A, CROSS_ROW, 'approver'],
      [TENANT_A, VIEWER_A1, 'media_buyer'],
      [TENANT_B, ADMIN_B, 'admin_tenant'],
    ];
    for (const [tenant, user, role] of roles) {
      await admin.query(
        'INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (gen_random_uuid(), $1, $2, $3)',
        [tenant, user, role],
      );
    }
    // CROSS_ROW has an assignment row for a client of ANOTHER tenant. Only the A1 row counts.
    for (const [user, client] of [
      [APPROVER_A1, CLIENT_A1],
      [CROSS_ROW, CLIENT_B1],
      [CROSS_ROW, CLIENT_A1],
      [VIEWER_A1, CLIENT_A1],
    ]) {
      await admin.query('INSERT INTO staff_user_clients (user_id, client_id) VALUES ($1, $2)', [user, client]);
    }
    const insertRec = (id: string, tenant: string, client: string, status: string, expiresSql: string, label: string) =>
      withTenant(
        admin,
        tenant,
        `INSERT INTO meta_recommendations
           (id, tenant_id, client_id, ad_account_id, type, object_id, action, reason, evidence, expected_impact,
            confidence, measurement_method, risk_level, playbook_code, status, expires_at, idempotency_key, data_fingerprint)
         VALUES ($1, $2, $3, 'act_1', 'budget', $4, '{"old":1,"new":2}', 'r', '{}', '{}', 'thấp', 'm', 'chua_cau_hinh',
                 'FR-6.1', $5, ${expiresSql}, $6, 'fp')`,
        [id, tenant, client, label, status, id],
      );
    const future = "now() + interval '1 day'";
    const past = "now() - interval '1 day'";
    await insertRec(R.a1Pending, TENANT_A, CLIENT_A1, 'chờ duyệt', future, 'cmp_a1');
    await insertRec(R.a1Pending2, TENANT_A, CLIENT_A1, 'chờ duyệt', future, 'cmp_a1b');
    await insertRec(R.a1Expired, TENANT_A, CLIENT_A1, 'chờ duyệt', past, 'cmp_a1_old');
    await insertRec(R.a1Deny, TENANT_A, CLIENT_A1, 'chờ duyệt', future, 'cmp_a1_deny');
    await insertRec(R.a2Pending, TENANT_A, CLIENT_A2, 'chờ duyệt', future, 'cmp_a2');
    await insertRec(R.b1Pending, TENANT_B, CLIENT_B1, 'chờ duyệt', future, 'cmp_b1');
    await withTenant(
      admin,
      TENANT_A,
      `INSERT INTO meta_policy_evaluations (id, tenant_id, recommendation_id, decision, checks, explanation, stage)
       VALUES (gen_random_uuid(), $1, $2, 'DENY', '[]', 'Ad set đang học', 'simulate')`,
      [TENANT_A, R.a1Deny],
    );
  }

  beforeAll(async () => {
    for (const name of ['PTT_META_AGENT_RECOMMENDATIONS_ENABLED', 'PTT_META_AGENT_TENANT_RLS_ENABLED']) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    admin = new Pool({ connectionString: DB_URL });
    await admin.query(`
      CREATE TABLE IF NOT EXISTS clients (id UUID PRIMARY KEY, tenant_id UUID NOT NULL, name VARCHAR(255) NOT NULL);
      CREATE TABLE IF NOT EXISTS staff_users (id UUID PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS tenant_role_assignments (
        id UUID PRIMARY KEY, tenant_id UUID NOT NULL, user_ref TEXT NOT NULL, role_code TEXT NOT NULL,
        UNIQUE (tenant_id, user_ref, role_code));
    `);
    await admin.query(ddl('2026-08-07-postgresql-ddl-staff-user-clients.sql'));
    await admin.query(ddl('2026-12-15-meta-agent-gd2-recommendations.sql'));
    await admin.query(ddl('2026-12-15-meta-agent-gd2-policy.sql'));
    const config = { databaseUrl: DB_URL } as never;
    principals = new MetaPrincipalService(config);
    api = new RecommendationsService(config, principals);
  });

  afterAll(async () => {
    for (const name of Object.keys(saved)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    if (admin) {
      await admin.query(`
        DROP TABLE IF EXISTS meta_policy_evaluations, meta_policies, meta_recommendation_feedback,
          meta_recommendations, staff_user_clients, tenant_role_assignments, staff_users, clients CASCADE;
      `);
      await admin.end();
    }
    principals?.onModuleDestroy();
    api?.onModuleDestroy();
  });

  beforeEach(fresh);

  const ids = (out: { rows?: unknown[] }) => (out.rows as Array<{ id: string }>).map((row) => row.id).sort();
  const as = (user: string) => staffJwt(user);

  it('two tenants do not see each other: a tenant admin lists only its own rows, with client names', async () => {
    const a = await api.list(as(ADMIN_A));
    expect(ids(a)).toEqual([R.a1Pending, R.a1Pending2, R.a1Expired, R.a1Deny, R.a2Pending].sort());
    expect((a.rows as Array<{ client_name: string }>).every((row) => row.client_name.startsWith('Khách mẫu A'))).toBe(true);
    expect(a.access).toEqual({ can_decide: true, scope: 'tenant' });
    const b = await api.list(as(ADMIN_B));
    expect(ids(b)).toEqual([R.b1Pending]);
  });

  it('a tenant admin cannot reach another tenant: detail 404, feedback 404, client_id 403', async () => {
    await expect(api.detail(as(ADMIN_A), R.b1Pending)).rejects.toMatchObject({ status: 404 });
    await expect(api.feedback(as(ADMIN_A), R.b1Pending, { decision: 'accept' })).rejects.toMatchObject({ status: 404 });
    await expect(api.list(as(ADMIN_A), { client_id: CLIENT_B1 })).rejects.toMatchObject({ status: 403 });
    const row = await withTenant(admin, TENANT_B, 'SELECT status FROM meta_recommendations WHERE id = $1', [R.b1Pending]);
    expect(row.rows[0].status).toBe('chờ duyệt');
  });

  it('an approver assigned to client A1 sees and decides only A1', async () => {
    const out = await api.list(as(APPROVER_A1));
    expect(ids(out)).toEqual([R.a1Pending, R.a1Pending2, R.a1Expired, R.a1Deny].sort());
    expect(out.access).toEqual({ can_decide: true, scope: 'assigned' });
    await expect(api.list(as(APPROVER_A1), { client_id: CLIENT_A2 })).rejects.toMatchObject({ status: 403 });
    await expect(api.detail(as(APPROVER_A1), R.a2Pending)).rejects.toMatchObject({ status: 404 });
    await expect(api.feedback(as(APPROVER_A1), R.a2Pending, { decision: 'accept' })).rejects.toMatchObject({ status: 404 });
    expect((await withTenant(admin, TENANT_A, 'SELECT status FROM meta_recommendations WHERE id = $1', [R.a2Pending])).rows[0].status).toBe('chờ duyệt');
    expect((await api.detail(as(APPROVER_A1), R.a1Pending)).row).toMatchObject({ id: R.a1Pending, client_name: 'Khách mẫu A1' });
  });

  it('an assignment row for a client of another tenant grants nothing', async () => {
    const out = await api.list(as(CROSS_ROW));
    expect(ids(out)).toEqual([R.a1Pending, R.a1Pending2, R.a1Expired, R.a1Deny].sort());
    await expect(api.detail(as(CROSS_ROW), R.b1Pending)).rejects.toMatchObject({ status: 404 });
    await expect(api.list(as(CROSS_ROW), { client_id: CLIENT_B1 })).rejects.toMatchObject({ status: 403 });
  });

  it('a user without any assignment row is denied; a role without the cap is denied', async () => {
    await expect(api.list(as(NO_ASSIGNMENT))).rejects.toMatchObject({ status: 403 });
    await expect(api.list(as(VIEWER_A1))).rejects.toMatchObject({ status: 403, response: { error: 'missing_cap' } });
  });

  it('kpi counts only the caller scope', async () => {
    await api.feedback(as(ADMIN_A), R.a1Pending, { decision: 'accept' });
    await api.feedback(as(ADMIN_A), R.a2Pending, { decision: 'reject', reason_code: 'Không phù hợp' });
    const admin_ = await api.kpi(as(ADMIN_A));
    expect((admin_.rows as Array<{ decision: string; n: number }>).sort((x, y) => x.decision.localeCompare(y.decision))).toEqual([
      { decision: 'accept', n: 1 },
      { decision: 'reject', n: 1 },
    ]);
    const approver = await api.kpi(as(APPROVER_A1));
    expect(approver.rows).toEqual([{ decision: 'accept', n: 1 }]);
    expect((await api.kpi(as(ADMIN_B))).rows).toEqual([]);
  });

  it('feedback is atomic, uses the authenticated user as decided_by and cannot be repeated', async () => {
    const out = await api.feedback(as(APPROVER_A1), R.a1Pending, { decision: 'accept', decided_by: 'someone-else' } as never);
    expect(out).toEqual({ ok: true, status: 'accepted_manual' });
    const rows = await withTenant(admin, TENANT_A, 'SELECT decided_by, decision FROM meta_recommendation_feedback WHERE recommendation_id = $1', [R.a1Pending]);
    expect(rows.rows).toEqual([{ decided_by: APPROVER_A1, decision: 'accept' }]);
    expect((await withTenant(admin, TENANT_A, 'SELECT status FROM meta_recommendations WHERE id = $1', [R.a1Pending])).rows[0].status).toBe('accepted_manual');
    await expect(api.feedback(as(APPROVER_A1), R.a1Pending, { decision: 'postpone' })).rejects.toMatchObject({ status: 409 });
    expect((await withTenant(admin, TENANT_A, 'SELECT count(*)::int AS n FROM meta_recommendation_feedback')).rows[0].n).toBe(1);
  });

  it('an expired recommendation cannot be decided (409) and stays unchanged', async () => {
    await expect(api.feedback(as(APPROVER_A1), R.a1Expired, { decision: 'accept' })).rejects.toMatchObject({
      status: 409,
      response: { error: 'recommendation_expired' },
    });
    expect((await withTenant(admin, TENANT_A, 'SELECT status FROM meta_recommendations WHERE id = $1', [R.a1Expired])).rows[0].status).toBe('chờ duyệt');
    expect((await withTenant(admin, TENANT_A, 'SELECT count(*)::int AS n FROM meta_recommendation_feedback')).rows[0].n).toBe(0);
  });

  it('a policy DENY row cannot be accepted or postponed, but can be rejected (can_decide stays true for the reject)', async () => {
    const list = await api.list(as(APPROVER_A1));
    const deny = (list.rows as Array<{ id: string; can_decide: boolean; policy: { decision: string } | null }>).find((row) => row.id === R.a1Deny)!;
    expect(deny.policy?.decision).toBe('DENY');
    expect(deny.can_decide).toBe(true);
    for (const decision of ['accept', 'edit_accept', 'postpone']) {
      await expect(api.feedback(as(APPROVER_A1), R.a1Deny, { decision })).rejects.toMatchObject({ response: { error: 'rejected_by_policy' } });
    }
    expect(await api.feedback(as(APPROVER_A1), R.a1Deny, { decision: 'reject', reason_code: 'Bị chặn bởi policy' })).toEqual({
      ok: true,
      status: 'từ chối',
    });
  });

  it('the same user can decide one row while another request decides a second row at once', async () => {
    const results = await Promise.allSettled([
      api.feedback(as(ADMIN_A), R.a1Pending, { decision: 'accept' }),
      api.feedback(as(ADMIN_B), R.b1Pending, { decision: 'accept' }),
      api.feedback(as(APPROVER_A1), R.a1Pending2, { decision: 'postpone' }),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    const rows = await admin.query(
      'SELECT tenant_id::text AS t, count(*)::int AS n FROM meta_recommendation_feedback GROUP BY tenant_id ORDER BY tenant_id',
    );
    expect(rows.rows).toEqual([
      { t: TENANT_A, n: 2 },
      { t: TENANT_B, n: 1 },
    ]);
  });

  it('two staff deciding the same row at once: exactly one wins', async () => {
    const results = await Promise.allSettled([
      api.feedback(as(ADMIN_A), R.a1Pending, { decision: 'accept' }),
      api.feedback(as(APPROVER_A1), R.a1Pending, { decision: 'postpone' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await withTenant(admin, TENANT_A, 'SELECT count(*)::int AS n FROM meta_recommendation_feedback WHERE recommendation_id = $1', [R.a1Pending])).rows[0].n).toBe(1);
  });

  /**
   * S2-4: the strict GĐ3 policy of meta_recommendations, taken from the migration file itself, under a
   * NOSUPERUSER NOBYPASSRLS role with the RLS flag OFF. Works only because the service always sets app.tenant_id.
   */
  describe('S2-4 strict policy, non-superuser role, RLS flag off', () => {
    const ROLE = 's2_4_rec_rls_test';
    const TABLES = 'meta_recommendations, meta_recommendation_feedback, meta_policy_evaluations, clients';
    let rolePool: Pool;
    let roleApi: RecommendationsService;

    function strictPolicySql(): string {
      const text = ddl('2026-12-22-meta-agent-s2-4-schema-rls.sql');
      const start = text.lastIndexOf('-- 3. meta_recommendations');
      const end = text.lastIndexOf('-- 4. Application role');
      if (start < 0 || end < start) throw new Error('S2-4 migration sections not found');
      return text.slice(start, end);
    }

    beforeAll(async () => {
      await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
          CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF; END $$`);
      await admin.query(`GRANT SELECT, INSERT, UPDATE ON ${TABLES} TO ${ROLE}`);
      await admin.query(strictPolicySql());
      rolePool = new Pool({ connectionString: DB_URL, options: `-c role=${ROLE}` });
      roleApi = new RecommendationsService({ databaseUrl: DB_URL } as never, principals);
      (roleApi as unknown as { pool: Pool }).pool = rolePool;
    });

    afterAll(async () => {
      await rolePool?.end();
      if (roleApi) (roleApi as unknown as { pool: Pool | null }).pool = null;
      await admin.query(ddl('2026-12-15-meta-agent-gd2-recommendations.sql'));
      await admin.query(`REVOKE ALL ON ${TABLES} FROM ${ROLE}`);
      await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    });

    it('the role is really bound by RLS: without app.tenant_id it sees no row at all', async () => {
      const who = await rolePool.query(
        'SELECT current_user AS u, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user',
      );
      expect(who.rows[0]).toEqual({ u: ROLE, rolsuper: false, rolbypassrls: false });
      expect((await rolePool.query('SELECT count(*)::int AS n FROM meta_recommendations')).rows[0].n).toBe(0);
      // FORCE RLS binds this NOSUPERUSER owner too. Without app.tenant_id the owner sees no recommendation row.
      expect((await admin.query('SELECT count(*)::int AS n FROM meta_recommendations')).rows[0].n).toBe(0);
      const visibleA = await withTenant(admin, TENANT_A, 'SELECT count(*)::int AS n FROM meta_recommendations');
      const visibleB = await withTenant(admin, TENANT_B, 'SELECT count(*)::int AS n FROM meta_recommendations');
      expect(visibleA.rows[0].n + visibleB.rows[0].n).toBe(6);
    });

    it('list / detail / kpi / feedback still work per tenant, and never cross tenants', async () => {
      expect(ids(await roleApi.list(as(ADMIN_A)))).toEqual([R.a1Pending, R.a1Pending2, R.a1Expired, R.a1Deny, R.a2Pending].sort());
      expect(ids(await roleApi.list(as(ADMIN_B)))).toEqual([R.b1Pending]);
      expect(ids(await roleApi.list(as(APPROVER_A1)))).toEqual([R.a1Pending, R.a1Pending2, R.a1Expired, R.a1Deny].sort());
      await expect(roleApi.detail(as(ADMIN_A), R.b1Pending)).rejects.toMatchObject({ status: 404 });
      expect((await roleApi.detail(as(ADMIN_A), R.a1Deny)).row).toMatchObject({ id: R.a1Deny, policy: { decision: 'DENY' } });
      expect(await roleApi.feedback(as(ADMIN_A), R.a1Pending, { decision: 'accept' })).toEqual({ ok: true, status: 'accepted_manual' });
      await expect(roleApi.feedback(as(ADMIN_A), R.b1Pending, { decision: 'accept' })).rejects.toMatchObject({ status: 404 });
      expect((await roleApi.kpi(as(ADMIN_A))).rows).toEqual([{ decision: 'accept', n: 1 }]);
      expect((await roleApi.kpi(as(ADMIN_B))).rows).toEqual([]);
      expect((await withTenant(admin, TENANT_B, 'SELECT status FROM meta_recommendations WHERE id = $1', [R.b1Pending])).rows[0].status).toBe('chờ duyệt');
    });
  });
});
