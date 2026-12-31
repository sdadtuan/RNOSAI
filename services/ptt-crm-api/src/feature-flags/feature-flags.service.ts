import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  OnModuleDestroy,
} from '@nestjs/common';
import { spawnSync } from 'child_process';
import { existsSync, statSync } from 'fs';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { MetaPrincipal, MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import {
  ALL_META_FLAGS,
  DANGEROUS_FLAGS,
  FLAG_DEPENDS_ON,
  FLAG_LABELS,
  SYSTEM_FLAG_GROUPS,
  flagsDependingOn,
  normalizePilotTargetIds,
} from './feature-flag-catalog';
import { envFlagDecision } from './feature-flag-overlay';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';

const CONTENT_MIGRATIONS = [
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

export type FlagWriteBody = {
  enabled?: boolean;
  reason?: string;
  typed_confirmation?: string;
  confirm_cascade?: boolean;
  config?: Record<string, unknown>;
  attestation?: { key?: string; note?: string };
};

@Injectable()
export class FeatureFlagsService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
    private readonly staffAuth: StaffAuthService,
    private readonly runtime: FeatureFlagsRuntimeService,
  ) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private async withTenant<T>(tenantId: string, fn: (client: { query: Pool['query'] }) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async access(staff: StaffJwtPayload | undefined): Promise<{
    principal: MetaPrincipal;
    canWrite: boolean;
    canRead: boolean;
  }> {
    const principal = await this.principals.resolve(staff);
    const me = staff ? await this.staffAuth.me(staff) : { caps: [] as Array<{ section: string; action: string }> };
    const ceoConfigure = this.staffAuth.hasCap(me.caps ?? [], 'ceo_command', 'configure');
    const canWrite = principal.roles.includes('admin_tenant') && ceoConfigure;
    const canRead =
      principal.roles.includes('admin_tenant') || principal.caps.has('meta_agent_settings:view') || canWrite;
    if (!canRead) throw new ForbiddenException({ error: 'feature_flags_forbidden' });
    return { principal, canWrite, canRead };
  }

  async effective(staff: StaffJwtPayload | undefined): Promise<Record<string, unknown>> {
    const principal = await this.principals.resolve(staff);
    await this.runtime.primeTenant(principal.tenantId);
    const flags: Record<string, { enabled: boolean; source: string }> = {};
    this.runtime.runWithTenant(principal.tenantId, () => {
      for (const name of ALL_META_FLAGS) flags[name] = this.runtime.effectiveSync(name);
    });
    return { tenant_id: principal.tenantId, flags };
  }

  async list(staff: StaffJwtPayload | undefined): Promise<Record<string, unknown>> {
    const { principal, canWrite } = await this.access(staff);
    await this.runtime.primeTenant(principal.tenantId);
    const rows = await this.loadStates(principal.tenantId);
    const safety = await this.safety(principal.tenantId);
    const flags = [];
    for (const name of ALL_META_FLAGS) {
      const effective = this.runtime.runWithTenant(principal.tenantId, () => this.runtime.effectiveSync(name));
      const state = rows.get(name);
      const checks = await this.prerequisites(principal.tenantId, name, rows, safety);
      flags.push({
        name,
        label: FLAG_LABELS[name] ?? name,
        enabled: effective.enabled,
        source: effective.source,
        dangerous: DANGEROUS_FLAGS.has(name),
        depends_on: FLAG_DEPENDS_ON[name] ?? [],
        dependents: flagsDependingOn(name),
        prerequisites: checks,
        last_reason: state?.last_reason ?? null,
        updated_by: state?.updated_by ?? null,
        updated_at: state?.updated_at ?? null,
        config: this.publicConfig(state?.config_json),
        restart_required: null,
      });
    }
    return {
      can_write: canWrite,
      safety,
      flags,
      system_flags: this.systemFlags(),
      pilot_target_ids: this.pilotIds(rows),
    };
  }

  async audit(staff: StaffJwtPayload | undefined, flagName?: string): Promise<Record<string, unknown>> {
    const { principal } = await this.access(staff);
    const rows = await this.withTenant(principal.tenantId, async (client) => {
      const result = flagName
        ? await client.query(
            `SELECT id, flag_name, action, old_state, new_state, actor_user_id, reason, typed_confirmation, created_at
             FROM feature_flag_audit_log WHERE tenant_id = $1::uuid AND flag_name = $2
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, flagName],
          )
        : await client.query(
            `SELECT id, flag_name, action, old_state, new_state, actor_user_id, reason, typed_confirmation, created_at
             FROM feature_flag_audit_log WHERE tenant_id = $1::uuid
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId],
          );
      return result.rows;
    });
    return { items: rows };
  }

  async write(staff: StaffJwtPayload | undefined, flagName: string, body: FlagWriteBody): Promise<Record<string, unknown>> {
    const { principal, canWrite } = await this.access(staff);
    if (!canWrite) throw new ForbiddenException({ error: 'feature_flags_write_forbidden' });
    if (!ALL_META_FLAGS.includes(flagName)) throw new BadRequestException({ error: 'unknown_flag' });
    const reason = String(body.reason ?? '').trim();
    if (reason.length < 5) throw new BadRequestException({ error: 'reason_required' });
    if (body.config && Object.prototype.hasOwnProperty.call(body.config, 'pilot_target_ids')) {
      try {
        body.config = { ...body.config, pilot_target_ids: normalizePilotTargetIds(body.config.pilot_target_ids) };
      } catch {
        throw new BadRequestException({ error: 'pilot_target_ids_invalid' });
      }
    }

    const decision = envFlagDecision(process.env[flagName]);
    if (decision === 'locked_off' && body.enabled === true) {
      throw new ConflictException({ error: 'env_locked_off' });
    }
    if (decision === 'on' && body.enabled === false) {
      throw new ConflictException({ error: 'env_override', hint: 'Bỏ biến env trước khi tắt từ UI' });
    }

    await this.runtime.primeTenant(principal.tenantId);
    const rows = await this.loadStates(principal.tenantId);
    const safety = await this.safety(principal.tenantId);
    const turningOn = body.enabled === true;
    const turningOff = body.enabled === false;

    if (turningOn) {
      const checks = await this.prerequisites(principal.tenantId, flagName, rows, safety);
      const failed = checks.filter((item) => item.blocking && !item.ok);
      if (failed.length) throw new ConflictException({ error: 'prerequisites_failed', checks: failed });
      if (DANGEROUS_FLAGS.has(flagName) && String(body.typed_confirmation ?? '') !== flagName) {
        throw new BadRequestException({ error: 'typed_confirmation_required' });
      }
    }

    const cascade: string[] = [];
    if (turningOff) {
      for (const dep of flagsDependingOn(flagName)) {
        const on = this.runtime.runWithTenant(principal.tenantId, () => this.runtime.effectiveSync(dep).enabled);
        if (on) cascade.push(dep);
      }
      if (cascade.length && !body.confirm_cascade) {
        throw new ConflictException({ error: 'cascade_confirmation_required', dependents: cascade });
      }
    }

    const actor = staff?.sub ? String(staff.sub) : principal.userId;
    await this.withTenant(principal.tenantId, async (client) => {
      const names = turningOff ? [flagName, ...cascade] : [flagName];
      for (const name of names) {
        const previous = rows.get(name);
        const nextEnabled = name === flagName ? Boolean(body.enabled ?? previous?.enabled) : false;
        const config = { ...(previous?.config_json ?? {}), ...(name === flagName ? body.config ?? {} : {}) };
        const attestations = { ...(previous?.attestations_json ?? {}) };
        if (name === flagName && body.attestation?.key) {
          attestations[body.attestation.key] = {
            by: actor,
            at: new Date().toISOString(),
            note: String(body.attestation.note ?? '').slice(0, 500),
          };
        }
        await client.query(
          `INSERT INTO feature_flag_states
             (tenant_id, flag_name, scope, enabled, config_json, attestations_json, updated_by, updated_at, last_reason)
           VALUES ($1::uuid, $2, 'tenant', $3, $4::jsonb, $5::jsonb, $6, now(), $7)
           ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET
             enabled = EXCLUDED.enabled,
             config_json = EXCLUDED.config_json,
             attestations_json = EXCLUDED.attestations_json,
             updated_by = EXCLUDED.updated_by,
             updated_at = now(),
             last_reason = EXCLUDED.last_reason`,
          [principal.tenantId, name, nextEnabled, JSON.stringify(config), JSON.stringify(attestations), actor, reason],
        );
        await client.query(
          `INSERT INTO feature_flag_audit_log
             (tenant_id, flag_name, action, old_state, new_state, actor_user_id, reason, typed_confirmation, prerequisites_snapshot)
           VALUES ($1::uuid, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9::jsonb)`,
          [
            principal.tenantId,
            name,
            body.attestation?.key ? 'attestation' : body.config ? 'config_update' : 'toggle',
            JSON.stringify({ enabled: previous?.enabled ?? false }),
            JSON.stringify({ enabled: nextEnabled }),
            actor,
            reason,
            body.typed_confirmation ?? null,
            JSON.stringify({ cascade }),
          ],
        );
      }
    });
    this.runtime.invalidate(principal.tenantId);
    return this.list(staff);
  }

  private publicConfig(config: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!config) return {};
    const out: Record<string, unknown> = {};
    if (Array.isArray(config.pilot_target_ids)) out.pilot_target_ids = config.pilot_target_ids;
    if (typeof config.public_media_base_url === 'string') out.public_media_base_url = config.public_media_base_url;
    if (typeof config.qc12_owner_id === 'string') out.qc12_owner_id = config.qc12_owner_id;
    return out;
  }

  private pilotIds(rows: Map<string, StateRow>): string[] {
    const envRaw = process.env.PTT_META_CONTENT_PILOT_TARGET_IDS;
    if (typeof envRaw === 'string' && envRaw.trim()) {
      return envRaw.split(',').map((item) => item.trim()).filter(Boolean);
    }
    const stored = rows.get('PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED')?.config_json?.pilot_target_ids;
    return Array.isArray(stored) ? stored.map((item) => String(item)) : [];
  }

  private systemFlags(): Array<Record<string, unknown>> {
    return SYSTEM_FLAG_GROUPS.map((group) => ({
      group: group.group,
      flags: group.names.map((name) => ({
        name,
        enabled: ['1', 'true', 'yes', 'on'].includes((process.env[name] ?? '').trim().toLowerCase()),
        read_only: true,
      })),
    }));
  }

  private async loadStates(tenantId: string): Promise<Map<string, StateRow>> {
    try {
      return await this.withTenant(tenantId, async (client) => {
        const exists = await client.query(`SELECT to_regclass('public.feature_flag_states') IS NOT NULL AS ok`);
        if (!exists.rows[0]?.ok) return new Map();
        const result = await client.query(
          `SELECT flag_name, enabled, config_json, attestations_json, updated_by, updated_at, last_reason
           FROM feature_flag_states WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
        return new Map((result.rows as StateRow[]).map((row) => [row.flag_name, row]));
      });
    } catch {
      return new Map();
    }
  }

  private async safety(tenantId: string): Promise<Record<string, unknown>> {
    const k0Env = ['1', 'true', 'yes', 'on'].includes((process.env.PTT_META_AGENT_KILL_K0 ?? '').trim().toLowerCase());
    let k0Db = false;
    let k6 = false;
    let breakers: unknown[] = [];
    try {
      await this.withTenant(tenantId, async (client) => {
        const k0 = await client.query(`SELECT public.ptt_meta_k0_active() AS active`).catch(() => ({ rows: [{ active: false }] }));
        k0Db = Boolean(k0.rows[0]?.active);
        const k6row = await client
          .query(
            `SELECT 1 FROM meta_kill_switches WHERE tenant_id = $1::uuid AND switch_code = 'K6' AND active IS TRUE LIMIT 1`,
            [tenantId],
          )
          .catch(() => ({ rows: [] }));
        k6 = (k6row.rows as unknown[]).length > 0;
        const br = await client
          .query(
            `SELECT breaker_code, scope, active FROM meta_circuit_breakers
             WHERE tenant_id = $1::uuid AND active IS TRUE`,
            [tenantId],
          )
          .catch(() => ({ rows: [] }));
        breakers = br.rows;
      });
    } catch {
      k0Db = true;
    }
    return { k0_env: k0Env, k0_db: k0Db, k0_active: k0Env || k0Db, k6_active: k6, breakers };
  }

  private tesseractLangs(): Set<string> {
    try {
      const result = spawnSync('tesseract', ['--list-langs'], { timeout: 2000, encoding: 'utf8', shell: false });
      const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      return new Set(
        text
          .split(/\s+/)
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean),
      );
    } catch {
      return new Set();
    }
  }

  private async prerequisites(
    tenantId: string,
    flagName: string,
    rows: Map<string, StateRow>,
    safety: Record<string, unknown>,
  ): Promise<Array<{ id: string; ok: boolean; blocking: boolean; hint: string }>> {
    const checks: Array<{ id: string; ok: boolean; blocking: boolean; hint: string }> = [];
    const on = (name: string) =>
      this.runtime.runWithTenant(tenantId, () => this.runtime.effectiveSync(name).enabled);
    for (const dep of FLAG_DEPENDS_ON[flagName] ?? []) {
      checks.push({ id: `flag:${dep}`, ok: on(dep), blocking: true, hint: `Bật ${dep} trước` });
    }
    const versions = await this.migrationSet();
    const needed = flagName.includes('CONTENT_') || flagName.includes('ASSET_')
      ? CONTENT_MIGRATIONS
      : flagName.includes('CRM_')
        ? ['gd4-4a-crm-attr', 'gd4-4b-cpql-rev']
        : flagName.includes('GD3_') || flagName.includes('L2_') || flagName.includes('L3_')
          ? ['gd3-d1-workflow', 'gd3-d2-cr-workflow', 'gd3-d3-k0-function', 's2-4-schema-rls']
          : [];
    for (const version of needed) {
      checks.push({ id: `migration:${version}`, ok: versions.has(version), blocking: true, hint: `Áp ${version}` });
    }
    if (flagName.includes('GENERATION') || flagName.includes('LLM_')) {
      checks.push({
        id: 'secret:llm',
        ok: Boolean((process.env.ANTHROPIC_API_KEY ?? '').trim()),
        blocking: true,
        hint: 'LLM key chưa có',
      });
    }
    if (flagName.includes('CHANNEL_CONNECT') || flagName.includes('PUBLISH_REAL') || flagName.includes('REAL_WRITE')) {
      checks.push({
        id: 'secret:vault_key',
        ok: Boolean((process.env.PTT_TOKEN_VAULT_KEY ?? '').trim()),
        blocking: true,
        hint: 'Khóa vault chưa có',
      });
      checks.push({
        id: 'secret:page_token',
        ok: await this.tokenPresent(tenantId),
        blocking: true,
        hint: 'Chưa có token Page/IG',
      });
    }
    if (flagName.includes('IMAGE_CHECK_REAL')) {
      const langs = this.tesseractLangs();
      checks.push({
        id: 'tesseract_vie_eng',
        ok: langs.has('vie') && langs.has('eng'),
        blocking: true,
        hint: 'Cần tesseract vie+eng',
      });
    }
    const storage = (process.env.PTT_META_ASSET_STORAGE_DIR ?? '').trim();
    const media = String(rows.get(flagName)?.config_json?.public_media_base_url ?? '');
    if (flagName.includes('ASSET_') || flagName.includes('PUBLISH_REAL') || flagName.includes('IMAGE_CHECK')) {
      checks.push({
        id: 'storage_dir',
        ok: Boolean(storage) && existsSync(storage) && statSync(storage).isDirectory(),
        blocking: true,
        hint: 'Thư mục lưu asset chưa hợp lệ',
      });
      checks.push({
        id: 'public_media_https',
        ok: media.startsWith('https://'),
        blocking: true,
        hint: 'Cần public_media_base_url https://',
      });
    }
    if (flagName.includes('PUBLISH_REAL')) {
      checks.push({
        id: 'pilot_target_ids',
        ok: this.pilotIds(rows).length > 0,
        blocking: true,
        hint: 'PILOT_TARGET_IDS rỗng chặn tất cả',
      });
      const owner = String(rows.get(flagName)?.config_json?.qc12_owner_id ?? '').trim();
      checks.push({ id: 'qc12_owner', ok: owner.length > 0, blocking: true, hint: 'Khai báo qc12_owner_id' });
    }
    if (flagName.includes('REAL_WRITE')) {
      const accounts = (process.env.PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS ?? '').trim();
      checks.push({
        id: 'write_pilot_accounts',
        ok: accounts.length > 0,
        blocking: true,
        hint: 'Khai báo tài khoản pilot ghi chiến dịch',
      });
    }
    if (flagName.includes('CRM_KPI_RECOMMEND')) {
      const maturity = await this.maturityDays(tenantId);
      checks.push({ id: 'cpql_maturity_7', ok: maturity.cpql >= 7, blocking: true, hint: 'Cần 7 ngày CPQL' });
      checks.push({ id: 'roas_maturity_30', ok: maturity.roas >= 30, blocking: true, hint: 'Cần 30 ngày ROAS' });
    }
    if (flagName.includes('PUBLISH') || flagName.includes('REAL_WRITE') || flagName.includes('CA1_AUTO')) {
      checks.push({ id: 'k0_clear', ok: !safety.k0_active, blocking: true, hint: 'K0 đang chặn' });
    }
    if (flagName.includes('PUBLISH')) {
      checks.push({ id: 'k6_clear', ok: !safety.k6_active, blocking: true, hint: 'K6 đang chặn' });
    }
    if (DANGEROUS_FLAGS.has(flagName)) {
      const attested = Boolean(rows.get(flagName)?.attestations_json?.meta_app_review);
      checks.push({
        id: 'attestation:meta_app_review',
        ok: attested,
        blocking: true,
        hint: 'Owner cần xác nhận thủ công',
      });
    }
    return checks;
  }

  private async migrationSet(): Promise<Set<string>> {
    try {
      const result = await this.db.query(`SELECT version FROM schema_migrations`);
      return new Set((result.rows as Array<{ version: string }>).map((row) => row.version));
    } catch {
      return new Set();
    }
  }

  private async tokenPresent(tenantId: string): Promise<boolean> {
    try {
      return await this.withTenant(tenantId, async (client) => {
        const page = await client
          .query(
            `SELECT 1 FROM publish_targets WHERE tenant_id = $1::uuid AND page_token_encrypted IS NOT NULL LIMIT 1`,
            [tenantId],
          )
          .catch(() => ({ rowCount: 0 }));
        const conn = await client
          .query(
            `SELECT 1 FROM meta_connections WHERE tenant_id = $1::uuid AND token_encrypted IS NOT NULL LIMIT 1`,
            [tenantId],
          )
          .catch(() => ({ rowCount: 0 }));
        return (page.rowCount ?? 0) > 0 || (conn.rowCount ?? 0) > 0;
      });
    } catch {
      return false;
    }
  }

  private async maturityDays(tenantId: string): Promise<{ cpql: number; roas: number }> {
    try {
      return await this.withTenant(tenantId, async (client) => {
        const cpql = await client
          .query(
            `SELECT COALESCE(EXTRACT(DAY FROM (max(created_at) - min(created_at))), 0) AS days
             FROM meta_lead_quality_snapshots WHERE tenant_id = $1::uuid`,
            [tenantId],
          )
          .catch(() => ({ rows: [{ days: 0 }] }));
        const roas = await client
          .query(
            `SELECT COALESCE(EXTRACT(DAY FROM (max(created_at) - min(created_at))), 0) AS days
             FROM meta_revenue_attribution WHERE tenant_id = $1::uuid`,
            [tenantId],
          )
          .catch(() => ({ rows: [{ days: 0 }] }));
        return { cpql: Number(cpql.rows[0]?.days ?? 0), roas: Number(roas.rows[0]?.days ?? 0) };
      });
    } catch {
      return { cpql: 0, roas: 0 };
    }
  }
}

type StateRow = {
  flag_name: string;
  enabled: boolean;
  config_json: Record<string, unknown>;
  attestations_json: Record<string, unknown>;
  updated_by: string | null;
  updated_at: string | null;
  last_reason: string | null;
};
