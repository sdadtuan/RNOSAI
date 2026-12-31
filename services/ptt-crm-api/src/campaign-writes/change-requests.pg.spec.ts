import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { RecommendationsService } from '../meta-agent/recommendations.service';
import { principal, staffJwt } from '../meta-agent/meta-agent-testkit-spec';
import { CR_CORE_FLAG, crFingerprint, ObjectLockedError } from './change-requests';
import {
  ChangeRequestsRepository,
  CreateChangeRequestInput,
  findChangeRequestByKey,
  findObjectHolder,
} from './change-requests.repository';

/**
 * GĐ3 D2: the REAL SQL of the TS ChangeRequest repository and of the recommendation accept path, on a throwaway
 * Postgres with the project migrations, D1, D2 and docs/qa/gd3-d1/seed-old-crs.sql applied.
 * Skipped unless PTT_META_GD3_D2_TEST_DATABASE_URL is set; the database name must contain "test" and the port
 * must not be 5432/5433. Writes go through a NOSUPERUSER NOBYPASSRLS role. NEVER point this at production.
 */
const DB_URL = (process.env.PTT_META_GD3_D2_TEST_DATABASE_URL ?? '').trim();
function safe(value: string): boolean {
  try {
    const url = new URL(value);
    return /test/i.test(url.pathname) && url.port !== '' && !['5432', '5433'].includes(url.port);
  } catch {
    return false;
  }
}
const describeDb = DB_URL && safe(DB_URL) ? describe : describe.skip;
const APP_ROLE = 'gd3_d2_rls_app';
const TENANT = 'd1000000-0000-4000-8000-00000000000a';
const CLIENT = 'd1000000-0000-4000-8000-0000000000ca';
const USER = 'd2000000-0000-4000-8000-000000000001';
const APP_TABLES = [
  'campaign_write_requests', 'change_request_items', 'meta_cr_object_locks', 'meta_workflow_state', 'meta_workflow_steps',
  'meta_recommendations', 'meta_recommendation_feedback', 'meta_policy_evaluations',
];
const ON = (name: string) => (name === CR_CORE_FLAG ? '1' : undefined);

/** Table owner is NOSUPERUSER NOBYPASSRLS, and FORCE RLS hides rows unless app.tenant_id is set. */
async function adminTenant(admin: Pool, sql: string, values: unknown[] = []) {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT]);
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

describeDb('GĐ3 D2 ChangeRequest repository against real Postgres', () => {
  let admin: Pool;
  let app: Pool;
  const run = randomUUID().slice(0, 8);
  const saved: Record<string, string | undefined> = {};
  const FLAGS = [CR_CORE_FLAG, 'PTT_META_AGENT_RECOMMENDATIONS_ENABLED', 'PTT_META_AGENT_TENANT_RLS_ENABLED', 'PTT_META_AGENT_AUDIT_LOG_ENABLED'];

  beforeAll(async () => {
    admin = new Pool({ connectionString: DB_URL, max: 2 });
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE]);
    if (!role.rowCount) await admin.query(`CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE ON ${APP_TABLES.join(', ')} TO ${APP_ROLE}`);
    await admin.query(`GRANT DELETE ON meta_cr_object_locks TO ${APP_ROLE}`);
    const url = new URL(DB_URL);
    url.username = APP_ROLE;
    app = new Pool({ connectionString: url.toString(), max: 4 });
  });

  afterAll(async () => {
    await admin.query(`REVOKE ALL ON ${APP_TABLES.join(', ')} FROM ${APP_ROLE}`);
    await app.end();
    await admin.end();
  });

  beforeEach(() => {
    for (const name of FLAGS) saved[name] = process.env[name];
    delete process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED;
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
  });

  afterEach(() => {
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const input = (key: string, objectId: string, over: Partial<CreateChangeRequestInput> = {}): CreateChangeRequestInput => ({
    tenant_id: TENANT,
    client_id: CLIENT,
    submitted_by: 'd2-ts',
    source: 'human',
    idempotency_key: `ts-${run}-${key}`,
    items: [{ object_level: 'campaign', object_id: `${run}-${objectId}`, old_value: 1, new_value: 2 }],
    action: 'increase_budget',
    ...over,
  });

  it('creates, replays, conflicts and locks with strict RLS in force', async () => {
    const repo = new ChangeRequestsRepository(app, ON);
    const first = await repo.create(input('a', 'obj'));
    expect(first.created).toBe(true);
    expect(first.change_request.status).toBe('DRAFT');
    const again = await repo.create(input('a', 'obj'));
    expect(again).toEqual({ change_request: first.change_request, created: false });
    await expect(repo.create(input('a', 'obj', { diff: { x: 1 } }))).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(repo.create(input('b', 'obj'))).rejects.toBeInstanceOf(ObjectLockedError);
    const none = await adminTenant(admin, 'SELECT COUNT(*)::int AS n FROM campaign_write_requests WHERE idempotency_key = $1', [`ts-${run}-b`]);
    expect(none.rows[0].n).toBe(0);
    const step = await adminTenant(
      admin,
      `SELECT metadata->>'fingerprint' AS fp FROM meta_workflow_steps WHERE workflow_id = $1 AND idempotency_key = 'cr:start'`,
      [`cr:${first.change_request.id}`],
    );
    expect(step.rows[0].fp).toBe(crFingerprint({ client_id: CLIENT, source: 'human', action: 'increase_budget', items: input('a', 'obj').items }));

    await repo.transition({ tenant_id: TENANT, cr_id: first.change_request.id, from_state: 'DRAFT', to_state: 'POLICY_CHECK', idempotency_key: 'p' });
    const done = await repo.transition({
      tenant_id: TENANT, cr_id: first.change_request.id, from_state: 'POLICY_CHECK', to_state: 'REJECTED_BY_POLICY', idempotency_key: 'r',
    });
    expect(done.change_request.status).toBe('REJECTED_BY_POLICY');
    const locks = await adminTenant(admin, 'SELECT COUNT(*)::int AS n FROM meta_cr_object_locks WHERE cr_id = $1', [first.change_request.id]);
    expect(locks.rows[0].n).toBe(0);
    expect((await repo.create(input('c', 'obj'))).created).toBe(true);
  });

  it('two concurrent creates on one object: exactly one wins', async () => {
    const repo = new ChangeRequestsRepository(app, ON);
    const results = await Promise.allSettled([repo.create(input('r1', 'race')), repo.create(input('r2', 'race'))]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const locked = results.filter((r) => r.status === 'rejected' && r.reason instanceof ObjectLockedError);
    expect(ok).toHaveLength(1);
    expect(locked).toHaveLength(1);
  });

  it('recommendation accept with the flag ON drafts a CR in the same transaction; OFF writes none', async () => {
    const insertRec = async (objectId: string) => {
      const id = randomUUID();
      await adminTenant(
        admin,
        `INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, action, reason, evidence,
           expected_impact, confidence, measurement_method, risk_level, playbook_code, status, expires_at, idempotency_key,
           data_fingerprint)
         VALUES ($1, $2, $3, 'act_d2', 'increase_budget', $4, '{"old": 100, "new": 120, "children": []}', 'r', '{}', '{}', 'cao',
           'before_after', 'R2', 'FR-6.1', 'chờ duyệt', now() + interval '1 day', $5, 'fp')`,
        [id, TENANT, CLIENT, `${run}-${objectId}`, `d2-${id}`],
      );
      return id;
    };
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    const who = principal({ userId: USER, tenantId: TENANT, tenantWide: true, clientIds: [] });
    const url = new URL(DB_URL);
    url.username = APP_ROLE;
    const api = new RecommendationsService({ databaseUrl: url.toString() } as never, { resolve: jest.fn(async () => who) } as never);
    try {
      delete process.env[CR_CORE_FLAG];
      const off = await insertRec('rec-off');
      expect(await api.feedback(staffJwt(USER), off, { decision: 'accept' })).toEqual({ ok: true, status: 'accepted_manual' });
      const noCr = await adminTenant(admin, 'SELECT COUNT(*)::int AS n FROM campaign_write_requests WHERE recommendation_id = $1', [off]);
      expect(noCr.rows[0].n).toBe(0);

      process.env[CR_CORE_FLAG] = '1';
      const on = await insertRec('rec-on');
      const out = await api.feedback(staffJwt(USER), on, { decision: 'accept' });
      expect(out).toMatchObject({ ok: true, status: 'accepted_manual', created: true });
      const cr = await adminTenant(
        admin,
        'SELECT status, idempotency_key, risk_level, source, object_level, precondition FROM campaign_write_requests WHERE id = $1',
        [out.change_request_id],
      );
      expect(cr.rows[0]).toEqual({
        status: 'DRAFT', idempotency_key: `rec:${on}`, risk_level: 'R2', source: 'human', object_level: 'campaign',
        precondition: { daily_budget: 100 },
      });
      await expect(api.feedback(staffJwt(USER), on, { decision: 'accept' })).rejects.toMatchObject({ response: { error: 'not_pending' } });
      const once = await adminTenant(admin, 'SELECT COUNT(*)::int AS n FROM campaign_write_requests WHERE recommendation_id = $1', [on]);
      expect(once.rows[0].n).toBe(1);
      const client = await app.connect();
      try {
        await client.query('BEGIN');
        expect((await findChangeRequestByKey(client, TENANT, `rec:${on}`))?.id).toBe(out.change_request_id);
        expect(await findObjectHolder(client, TENANT, 'campaign', `${run}-rec-on`)).toBe(out.change_request_id);
        expect(await findObjectHolder(client, TENANT, 'campaign', `${run}-free`)).toBeNull();
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }

      const blocked = await insertRec('rec-on');
      await expect(api.feedback(staffJwt(USER), blocked, { decision: 'accept' })).rejects.toMatchObject({
        response: { error: 'object_locked', cr_id: out.change_request_id },
      });
      const still = await adminTenant(admin, 'SELECT status FROM meta_recommendations WHERE id = $1', [blocked]);
      expect(still.rows[0].status).toBe('chờ duyệt');
      const fb = await adminTenant(admin, 'SELECT COUNT(*)::int AS n FROM meta_recommendation_feedback WHERE recommendation_id = $1', [blocked]);
      expect(fb.rows[0].n).toBe(0);
    } finally {
      api.onModuleDestroy();
    }
  });

  it('PB-13 pause_review recommendation drafts an adset CR with parent campaign_id and blocks on legacy campaign holder', async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env[CR_CORE_FLAG] = '1';
    const who = principal({ userId: USER, tenantId: TENANT, tenantWide: true, clientIds: [] });
    const url = new URL(DB_URL);
    url.username = APP_ROLE;
    const api = new RecommendationsService({ databaseUrl: url.toString() } as never, { resolve: jest.fn(async () => who) } as never);
    try {
      // Seed has 'cmp-1' in pending_approval/approved on TENANT: PB-13 adset under 'cmp-1' must 409 object_locked
      const blockedId = randomUUID();
      await adminTenant(
        admin,
        `INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, action, reason, evidence,
           expected_impact, confidence, measurement_method, risk_level, playbook_code, status, expires_at, idempotency_key,
           data_fingerprint)
         VALUES ($1, $2, $3, 'act_d2', 'pause_review', $4, '{"old": "ACTIVE", "new": "PAUSED", "children": []}', 'r',
           '{"campaign_id": "cmp-1"}', '{}', 'cao', 'before_after', 'R3', 'PB-13', 'chờ duyệt', now() + interval '1 day', $5, 'fp')`,
        [blockedId, TENANT, CLIENT, `${run}-adset-blocked`, `d3-pb13-${blockedId}`],
      );
      await expect(api.feedback(staffJwt(USER), blockedId, { decision: 'accept' })).rejects.toMatchObject({
        response: { error: 'object_locked', cr_id: 'd1000000-0000-4000-8000-000000000001' },
      });

      // Under closed 'cmp-2' ('rejected' in seed), PB-13 drafts an adset CR with external_campaign_id='cmp-2'
      const okId = randomUUID();
      await adminTenant(
        admin,
        `INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, action, reason, evidence,
           expected_impact, confidence, measurement_method, risk_level, playbook_code, status, expires_at, idempotency_key,
           data_fingerprint)
         VALUES ($1, $2, $3, 'act_d2', 'pause_review', $4, '{"old": "ACTIVE", "new": "PAUSED", "children": []}', 'r',
           '{"campaign_id": "cmp-2"}', '{}', 'cao', 'before_after', 'R3', 'PB-13', 'chờ duyệt', now() + interval '1 day', $5, 'fp')`,
        [okId, TENANT, CLIENT, `${run}-adset-ok`, `d3-pb13-${okId}`],
      );
      const out = await api.feedback(staffJwt(USER), okId, { decision: 'accept' });
      expect(out).toMatchObject({ ok: true, status: 'accepted_manual', created: true });
      const cr = await adminTenant(
        admin,
        'SELECT object_level, action, change_type, external_campaign_id, external_object_id FROM campaign_write_requests WHERE id = $1',
        [out.change_request_id],
      );
      expect(cr.rows[0]).toEqual({
        object_level: 'adset',
        action: 'pause_review',
        change_type: 'status',
        external_campaign_id: 'cmp-2',
        external_object_id: `${run}-adset-ok`,
      });
    } finally {
      api.onModuleDestroy();
    }
  });
});
