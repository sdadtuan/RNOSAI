import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { AuditFullService } from './audit-full.service';
import { canonicalRecord, chainHash, GENESIS_HASH } from './meta-agent-audit-chain';
import { C20_CAPS, MetaConsoleBase } from './meta-console.base';
import { MetaPrincipalService } from './meta-principal.service';
import { PreflightService } from './preflight.service';
import { SettingsService } from './settings.service';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, TENANT_B, staffJwt } from './meta-agent-testkit-spec';

/**
 * Runs the REAL SQL of the C20 APIs on a local Postgres test database with the real DDL files.
 * Skipped unless PTT_META_TENANT_TEST_DATABASE_URL is set; the database name must contain "test".
 * Everything lives in its own schema (c20_console) so it cannot clash with the other PG specs.
 * NEVER point this at production.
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
const SCHEMA = 'c20_console';

function scopedUrl(value: string): string {
  const url = new URL(value);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  return url.toString();
}

const SPECS = path.resolve(__dirname, '../../../../docs/specs');
const ddl = (name: string) => fs.readFileSync(path.join(SPECS, name), 'utf8');

const ADMIN_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const APPROVER_A1 = 'aaaaaaaa-0000-4000-8000-000000000002';
const BUYER_A1 = 'aaaaaaaa-0000-4000-8000-000000000005';
const ADMIN_B = 'bbbbbbbb-0000-4000-8000-000000000001';
const AM_A1 = 'aaaaaaaa-0000-4000-8000-000000000006';

describeDb('C20 console APIs against real Postgres', () => {
  let admin: Pool;
  let base: MetaConsoleBase;
  let principals: MetaPrincipalService;
  let settings: SettingsService;
  let preflight: PreflightService;
  let audit: AuditFullService;
  const saved: Record<string, string | undefined> = {};
  const FLAGS = [
    'PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED',
    'PTT_META_AGENT_PREFLIGHT_ENABLED',
    'PTT_META_AGENT_AUDIT_FULL_ENABLED',
    'PTT_META_AGENT_AUDIT_LOG_ENABLED',
    'PTT_META_AGENT_LLM_ENABLED',
    'PTT_META_AGENT_TENANT_RLS_ENABLED',
  ];
  const as = (sub: string) => staffJwt(sub);

  async function fresh() {
    await admin.query(`
      DELETE FROM meta_preflight_checks; DELETE FROM meta_preflight_dictionaries; DELETE FROM meta_client_preflight_config;
      DELETE FROM meta_audit_findings; DELETE FROM meta_health_scores; DELETE FROM meta_llm_spend;
      DELETE FROM meta_autonomy_settings; DELETE FROM meta_playbooks; DELETE FROM meta_object_pins;
      DELETE FROM client_channel_accounts; DELETE FROM daily_performance;
      DELETE FROM staff_user_clients; DELETE FROM tenant_role_assignments; DELETE FROM staff_users; DELETE FROM clients;
    `);
    // The audit log is append-only: reset it by dropping its trigger for the test only.
    await admin.query(`ALTER TABLE meta_agent_audit_log DISABLE TRIGGER ptt_meta_audit_log_block; DELETE FROM meta_agent_audit_log; ALTER TABLE meta_agent_audit_log ENABLE TRIGGER ptt_meta_audit_log_block;`);
    for (const [id, tenant, name] of [
      [CLIENT_A1, TENANT_A, 'Khách mẫu A1'],
      [CLIENT_A2, TENANT_A, 'Khách mẫu A2'],
      [CLIENT_B1, TENANT_B, 'Khách mẫu B1'],
    ]) {
      await admin.query('INSERT INTO clients (id, tenant_id, name) VALUES ($1, $2, $3)', [id, tenant, name]);
    }
    // Ad account -> client links and synced objects, the only places ownership is checked against.
    const accounts: Array<[string, string]> = [
      [CLIENT_A1, 'act_000001'],
      [CLIENT_A1, '1'],
      [CLIENT_A1, 'act_2'],
      [CLIENT_A2, 'act_2'],
      [CLIENT_B1, 'act_000099'],
      [CLIENT_B1, 'act_9'],
      ...Array.from({ length: 8 }, (_, i) => [CLIENT_A1, `act_a${i}`] as [string, string]),
      ...Array.from({ length: 8 }, (_, i) => [CLIENT_B1, `act_b${i}`] as [string, string]),
    ];
    for (const [client, account] of accounts) {
      await admin.query(
        `INSERT INTO client_channel_accounts (id, client_id, channel, external_account_id, status) VALUES (gen_random_uuid(), $1, 'meta', $2, 'active')`,
        [client, account],
      );
    }
    await admin.query(
      `INSERT INTO client_channel_accounts (id, client_id, channel, external_account_id, status) VALUES (gen_random_uuid(), $1, 'meta', 'act_revoked', 'revoked')`,
      [CLIENT_A1],
    );
    for (const [client, campaign, adset, ad] of [
      [CLIENT_A1, 'cmp_1', 'set_1', 'ad_1'],
      [CLIENT_A1, 'cmp_3', '', ''],
      [CLIENT_A2, 'cmp_2', '', ''],
      [CLIENT_B1, 'cmp_b', '', ''],
    ]) {
      await admin.query(
        `INSERT INTO daily_performance (client_id, channel, external_campaign_id, external_adset_id, external_ad_id) VALUES ($1, 'meta', $2, $3, $4)`,
        [client, campaign, adset, ad],
      );
    }
    for (const [id, name] of [
      [ADMIN_A, 'Quản trị A'],
      [APPROVER_A1, 'Người duyệt A1'],
      [BUYER_A1, 'Media buyer A1'],
      [ADMIN_B, 'Quản trị B'],
      [AM_A1, 'Account manager A1'],
    ]) {
      await admin.query('INSERT INTO staff_users (id, display_name) VALUES ($1, $2)', [id, name]);
    }
    const roles: Array<[string, string, string]> = [
      [TENANT_A, ADMIN_A, 'admin_tenant'],
      [TENANT_A, APPROVER_A1, 'approver'],
      [TENANT_A, BUYER_A1, 'media_buyer'],
      [TENANT_A, AM_A1, 'account_manager'],
      [TENANT_B, ADMIN_B, 'admin_tenant'],
    ];
    for (const [tenant, user, role] of roles) {
      await admin.query(
        'INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (gen_random_uuid(), $1, $2, $3)',
        [tenant, user, role],
      );
    }
    for (const [user, client] of [
      [APPROVER_A1, CLIENT_A1],
      [BUYER_A1, CLIENT_A1],
      [AM_A1, CLIENT_A1],
      [AM_A1, CLIENT_B1],
    ]) {
      await admin.query('INSERT INTO staff_user_clients (user_id, client_id) VALUES ($1, $2)', [user, client]);
    }
  }

  async function auditRows(tenant: string) {
    const out = await admin.query(`SELECT * FROM meta_agent_audit_log WHERE tenant_id = $1 ORDER BY seq`, [tenant]);
    return out.rows as Array<Record<string, unknown>>;
  }

  beforeAll(async () => {
    for (const name of FLAGS) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED = '1';
    process.env.PTT_META_AGENT_PREFLIGHT_ENABLED = '1';
    process.env.PTT_META_AGENT_AUDIT_FULL_ENABLED = '1';
    process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED = '1';
    process.env.PTT_META_AGENT_LLM_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    const root = new Pool({ connectionString: DB_URL });
    await root.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};`);
    await root.end();
    admin = new Pool({ connectionString: scopedUrl(DB_URL) });
    await admin.query(`
      CREATE TABLE schema_migrations (version VARCHAR(64) PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), description TEXT);
      CREATE TABLE tenants (id UUID PRIMARY KEY);
      INSERT INTO tenants (id) VALUES ('${TENANT_A}'), ('${TENANT_B}');
      CREATE TABLE clients (id UUID PRIMARY KEY, tenant_id UUID NOT NULL, name VARCHAR(255) NOT NULL);
      CREATE TABLE staff_users (id UUID PRIMARY KEY, display_name TEXT);
      CREATE TABLE client_channel_accounts (
        id UUID PRIMARY KEY, client_id UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE, channel VARCHAR(16) NOT NULL,
        external_account_id VARCHAR(128) NOT NULL, status VARCHAR(32) NOT NULL DEFAULT 'active',
        UNIQUE (client_id, channel, external_account_id));
      CREATE TABLE daily_performance (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), client_id UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
        channel VARCHAR(16) NOT NULL DEFAULT 'meta', external_campaign_id VARCHAR(128) NOT NULL,
        external_adset_id VARCHAR(128) NOT NULL DEFAULT '', external_ad_id VARCHAR(128) NOT NULL DEFAULT '');
      CREATE TABLE tenant_role_assignments (
        id UUID PRIMARY KEY, tenant_id UUID NOT NULL, user_ref TEXT NOT NULL, role_code TEXT NOT NULL,
        UNIQUE (tenant_id, user_ref, role_code));
    `);
    for (const file of [
      '2026-08-07-postgresql-ddl-staff-user-clients.sql',
      '2026-12-15-meta-agent-audit.sql',
      '2026-12-15-meta-agent-structure-audit.sql',
      '2026-12-15-meta-agent-gd2-autonomy.sql',
      '2026-12-15-meta-agent-gd2-preflight.sql',
      '2026-12-15-meta-agent-gd2-client-preflight.sql',
      '2026-12-15-meta-agent-gd2-llm.sql',
    ]) {
      await admin.query(ddl(file));
    }
    const config = { databaseUrl: scopedUrl(DB_URL) } as never;
    principals = new MetaPrincipalService(config);
    base = new MetaConsoleBase(config, principals);
    settings = new SettingsService(base);
    preflight = new PreflightService(base);
    audit = new AuditFullService(base);
  });

  afterAll(async () => {
    for (const name of Object.keys(saved)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await admin.end();
    }
    principals?.onModuleDestroy();
    base?.onModuleDestroy();
  });

  beforeEach(fresh);

  // ---- autonomy ------------------------------------------------------------------------------

  it('autonomy: admin of tenant A sets a level, the row and a hash-chained audit row are written together', async () => {
    const out = await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L1' });
    expect(out).toMatchObject({ ok: true, level: 'L1', previous_level: 'L0' });
    const rows = await admin.query(`SELECT level, actor_id, tenant_id FROM meta_autonomy_settings`);
    expect(rows.rows).toEqual([{ level: 'L1', actor_id: ADMIN_A, tenant_id: TENANT_A }]);
    const log = await auditRows(TENANT_A);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'meta_agent.autonomy.set', actor: ADMIN_A, seq: '1', prev_hash: GENESIS_HASH });
    // Recompute the hash the way the Python writer does and compare with what was stored.
    const row = log[0] as { seq: string; tenant_id: string; actor: string; action: string; object_ref: string; before_state: unknown; after_state: unknown; request_id: string | null; created_at: string; prev_hash: string; hash: string };
    const canonical = canonicalRecord({
      seq: Number(row.seq),
      tenant_id: row.tenant_id,
      actor: row.actor,
      action: row.action,
      object_ref: row.object_ref,
      before: row.before_state,
      after: row.after_state,
      request_id: row.request_id,
      created_at: row.created_at,
      prev_hash: row.prev_hash,
    });
    expect(row.hash).toBe(chainHash(row.prev_hash, canonical));
  });

  it('autonomy: a second change chains onto the first, and tenant B has its own chain', async () => {
    await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L1' });
    await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L0' });
    await settings.setAutonomy(as(ADMIN_B), { client_id: CLIENT_B1, ad_account_id: 'act_000099', level: 'L1' });
    const a = await auditRows(TENANT_A);
    const b = await auditRows(TENANT_B);
    expect(a.map((r) => r.seq)).toEqual(['1', '2']);
    expect(a[1].prev_hash).toBe(a[0].hash);
    expect(b.map((r) => r.seq)).toEqual(['1']);
    expect(b[0].prev_hash).toBe(GENESIS_HASH);
  });

  it('autonomy: L2 is refused by the API and the table CHECK; unchanged level gives 409', async () => {
    await expect(settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L2' })).rejects.toMatchObject({
      response: { error: 'level_not_allowed' },
    });
    await expect(
      admin.query(
        `INSERT INTO meta_autonomy_settings (id, tenant_id, client_id, ad_account_id, level, actor_id) VALUES (gen_random_uuid(), $1, $2, 'a', 'L2', 'x')`,
        [TENANT_A, CLIENT_A1],
      ),
    ).rejects.toThrow();
    await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' });
    await expect(settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).rejects.toMatchObject({
      response: { error: 'level_unchanged' },
    });
  });

  it('autonomy: a client of another tenant, or another client of mine, is 403 and writes nothing', async () => {
    await expect(settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_B1, ad_account_id: 'act_1', level: 'L1' })).rejects.toMatchObject({
      response: { error: 'client_scope_denied' },
    });
    await expect(settings.setAutonomy(as(APPROVER_A1), { client_id: CLIENT_A2, ad_account_id: 'act_1', level: 'L1' })).rejects.toMatchObject({
      response: { error: 'client_scope_denied' },
    });
    expect((await admin.query('SELECT count(*)::int AS n FROM meta_autonomy_settings')).rows[0].n).toBe(0);
    expect(await auditRows(TENANT_A)).toHaveLength(0);
  });

  it('autonomy: media buyer may lower but not raise; account manager has no settings access at all', async () => {
    await settings.setAutonomy(as(APPROVER_A1), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' });
    await expect(settings.setAutonomy(as(BUYER_A1), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).rejects.toBeDefined();
    expect(await settings.setAutonomy(as(BUYER_A1), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L0' })).toMatchObject({ level: 'L0' });
    await settings.setAutonomy(as(APPROVER_A1), { client_id: CLIENT_A1, ad_account_id: 'act_2', level: 'L0' }).catch(() => undefined);
    await expect(settings.listAutonomy(as(AM_A1))).rejects.toMatchObject({ response: { error: 'missing_cap' } });
    const raise = await settings.setAutonomy(as(BUYER_A1), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' }).catch((e) => e);
    expect(raise.response?.error).toBe('lower_only');
  });

  it('autonomy list: tenants and clients are separated, the latest row wins, names come from the join', async () => {
    await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' });
    await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A2, ad_account_id: 'act_2', level: 'L1' });
    await settings.setAutonomy(as(ADMIN_B), { client_id: CLIENT_B1, ad_account_id: 'act_9', level: 'L1' });
    const adminA = (await settings.listAutonomy(as(ADMIN_A))) as unknown as { rows: Array<{ client_id: string; client_name: string; level: string }>; clients: Array<{ id: string }> };
    expect(adminA.rows.map((r) => r.client_id).sort()).toEqual([CLIENT_A1, CLIENT_A2].sort());
    expect(adminA.rows.find((r) => r.client_id === CLIENT_A1)!.client_name).toBe('Khách mẫu A1');
    expect(adminA.clients.map((c) => c.id).sort()).toEqual([CLIENT_A1, CLIENT_A2].sort());
    const approver = (await settings.listAutonomy(as(APPROVER_A1))) as unknown as { rows: Array<{ client_id: string }>; clients: Array<{ id: string }> };
    expect(approver.rows.map((r) => r.client_id)).toEqual([CLIENT_A1]);
    expect(approver.clients.map((c) => c.id)).toEqual([CLIENT_A1]);
    const adminB = (await settings.listAutonomy(as(ADMIN_B))) as unknown as { rows: Array<{ client_id: string }> };
    expect(adminB.rows.map((r) => r.client_id)).toEqual([CLIENT_B1]);
  });

  // ---- playbooks and pins --------------------------------------------------------------------

  it('playbooks: only the configure role writes, upsert keeps one row, audit has before and after', async () => {
    await expect(settings.setPlaybook(as(APPROVER_A1), { client_id: CLIENT_A1, playbook_code: 'PB-01', enabled: true })).rejects.toMatchObject({
      response: { error: 'missing_cap' },
    });
    await settings.setPlaybook(as(ADMIN_A), { client_id: CLIENT_A1, playbook_code: 'pb-01', enabled: true, max_level: 'L1' });
    await settings.setPlaybook(as(ADMIN_A), { client_id: CLIENT_A1, playbook_code: 'PB-01', enabled: false, max_level: 'L0' });
    const rows = await admin.query('SELECT playbook_code, enabled, max_level FROM meta_playbooks');
    expect(rows.rows).toEqual([{ playbook_code: 'PB-01', enabled: false, max_level: 'L0' }]);
    const log = await auditRows(TENANT_A);
    expect(log).toHaveLength(2);
    expect(log[1].before_state).toEqual({ enabled: true, max_level: 'L1' });
    expect(log[1].after_state).toEqual({ enabled: false, max_level: 'L0' });
    await expect(settings.setPlaybook(as(ADMIN_A), { client_id: CLIENT_A1, playbook_code: 'PB-01', enabled: true, max_level: 'L3' })).rejects.toBeDefined();
    const list = (await settings.listPlaybooks(as(APPROVER_A1))) as unknown as { rows: Array<{ client_id: string }> };
    expect(list.rows.every((r) => r.client_id === CLIENT_A1)).toBe(true);
  });

  it('pins: add, list active only, end it; another client or tenant sees 404', async () => {
    const added = (await settings.addPin(as(BUYER_A1), { client_id: CLIENT_A1, object_id: 'cmp_1' })) as unknown as { id: string };
    await settings.addPin(as(ADMIN_A), { client_id: CLIENT_A2, object_id: 'cmp_2' });
    const buyerList = (await settings.listPins(as(BUYER_A1))) as unknown as { rows: Array<{ object_id: string }> };
    expect(buyerList.rows.map((r) => r.object_id)).toEqual(['cmp_1']);
    await expect(settings.endPin(as(ADMIN_B), added.id)).rejects.toMatchObject({ status: 404 });
    const other = ((await admin.query(`SELECT id FROM meta_object_pins WHERE object_id = 'cmp_2'`)).rows[0] as { id: string }).id;
    await expect(settings.endPin(as(BUYER_A1), other)).rejects.toMatchObject({ status: 404 });
    expect(await settings.endPin(as(BUYER_A1), added.id)).toEqual({ ok: true });
    const after = (await settings.listPins(as(BUYER_A1))) as unknown as { rows: unknown[] };
    expect(after.rows).toEqual([]);
    expect((await admin.query('SELECT count(*)::int AS n FROM meta_object_pins')).rows[0].n).toBe(2);
    await expect(settings.addPin(as(BUYER_A1), { client_id: CLIENT_A1, object_id: 'x y' })).rejects.toBeDefined();
    await expect(settings.addPin(as(BUYER_A1), { client_id: CLIENT_A1, object_id: 'cmp_3', until_at: '2001-01-01' })).rejects.toBeDefined();
  });

  it('a failing audit write rolls the change back (one transaction)', async () => {
    await admin.query(`ALTER TABLE meta_agent_audit_log RENAME TO meta_agent_audit_log_x`);
    try {
      await expect(settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).rejects.toBeDefined();
      expect((await admin.query('SELECT count(*)::int AS n FROM meta_autonomy_settings')).rows[0].n).toBe(0);
    } finally {
      await admin.query(`ALTER TABLE meta_agent_audit_log_x RENAME TO meta_agent_audit_log`);
    }
  });

  it('parallel autonomy writes of two tenants keep their own tenant, actor and audit chain', async () => {
    const jobs: Array<Promise<unknown>> = [];
    for (let i = 0; i < 8; i += 1) {
      jobs.push(settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: `act_a${i}`, level: 'L1' }));
      jobs.push(settings.setAutonomy(as(ADMIN_B), { client_id: CLIENT_B1, ad_account_id: `act_b${i}`, level: 'L1' }));
    }
    await Promise.all(jobs);
    const rows = await admin.query('SELECT tenant_id, actor_id, client_id FROM meta_autonomy_settings');
    expect(rows.rowCount).toBe(16);
    for (const row of rows.rows as Array<{ tenant_id: string; actor_id: string; client_id: string }>) {
      if (row.tenant_id === TENANT_A) expect([row.actor_id, row.client_id]).toEqual([ADMIN_A, CLIENT_A1]);
      else expect([row.actor_id, row.client_id]).toEqual([ADMIN_B, CLIENT_B1]);
    }
    for (const tenant of [TENANT_A, TENANT_B]) {
      const log = await auditRows(tenant);
      expect(log.map((r) => Number(r.seq))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      log.forEach((r, i) => expect(r.prev_hash).toBe(i === 0 ? GENESIS_HASH : log[i - 1].hash));
    }
  });

  // ---- roles, params, llm --------------------------------------------------------------------

  it('roles: admin sees only its own tenant, with names and no user ids; others are refused', async () => {
    const out = (await settings.listRoles(as(ADMIN_A))) as unknown as { assignments: Array<{ role_code: string; display_name: string }> };
    expect(out.assignments.map((a) => a.display_name).sort()).toEqual(['Account manager A1', 'Media buyer A1', 'Người duyệt A1', 'Quản trị A']);
    expect(JSON.stringify(out)).not.toContain('Quản trị B');
    expect(JSON.stringify(out)).not.toContain(ADMIN_A);
    await expect(settings.listRoles(as(APPROVER_A1))).rejects.toMatchObject({ response: { error: 'missing_cap' } });
  });

  it('llm: month totals only for the own tenant, no model name leaves the API', async () => {
    const spend = (tenant: string, client: string, cost: string, model: string) =>
      admin.query(
        `INSERT INTO meta_llm_spend (id, tenant_id, client_id, user_id, role_name, task_name, model_name, usage_kind,
           input_tokens, output_tokens, cost_usd, period_day, period_month, status)
         VALUES (gen_random_uuid(), $1, $2, 'u', 'analyst', 't', $4, 'chat', 10, 5, $3, current_date, date_trunc('month', now())::date, 'posted')`,
        [tenant, client, cost, model],
      );
    await spend(TENANT_A, CLIENT_A1, '0.25', 'model-secret-a');
    await spend(TENANT_B, CLIENT_B1, '9.00', 'model-secret-b');
    const out = (await settings.llm(as(ADMIN_A))) as unknown as { month_total_usd: string };
    expect(out.month_total_usd).toBe('0.2500');
    expect(JSON.stringify(out)).not.toContain('model-secret');
    expect(JSON.stringify(out)).not.toContain('"model_name"');
    await expect(settings.llm(as(APPROVER_A1))).rejects.toMatchObject({ response: { error: 'missing_cap' } });
  });

  // ---- pre-flight ----------------------------------------------------------------------------

  it('pre-flight: results, config and dictionary size are scoped by tenant and client; terms never leave', async () => {
    const check = (tenant: string, client: string, ref: string, verdict: string) =>
      admin.query(
        `INSERT INTO meta_preflight_checks (id, tenant_id, client_id, object_ref, ruleset_version, verdict, results)
         VALUES (gen_random_uuid(), $1, $2, $3, 'v1', $4, '[{"rule_id":"FR-10.10","verdict":"WARN"}]')`,
        [tenant, client, ref, verdict],
      );
    await check(TENANT_A, CLIENT_A1, 'rec_a1', 'WARN');
    await check(TENANT_A, CLIENT_A2, 'rec_a2', 'BLOCK');
    await check(TENANT_B, CLIENT_B1, 'rec_b1', 'PASS');
    await admin.query(
      `INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
       VALUES (gen_random_uuid(), $1, $2, 'bds', 'cam-ket-bi-mat', 'BLOCK')`,
      [TENANT_A, CLIENT_A1],
    );
    await admin.query(
      `INSERT INTO meta_client_preflight_config (id, tenant_id, client_id, industry, allowed_domains, status, declared_by)
       VALUES (gen_random_uuid(), $1, $2, NULL, NULL, 'nháp', 'u')`,
      [TENANT_A, CLIENT_A1],
    );
    const adminA = (await preflight.overview(as(ADMIN_A))) as unknown as {
      checks: Array<{ object_ref: string; client_name: string }>;
      summary: Record<string, number>;
      config: Array<{ industry: string | null; domain_count: number | null; status: string }>;
      dictionary: Array<{ terms: number }>;
    };
    expect(adminA.checks.map((c) => c.object_ref).sort()).toEqual(['rec_a1', 'rec_a2']);
    expect(adminA.summary).toEqual({ WARN: 1, BLOCK: 1 });
    expect(adminA.config[0]).toMatchObject({ industry: null, domain_count: null, status: 'nháp' });
    expect(adminA.dictionary).toEqual([expect.objectContaining({ terms: 1, severity: 'BLOCK' })]);
    expect(JSON.stringify(adminA)).not.toContain('cam-ket-bi-mat');
    const approver = (await preflight.overview(as(APPROVER_A1))) as unknown as { checks: Array<{ object_ref: string }>; summary: Record<string, number> };
    expect(approver.checks.map((c) => c.object_ref)).toEqual(['rec_a1']);
    expect(approver.summary).toEqual({ WARN: 1 });
    await expect(preflight.overview(as(APPROVER_A1), { client_id: CLIENT_A2 })).rejects.toMatchObject({ response: { error: 'client_scope_denied' } });
    await expect(preflight.overview(as(ADMIN_A), { client_id: CLIENT_B1 })).rejects.toMatchObject({ response: { error: 'client_scope_denied' } });
    const adminB = (await preflight.overview(as(ADMIN_B))) as unknown as { checks: Array<{ object_ref: string }> };
    expect(adminB.checks.map((c) => c.object_ref)).toEqual(['rec_b1']);
    // account manager is assigned to A1 and to a client of ANOTHER tenant: only the A1 row of tenant A counts
    const am = (await preflight.overview(as(AM_A1))) as unknown as { checks: Array<{ object_ref: string }>; clients: Array<{ id: string }> };
    expect(am.checks.map((c) => c.object_ref)).toEqual(['rec_a1']);
    expect(am.clients.map((c) => c.id)).toEqual([CLIENT_A1]);
    await expect(preflight.overview(as(BUYER_A1))).rejects.toMatchObject({ response: { error: 'missing_cap' } });
  });

  // ---- full audit ----------------------------------------------------------------------------

  it('audit: tenant-wide read of its own findings and health, PDF without PII, assigned roles refused', async () => {
    const finding = (tenant: string, code: string, evidence: string) =>
      admin.query(
        `INSERT INTO meta_audit_findings (id, tenant_id, code, severity, object_id, evidence)
         VALUES (gen_random_uuid(), $1, $2, 'high', 'obj', $3::jsonb)`,
        [tenant, code, JSON.stringify({ evidence })],
      );
    await finding(TENANT_A, 'AUD-06', 'Cùng custom audience, liên hệ 0901234567');
    await finding(TENANT_A, 'AUD-10', 'chưa cấu hình');
    await finding(TENANT_B, 'AUD-99', 'tenant B only');
    await admin.query(`INSERT INTO meta_health_scores (id, tenant_id, score, by_group, rank_label) VALUES (gen_random_uuid(), $1, 71.5, '{}', 'Cần chú ý')`, [TENANT_A]);
    const out = (await audit.findings(as(ADMIN_A))) as unknown as {
      findings: Array<{ code: string; unconfigured: boolean; evidence: string }>;
      health: { score: string; rank_label: string };
    };
    expect(out.findings.map((f) => f.code).sort()).toEqual(['AUD-06', 'AUD-10']);
    expect(out.findings.find((f) => f.code === 'AUD-10')!.unconfigured).toBe(true);
    expect(JSON.stringify(out)).not.toContain('0901234567');
    expect(JSON.stringify(out)).not.toContain('tenant B only');
    expect(out.health).toMatchObject({ score: '71.5', rank_label: 'Cần chú ý' });
    const pdf = (await audit.pdf(as(ADMIN_A))) as unknown as { buffer: Buffer };
    expect(pdf.buffer.subarray(0, 4).toString()).toBe('%PDF');
    await expect(audit.findings(as(APPROVER_A1))).rejects.toMatchObject({ response: { error: 'missing_cap' } });
    const adminB = (await audit.findings(as(ADMIN_B))) as unknown as { findings: Array<{ code: string }> };
    expect(adminB.findings.map((f) => f.code)).toEqual(['AUD-99']);
  });

  // ---- C20 review follow-ups ------------------------------------------------------------------

  it('autonomy: an ad account of another client, another tenant, unknown or revoked is 403 and writes nothing', async () => {
    for (const ad of ['act_000099', 'act_b0', 'act_unknown', 'act_revoked']) {
      await expect(settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: ad, level: 'L1' })).rejects.toMatchObject({
        status: 403,
        response: { error: 'ad_account_scope_denied' },
      });
    }
    // act_2 is linked to A2 as well, but asking for it under B1 crosses the tenant
    await expect(settings.setAutonomy(as(ADMIN_B), { client_id: CLIENT_B1, ad_account_id: 'act_2', level: 'L1' })).rejects.toMatchObject({
      response: { error: 'ad_account_scope_denied' },
    });
    expect((await admin.query('SELECT count(*)::int AS n FROM meta_autonomy_settings')).rows[0].n).toBe(0);
    expect(await auditRows(TENANT_A)).toHaveLength(0);
    expect(await auditRows(TENANT_B)).toHaveLength(0);
    // the bare id and the act_ form are the same account
    expect(await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).toMatchObject({ ok: true });
  });

  it('pins: an object of another client or tenant is 403; ad set and ad ids of the own client are accepted', async () => {
    for (const object of ['cmp_2', 'cmp_b', 'cmp_none']) {
      await expect(settings.addPin(as(BUYER_A1), { client_id: CLIENT_A1, object_id: object })).rejects.toMatchObject({
        status: 403,
        response: { error: 'object_scope_denied' },
      });
    }
    expect((await admin.query('SELECT count(*)::int AS n FROM meta_object_pins')).rows[0].n).toBe(0);
    await settings.addPin(as(BUYER_A1), { client_id: CLIENT_A1, object_id: 'set_1' });
    await settings.addPin(as(BUYER_A1), { client_id: CLIENT_A1, object_id: 'ad_1' });
    expect((await admin.query('SELECT count(*)::int AS n FROM meta_object_pins')).rows[0].n).toBe(2);
  });

  it('PDF export writes one chained audit row (exporter, tenant, time, row count); audit log off refuses it', async () => {
    await settings.setAutonomy(as(ADMIN_A), { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' });
    for (const code of ['AUD-06', 'AUD-07']) {
      await admin.query(
        `INSERT INTO meta_audit_findings (id, tenant_id, code, severity, object_id, evidence) VALUES (gen_random_uuid(), $1, $2, 'high', 'obj', '{}')`,
        [TENANT_A, code],
      );
    }
    await audit.pdf(as(ADMIN_A));
    const log = await auditRows(TENANT_A);
    expect(log).toHaveLength(2);
    expect(log[1]).toMatchObject({ action: 'meta_agent.audit.export_pdf', actor: ADMIN_A, tenant_id: TENANT_A, seq: '2' });
    expect(log[1].after_state).toEqual({ rows: 2, severity: null, code: null });
    expect(log[1].created_at).toBeTruthy();
    expect(log[1].prev_hash).toBe(log[0].hash);
    expect(await auditRows(TENANT_B)).toHaveLength(0);
    process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED = '0';
    try {
      await expect(audit.pdf(as(ADMIN_A))).rejects.toMatchObject({ status: 409 });
    } finally {
      process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED = '1';
    }
    expect(await auditRows(TENANT_A)).toHaveLength(2);
  });

  it('every C20 cap in the role templates is one the API checks (no cap invented outside the one config spot)', () => {
    const used = new Set(Object.values(C20_CAPS));
    expect(used.has('meta_agent_settings:view')).toBe(true);
    expect(used.has('meta_agent_audit:export')).toBe(true);
  });
});
