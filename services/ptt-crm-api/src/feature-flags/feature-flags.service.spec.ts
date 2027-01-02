import { ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { staffJwt, principal, TENANT_A, USER_A } from '../meta-agent/meta-agent-testkit-spec';
import { installNodeHttpGuard } from '../meta-agent/meta-agent-net-guard';
import { ALL_META_FLAGS, LLM_PROVIDER_KEYS } from './feature-flag-catalog';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';
import { FeatureFlagsService } from './feature-flags.service';

const url = (process.env.PTT_FEATURE_FLAGS_JEST_DATABASE_URL ?? '').trim();
const describeDb = url ? describe : describe.skip;

describeDb('feature flags service on throwaway Postgres', () => {
  const staff = staffJwt(USER_A);
  let pool: Pool;
  let service: FeatureFlagsService;
  let runtime: FeatureFlagsRuntimeService;
  let roles: string[] = ['admin_tenant'];
  let ceo = true;

  beforeAll(async () => {
    const parsed = new URL(url);
    if (!parsed.pathname.includes('test') || parsed.port === '5432' || parsed.port === '5433') {
      throw new Error('unsafe feature flag jest database');
    }
    pool = new Pool({ connectionString: url });
    await pool.query(
      `INSERT INTO tenants (id, name) VALUES ($1::uuid, 'FAKE flag tenant') ON CONFLICT (id) DO NOTHING`,
      [TENANT_A],
    );
    await pool.query(
      `INSERT INTO schema_migrations (version, description)
       SELECT version, 'throwaway prerequisite marker'
         FROM unnest($1::text[]) AS version
       ON CONFLICT (version) DO NOTHING`,
      [[
        'content-gd1-schema',
        'content-e2-planning',
        'content-e3-generation',
        'content-e4-compliance',
        'content-e5-assets',
        'content-e6-approval',
        'content-e7-channels',
        'content-e8-publish-queue',
        'content-e9-safety-takedown',
        'content-e10-insights-boost',
        'content-e11-ca1-auto',
        'gd3-d1-workflow',
        'gd3-d2-cr-workflow',
        'gd3-d3-k0-function',
        's2-4-schema-rls',
        'gd4-4a-crm-attr',
        'gd4-4b-cpql-rev',
      ]],
    );
  });

  afterAll(async () => {
    runtime?.onModuleDestroy();
    await service?.onModuleDestroy();
    await pool?.end();
  });

  beforeEach(() => {
    process.env.PTT_META_AGENT_DEFAULT_TENANT_ID = TENANT_A;
    roles = ['admin_tenant'];
    ceo = true;
    const config = { databaseUrl: url } as AppConfigService;
    runtime = new FeatureFlagsRuntimeService(config);
    const principals = {
      resolve: async () =>
        principal({
          roles,
          tenantWide: roles.includes('admin_tenant'),
          caps: new Set(ceo ? ['ceo_command:configure'] : ['meta_agent_settings:view']),
        }),
    } as unknown as MetaPrincipalService;
    const staffAuth = {
      me: async () => ({
        caps: ceo ? [{ section: 'ceo_command', action: 'configure' }] : [{ section: 'meta_agent_settings', action: 'view' }],
      }),
      hasCap: (caps: Array<{ section: string; action: string }>, section: string, action: string) =>
        caps.some((cap) => cap.section === section && cap.action === action),
    } as unknown as StaffAuthService;
    service = new FeatureFlagsService(config, principals, staffAuth, runtime);
  });

  afterEach(async () => {
    runtime.onModuleDestroy();
    await service.onModuleDestroy();
    await pool.query(`DELETE FROM feature_flag_audit_log WHERE tenant_id = $1::uuid`, [TENANT_A]).catch(() => undefined);
    await pool.query(`DELETE FROM feature_flag_states WHERE tenant_id = $1::uuid`, [TENANT_A]);
  });

  it('rejects a staff write and a short reason on the real service', async () => {
    roles = ['media_buyer'];
    ceo = false;
    await expect(
      service.write(staff, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', { enabled: true, reason: 'bat thu nghiem' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    roles = ['admin_tenant'];
    ceo = true;
    await expect(
      service.write(staff, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', { enabled: true, reason: 'no' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks enable when a prerequisite flag is off', async () => {
    await expect(
      service.write(staff, 'PTT_META_AGENT_CONTENT_GENERATION_ENABLED', {
        enabled: true,
        reason: 'bat generation',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires typed confirmation for a dangerous flag after prerequisites pass', async () => {
    await pool.query(
      `INSERT INTO feature_flag_states (tenant_id, flag_name, enabled, attestations_json, last_reason)
       VALUES
         ($1::uuid, 'PTT_META_AGENT_EXECUTOR_ENABLED', true, '{}'::jsonb, 'seed executor'),
         ($1::uuid, 'PTT_META_AGENT_CR_APPROVAL_ENABLED', true, '{}'::jsonb, 'seed approval')
       ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET enabled = true`,
      [TENANT_A],
    );
    await pool.query(
      `INSERT INTO feature_flag_states (tenant_id, flag_name, enabled, attestations_json, last_reason)
       VALUES ($1::uuid, 'PTT_META_AGENT_L2_AUTO_ENABLED', false, '{"meta_app_review":{"by":"owner"}}'::jsonb, 'seed attest')
       ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET attestations_json = EXCLUDED.attestations_json`,
      [TENANT_A],
    );
    await expect(
      service.write(staff, 'PTT_META_AGENT_L2_AUTO_ENABLED', { enabled: true, reason: 'bat l2 auto' }),
    ).rejects.toMatchObject({ response: { error: 'typed_confirmation_required' } });
  });

  it('requires cascade confirmation and writes audit when the owner turns a parent off', async () => {
    await service.write(staff, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', {
      enabled: true,
      reason: 'bat planning',
    });
    await pool.query(
      `INSERT INTO feature_flag_states (tenant_id, flag_name, enabled, last_reason)
       VALUES ($1::uuid, 'PTT_META_AGENT_CONTENT_GENERATION_ENABLED', true, 'seed generation')
       ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET enabled = true`,
      [TENANT_A],
    );
    runtime.invalidate(TENANT_A);
    await expect(
      service.write(staff, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', {
        enabled: false,
        reason: 'tat planning',
      }),
    ).rejects.toMatchObject({ response: { error: 'cascade_confirmation_required' } });

    await service.write(staff, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', {
      enabled: false,
      reason: 'tat planning',
      confirm_cascade: true,
    });
    const rows = await pool.query(
      `SELECT flag_name, enabled FROM feature_flag_states
        WHERE tenant_id = $1::uuid AND flag_name = ANY($2::text[])
        ORDER BY flag_name`,
      [TENANT_A, ['PTT_META_AGENT_CONTENT_GENERATION_ENABLED', 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED']],
    );
    expect(rows.rows).toEqual([
      { flag_name: 'PTT_META_AGENT_CONTENT_GENERATION_ENABLED', enabled: false },
      { flag_name: 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', enabled: false },
    ]);
    const audit = await pool.query(
      `SELECT reason FROM feature_flag_audit_log WHERE tenant_id = $1::uuid AND reason = 'tat planning'`,
      [TENANT_A],
    );
    expect(audit.rowCount).toBeGreaterThan(0);
  });

  it('reads K6, open breakers, and maturity days from the real columns', async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meta_kill_switches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL,
        level VARCHAR(2) NOT NULL,
        active BOOLEAN NOT NULL DEFAULT FALSE
      )`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meta_circuit_breakers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL,
        scope VARCHAR(32) NOT NULL,
        breaker_code VARCHAR(8) NOT NULL,
        state VARCHAR(16) NOT NULL
      )`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meta_lead_quality_snapshots (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL,
        client_id UUID NOT NULL,
        lead_id BIGINT NOT NULL,
        captured_at TIMESTAMPTZ NOT NULL
      )`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meta_revenue_attribution (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL,
        client_id UUID NOT NULL,
        lead_id BIGINT NOT NULL,
        revenue_date DATE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    const clientId = '00000000-0000-4000-8000-0000000000c1';
    await pool.query(`DELETE FROM meta_kill_switches WHERE tenant_id = $1::uuid`, [TENANT_A]);
    await pool.query(`DELETE FROM meta_circuit_breakers WHERE tenant_id = $1::uuid`, [TENANT_A]);
    await pool.query(`DELETE FROM meta_lead_quality_snapshots WHERE tenant_id = $1::uuid`, [TENANT_A]);
    await pool.query(`DELETE FROM meta_revenue_attribution WHERE tenant_id = $1::uuid`, [TENANT_A]);
    await pool.query(
      `INSERT INTO meta_kill_switches (tenant_id, level, active) VALUES ($1::uuid, 'K6', true)`,
      [TENANT_A],
    );
    await pool.query(
      `INSERT INTO meta_circuit_breakers (tenant_id, scope, breaker_code, state)
       VALUES ($1::uuid, 'tenant', 'CB-12', 'open')`,
      [TENANT_A],
    );
    await pool.query(
      `INSERT INTO meta_lead_quality_snapshots (tenant_id, client_id, lead_id, captured_at) VALUES
         ($1::uuid, $2::uuid, 1, now() - interval '8 days'),
         ($1::uuid, $2::uuid, 2, now())`,
      [TENANT_A, clientId],
    );
    await pool.query(
      `INSERT INTO meta_revenue_attribution (tenant_id, client_id, lead_id, revenue_date) VALUES
         ($1::uuid, $2::uuid, 1, CURRENT_DATE - 31),
         ($1::uuid, $2::uuid, 2, CURRENT_DATE)`,
      [TENANT_A, clientId],
    );
    const listed = await service.list(staff);
    const safety = listed.safety as { k6_active: boolean; breakers: Array<{ breaker_code: string; state: string }> };
    expect(safety.k6_active).toBe(true);
    expect(safety.breakers).toEqual(expect.arrayContaining([expect.objectContaining({ breaker_code: 'CB-12', state: 'open' })]));
    const publish = (listed.flags as Array<{ name: string; prerequisites: Array<{ id: string; ok: boolean }> }>).find(
      (flag) => flag.name === 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED',
    );
    expect(publish?.prerequisites.find((item) => item.id === 'k6_clear')?.ok).toBe(false);
    const kpi = (listed.flags as Array<{ name: string; prerequisites: Array<{ id: string; ok: boolean }> }>).find(
      (flag) => flag.name === 'PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED',
    );
    expect(kpi?.prerequisites.find((item) => item.id === 'cpql_maturity_7')?.ok).toBe(true);
    expect(kpi?.prerequisites.find((item) => item.id === 'roas_maturity_30')?.ok).toBe(true);
  });

  it('treats an empty pilot env as a block and rejects a dangerous write outside the default tenant', async () => {
    const previous = process.env.PTT_META_CONTENT_PILOT_TARGET_IDS;
    process.env.PTT_META_CONTENT_PILOT_TARGET_IDS = '';
    try {
      const listed = await service.list(staff);
      expect(listed.pilot_target_ids).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.PTT_META_CONTENT_PILOT_TARGET_IDS;
      else process.env.PTT_META_CONTENT_PILOT_TARGET_IDS = previous;
    }

    process.env.PTT_META_AGENT_DEFAULT_TENANT_ID = '00000000-0000-4000-8000-0000000000bb';
    await expect(
      service.write(staffJwt(USER_A, { email: 'owner@example.test' }), 'PTT_META_AGENT_L2_AUTO_ENABLED', {
        enabled: false,
        reason: 'tat l2 auto',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('records actor email and config values on a config update', async () => {
    await service.write(staffJwt(USER_A, { email: 'owner@example.test' }), 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED', {
      reason: 'luu pilot ids',
      config: { pilot_target_ids: ['123'] },
    });
    const audit = await pool.query(
      `SELECT actor_email, action, old_state, new_state
         FROM feature_flag_audit_log
        WHERE tenant_id = $1::uuid AND reason = 'luu pilot ids'`,
      [TENANT_A],
    );
    expect(audit.rows[0].actor_email).toBe('owner@example.test');
    expect(audit.rows[0].action).toBe('config_update');
    expect(audit.rows[0].new_state.config.pilot_target_ids).toEqual(['123']);
    const history = await service.audit(staff);
    expect((history.items as Array<{ actor_email: string | null }>)[0].actor_email).toBe('owner@example.test');
  });

  it('refuses a parent turn-off that would cascade a default-tenant flag on another tenant', async () => {
    await pool.query(
      `INSERT INTO feature_flag_states (tenant_id, flag_name, enabled, last_reason) VALUES
         ($1::uuid, 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED', true, 'seed publish'),
         ($1::uuid, 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED', true, 'seed publish real')
       ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET enabled = true`,
      [TENANT_A],
    );
    runtime.invalidate(TENANT_A);
    process.env.PTT_META_AGENT_DEFAULT_TENANT_ID = '00000000-0000-4000-8000-0000000000bb';
    await expect(
      service.write(staff, 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED', {
        enabled: false,
        reason: 'tat publish',
        confirm_cascade: true,
      }),
    ).rejects.toMatchObject({ response: { error: 'feature_flags_default_tenant_required' } });
    const rows = await pool.query(
      `SELECT flag_name, enabled FROM feature_flag_states
        WHERE tenant_id = $1::uuid AND flag_name = ANY($2::text[])
        ORDER BY flag_name`,
      [TENANT_A, ['PTT_META_AGENT_CONTENT_PUBLISH_ENABLED', 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED']],
    );
    expect(rows.rows).toEqual([
      { flag_name: 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED', enabled: true },
      { flag_name: 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED', enabled: true },
    ]);
  });

  it('prefers the tenant scope row when loading flag state', async () => {
    await pool.query(
      `INSERT INTO feature_flag_states (tenant_id, flag_name, scope, enabled, config_json, last_reason) VALUES
         ($1::uuid, 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED', 'platform', true, '{"pilot_target_ids":["111"]}'::jsonb, 'platform row'),
         ($1::uuid, 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED', 'tenant', false, '{"pilot_target_ids":["222"]}'::jsonb, 'tenant row')
       ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET
         enabled = EXCLUDED.enabled, config_json = EXCLUDED.config_json`,
      [TENANT_A],
    );
    const listed = await service.list(staff);
    expect(listed.pilot_target_ids).toEqual(['222']);
  });
});

describe('LLM key prerequisite with a fake database', () => {
  const staff = staffJwt(USER_A);
  const LLM = 'PTT_META_AGENT_LLM_ENABLED';
  const PLANNING = 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED';
  const GENERATION = 'PTT_META_AGENT_CONTENT_GENERATION_ENABLED';
  const LIVE = 'PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED';
  const ASSETS = 'PTT_META_AGENT_ASSET_GENERATION_ENABLED';
  const SHARED = [LLM, GENERATION, LIVE];
  const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY'];
  const PARENTS: Record<string, string[]> = {
    [LLM]: [],
    [GENERATION]: [LLM, PLANNING],
    [LIVE]: [LLM, PLANNING, GENERATION],
  };
  const MIGRATIONS = [
    'content-gd1-schema',
    'content-e2-planning',
    'content-e3-generation',
    'content-e4-compliance',
    'content-e5-assets',
    'content-e6-approval',
    'content-e7-channels',
    'content-e8-publish-queue',
    'content-e9-safety-takedown',
    'content-e10-insights-boost',
    'content-e11-ca1-auto',
  ];
  const ASSET_ENV = 'PTT_META_ASSET_PROVIDERS_FILE';
  const MANAGED_ENV = [...KEYS, ASSET_ENV, ...ALL_META_FLAGS];
  const saved = new Map<string, string | undefined>();
  let restoreNetwork: () => void;
  let states: Map<string, boolean>;
  let migrations: string[];
  let runtime: FeatureFlagsRuntimeService;
  let service: FeatureFlagsService;

  const result = (rows: unknown[]) => ({ rows, rowCount: rows.length });
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM schema_migrations')) return result(migrations.map((version) => ({ version })));
    if (sql.includes('to_regclass') || sql.includes('to_regprocedure')) {
      return result([{ ok: sql.includes('feature_flag_states') }]);
    }
    if (sql.includes('INSERT INTO feature_flag_states')) {
      states.set(String(params[1]), Boolean(params[2]));
      return result([]);
    }
    if (sql.includes('FROM feature_flag_states')) {
      return result(
        [...states].map(([flag_name, enabled]) => ({ flag_name, enabled, config_json: {}, attestations_json: {} })),
      );
    }
    return result([]);
  };
  const fakePool = { query, connect: async () => ({ query, release: () => undefined }), end: async () => undefined };

  const seed = (names: string[]) => {
    names.forEach((name) => states.set(name, true));
    runtime.invalidate(TENANT_A);
  };
  const enable = (name: string) => service.write(staff, name, { enabled: true, reason: 'bat thu nghiem' });
  const expectBlocked = async (name: string, id: string) => {
    await expect(enable(name)).rejects.toMatchObject({
      response: { error: 'prerequisites_failed', checks: [expect.objectContaining({ id, ok: false })] },
    });
    expect(states.get(name)).toBeUndefined();
  };

  beforeAll(() => {
    restoreNetwork = installNodeHttpGuard();
    for (const name of MANAGED_ENV) saved.set(name, process.env[name]);
  });

  afterAll(() => {
    restoreNetwork();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    for (const name of MANAGED_ENV) delete process.env[name];
    states = new Map();
    migrations = [...MIGRATIONS];
    const config = { databaseUrl: '' } as AppConfigService;
    runtime = new FeatureFlagsRuntimeService(config);
    const principals = {
      resolve: async () => principal({ roles: ['admin_tenant'], tenantWide: true }),
    } as unknown as MetaPrincipalService;
    const staffAuth = {
      me: async () => ({ caps: [{ section: 'ceo_command', action: 'configure' }] }),
      hasCap: () => true,
    } as unknown as StaffAuthService;
    service = new FeatureFlagsService(config, principals, staffAuth, runtime);
    Object.assign(runtime, { pool: fakePool });
    Object.assign(service, { pool: fakePool, langsCache: { at: Date.now(), langs: new Set<string>() } });
  });

  afterEach(() => {
    runtime.onModuleDestroy();
    service.onModuleDestroy();
  });

  it.each(KEYS)('enables the three shared flags with only %s and every provider flag off', async (key) => {
    process.env[key] = '  fake-test-key  ';
    seed([PLANNING]);
    for (const name of SHARED) {
      await enable(name);
      expect(states.get(name)).toBe(true);
    }
    for (const name of Object.keys(LLM_PROVIDER_KEYS)) expect(states.get(name)).toBeUndefined();
  });

  it.each(SHARED)('blocks %s when no key is set', async (name) => {
    seed(PARENTS[name]);
    await expectBlocked(name, 'secret:llm');
  });

  it.each(SHARED)('blocks %s when every key is empty or whitespace', async (name) => {
    seed(PARENTS[name]);
    for (const key of KEYS) process.env[key] = '';
    await expectBlocked(name, 'secret:llm');
    for (const key of KEYS) process.env[key] = ' \t\n';
    await expectBlocked(name, 'secret:llm');
  });

  it('still requires the parent flags and migrations when a key is set', async () => {
    process.env.OPENAI_API_KEY = 'fake-test-key';
    seed([PLANNING]);
    await expectBlocked(GENERATION, `flag:${LLM}`);
    seed([LLM]);
    migrations = MIGRATIONS.filter((version) => version !== 'content-e3-generation');
    await expectBlocked(GENERATION, 'migration:content-e3-generation');
  });

  it.each(Object.entries(LLM_PROVIDER_KEYS))('%s still needs %s and the LLM flag', async (name, key) => {
    for (const other of KEYS) if (other !== key) process.env[other] = 'fake-test-key';
    seed([LLM]);
    await expectBlocked(name, `secret:${key}`);
    process.env[key] = 'fake-test-key';
    states.clear();
    runtime.invalidate(TENANT_A);
    await expectBlocked(name, `flag:${LLM}`);
    seed([LLM]);
    await enable(name);
    expect(states.get(name)).toBe(true);
  });

  it('checks the asset provider config instead of an LLM key for asset generation', async () => {
    const others = ALL_META_FLAGS.filter(
      (name) =>
        (name.includes('GENERATION') || name.includes('LLM_')) && !LLM_PROVIDER_KEYS[name] && !SHARED.includes(name),
    );
    expect(others).toEqual([ASSETS]);
    const checks = async () => {
      const listed = (await service.list(staff)) as {
        flags: Array<{ name: string; prerequisites: Array<{ id: string; ok: boolean; blocking: boolean }> }>;
      };
      return listed.flags.find((flag) => flag.name === ASSETS)?.prerequisites ?? [];
    };
    const assetCheck = async () => (await checks()).find((item) => item.id === `config:${ASSET_ENV}`);

    for (const key of KEYS) process.env[key] = 'fake-test-key';
    expect((await checks()).map((item) => item.id)).not.toContain('secret:llm');
    expect(await assetCheck()).toMatchObject({ ok: false, blocking: true });
    process.env[ASSET_ENV] = '   ';
    expect((await assetCheck())?.ok).toBe(false);
    await expect(enable(ASSETS)).rejects.toMatchObject({
      response: { checks: expect.arrayContaining([expect.objectContaining({ id: `config:${ASSET_ENV}` })]) },
    });

    for (const key of KEYS) delete process.env[key];
    process.env[ASSET_ENV] = ' /fake/asset-providers.json ';
    expect((await assetCheck())?.ok).toBe(true);
    expect(JSON.stringify(await checks())).not.toContain('/fake/asset-providers.json');
    expect((await checks()).map((item) => item.id)).toEqual(
      expect.arrayContaining(['storage_dir', 'public_media_https']),
    );
  });
});
