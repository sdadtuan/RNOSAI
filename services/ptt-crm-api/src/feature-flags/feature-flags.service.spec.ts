import { ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { staffJwt, principal, TENANT_A, USER_A } from '../meta-agent/meta-agent-testkit-spec';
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
       VALUES ('s2-4-schema-rls', 'throwaway prerequisite marker')
       ON CONFLICT (version) DO NOTHING`,
    );
  });

  afterAll(async () => {
    runtime?.onModuleDestroy();
    await service?.onModuleDestroy();
    await pool?.end();
  });

  beforeEach(() => {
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
});
