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
  ANY_LLM_KEY_FLAGS,
  ASSET_GENERATION_FLAG,
  ASSET_PROVIDERS_ENV,
  DANGEROUS_FLAGS,
  LLM_PROVIDER_KEYS,
  DEFAULT_TENANT_WRITE_FLAGS,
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

type PrereqContext = {
  versions: Set<string>;
  token: boolean;
  langs: Set<string>;
  maturity: { cpql: number; roas: number };
};

@Injectable()
export class FeatureFlagsService implements OnModuleDestroy {
  private pool: Pool | null = null;
  private langsCache: { at: number; langs: Set<string> } | null = null;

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
    const context = await this.prerequisiteContext(principal.tenantId, rows);
    const flags = [];
    for (const name of ALL_META_FLAGS) {
      const effective = this.runtime.runWithTenant(principal.tenantId, () => this.runtime.effectiveSync(name));
      const state = rows.get(name);
      const checks = this.prerequisites(principal.tenantId, name, rows, safety, context);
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
            `SELECT id, flag_name, action, old_state, new_state, actor_user_id, actor_email, reason, typed_confirmation, created_at
             FROM feature_flag_audit_log WHERE tenant_id = $1::uuid AND flag_name = $2
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, flagName],
          )
        : await client.query(
            `SELECT id, flag_name, action, old_state, new_state, actor_user_id, actor_email, reason, typed_confirmation, created_at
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
    const defaultTenant = (process.env.PTT_META_AGENT_DEFAULT_TENANT_ID ?? '').trim();
    const requireDefaultTenant = () => {
      if (!defaultTenant || defaultTenant !== principal.tenantId) {
        throw new ForbiddenException({ error: 'feature_flags_default_tenant_required' });
      }
    };
    if (DEFAULT_TENANT_WRITE_FLAGS.has(flagName)) requireDefaultTenant();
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
    const context = await this.prerequisiteContext(principal.tenantId, rows);
    const turningOn = body.enabled === true;
    const turningOff = body.enabled === false;

    if (turningOn) {
      const checks = this.prerequisites(principal.tenantId, flagName, rows, safety, context);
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
      if (cascade.some((name) => DEFAULT_TENANT_WRITE_FLAGS.has(name))) requireDefaultTenant();
      if (cascade.length && !body.confirm_cascade) {
        throw new ConflictException({ error: 'cascade_confirmation_required', dependents: cascade });
      }
    }

    const actor = staff?.sub ? String(staff.sub) : principal.userId;
    const actorEmail = staff?.email ? String(staff.email) : null;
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
        const action = body.attestation?.key ? 'attestation' : body.config ? 'config_update' : 'toggle';
        const oldState: Record<string, unknown> = { enabled: previous?.enabled ?? false };
        const newState: Record<string, unknown> = { enabled: nextEnabled };
        if (action !== 'toggle') {
          oldState.config = this.publicConfig(previous?.config_json);
          oldState.attestations = previous?.attestations_json ?? {};
          newState.config = this.publicConfig(config);
          newState.attestations = attestations;
        }
        await client.query(
          `INSERT INTO feature_flag_audit_log
             (tenant_id, flag_name, action, old_state, new_state, actor_user_id, actor_email, reason, typed_confirmation, prerequisites_snapshot)
           VALUES ($1::uuid, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10::jsonb)`,
          [
            principal.tenantId,
            name,
            action,
            JSON.stringify(oldState),
            JSON.stringify(newState),
            actor,
            actorEmail,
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
    if (Object.prototype.hasOwnProperty.call(process.env, 'PTT_META_CONTENT_PILOT_TARGET_IDS')) {
      const envRaw = process.env.PTT_META_CONTENT_PILOT_TARGET_IDS ?? '';
      if (!envRaw.trim()) return [];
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
          `SELECT DISTINCT ON (flag_name) flag_name, enabled, config_json, attestations_json, updated_by, updated_at, last_reason
           FROM feature_flag_states WHERE tenant_id = $1::uuid
           ORDER BY flag_name, CASE scope WHEN 'tenant' THEN 0 ELSE 1 END`,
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
    let k0Db = true;
    let k6 = false;
    let breakers: unknown[] = [];
    try {
      k0Db = await this.withTenant(tenantId, async (client) => {
        const fn = await client.query(`SELECT to_regprocedure('public.ptt_meta_k0_active()') IS NOT NULL AS ok`);
        if (!fn.rows[0]?.ok) return true;
        const k0 = await client.query(`SELECT public.ptt_meta_k0_active() AS active`);
        return Boolean(k0.rows[0]?.active);
      });
    } catch {
      k0Db = true;
    }
    try {
      const safetyRows = await this.withTenant(tenantId, async (client) => {
        const switches = await client.query(`SELECT to_regclass('public.meta_kill_switches') IS NOT NULL AS ok`);
        let k6On = false;
        if (switches.rows[0]?.ok) {
          const k6row = await client.query(
            `SELECT 1 FROM meta_kill_switches WHERE tenant_id = $1::uuid AND level = 'K6' AND active IS TRUE LIMIT 1`,
            [tenantId],
          );
          k6On = (k6row.rows as unknown[]).length > 0;
        }
        const breakerTable = await client.query(`SELECT to_regclass('public.meta_circuit_breakers') IS NOT NULL AS ok`);
        let open: unknown[] = [];
        if (breakerTable.rows[0]?.ok) {
          const br = await client.query(
            `SELECT breaker_code, scope, state FROM meta_circuit_breakers
             WHERE tenant_id = $1::uuid AND state = 'open'`,
            [tenantId],
          );
          open = br.rows;
        }
        return { k6On, open };
      });
      k6 = safetyRows.k6On;
      breakers = safetyRows.open;
    } catch {
      k6 = true;
      breakers = [];
    }
    return { k0_env: k0Env, k0_db: k0Db, k0_active: k0Env || k0Db, k6_active: k6, breakers };
  }

  private tesseractLangs(): Set<string> {
    if (this.langsCache && Date.now() - this.langsCache.at < 300_000) return this.langsCache.langs;
    try {
      const result = spawnSync('tesseract', ['--list-langs'], { timeout: 2000, encoding: 'utf8', shell: false });
      const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      const langs = new Set(
        text
          .split(/\s+/)
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean),
      );
      this.langsCache = { at: Date.now(), langs };
      return langs;
    } catch {
      const langs = new Set<string>();
      this.langsCache = { at: Date.now(), langs };
      return langs;
    }
  }

  private async prerequisiteContext(tenantId: string, rows: Map<string, StateRow>): Promise<PrereqContext> {
    void rows;
    return {
      versions: await this.migrationSet(),
      token: await this.tokenPresent(tenantId),
      langs: this.tesseractLangs(),
      maturity: await this.maturityDays(tenantId),
    };
  }

  private prerequisites(
    tenantId: string,
    flagName: string,
    rows: Map<string, StateRow>,
    safety: Record<string, unknown>,
    context: PrereqContext,
  ): Array<{ id: string; ok: boolean; blocking: boolean; hint: string }> {
    const checks: Array<{ id: string; ok: boolean; blocking: boolean; hint: string }> = [];
    const on = (name: string) =>
      this.runtime.runWithTenant(tenantId, () => this.runtime.effectiveSync(name).enabled);
    for (const dep of FLAG_DEPENDS_ON[flagName] ?? []) {
      checks.push({ id: `flag:${dep}`, ok: on(dep), blocking: true, hint: `Bật ${dep} trước` });
    }
    const versions = context.versions;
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
    const providerKey = LLM_PROVIDER_KEYS[flagName];
    if (providerKey) {
      checks.push({
        id: `secret:${providerKey}`,
        ok: Boolean((process.env[providerKey] ?? '').trim()),
        blocking: true,
        hint: `${providerKey} chưa có`,
      });
    } else if (flagName === ASSET_GENERATION_FLAG) {
      checks.push({
        id: `config:${ASSET_PROVIDERS_ENV}`,
        ok: Boolean((process.env[ASSET_PROVIDERS_ENV] ?? '').trim()),
        blocking: true,
        hint: `${ASSET_PROVIDERS_ENV} chưa có`,
      });
    } else if (flagName.includes('GENERATION') || flagName.includes('LLM_')) {
      const acceptedKeys = ANY_LLM_KEY_FLAGS.has(flagName) ? Object.values(LLM_PROVIDER_KEYS) : ['ANTHROPIC_API_KEY'];
      checks.push({
        id: 'secret:llm',
        ok: acceptedKeys.some((key) => Boolean((process.env[key] ?? '').trim())),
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
        ok: context.token,
        blocking: true,
        hint: 'Chưa có token Page/IG',
      });
    }
    if (flagName.includes('IMAGE_CHECK_REAL')) {
      const langs = context.langs;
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
      const maturity = context.maturity;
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
        const pageTable = await client.query(`SELECT to_regclass('public.publish_targets') IS NOT NULL AS ok`);
        let page = false;
        if (pageTable.rows[0]?.ok) {
          const found = await client.query(
            `SELECT 1 FROM publish_targets WHERE tenant_id = $1::uuid AND page_token_encrypted IS NOT NULL LIMIT 1`,
            [tenantId],
          );
          page = (found.rowCount ?? 0) > 0;
        }
        const connTable = await client.query(`SELECT to_regclass('public.meta_connections') IS NOT NULL AS ok`);
        let conn = false;
        if (connTable.rows[0]?.ok) {
          const found = await client.query(
            `SELECT 1 FROM meta_connections WHERE tenant_id = $1::uuid AND token_encrypted IS NOT NULL LIMIT 1`,
            [tenantId],
          );
          conn = (found.rowCount ?? 0) > 0;
        }
        return page || conn;
      });
    } catch {
      return false;
    }
  }

  private async maturityDays(tenantId: string): Promise<{ cpql: number; roas: number }> {
    try {
      return await this.withTenant(tenantId, async (client) => {
        const cpqlTable = await client.query(`SELECT to_regclass('public.meta_lead_quality_snapshots') IS NOT NULL AS ok`);
        let cpqlDays = 0;
        if (cpqlTable.rows[0]?.ok) {
          const cpql = await client.query(
            `SELECT COALESCE(EXTRACT(DAY FROM (max(captured_at) - min(captured_at))), 0) AS days
             FROM meta_lead_quality_snapshots WHERE tenant_id = $1::uuid`,
            [tenantId],
          );
          cpqlDays = Number(cpql.rows[0]?.days ?? 0);
        }
        const roasTable = await client.query(`SELECT to_regclass('public.meta_revenue_attribution') IS NOT NULL AS ok`);
        let roasDays = 0;
        if (roasTable.rows[0]?.ok) {
          const roas = await client.query(
            `SELECT COALESCE(EXTRACT(DAY FROM (max(COALESCE(revenue_date::timestamptz, created_at)) - min(COALESCE(revenue_date::timestamptz, created_at)))), 0) AS days
             FROM meta_revenue_attribution WHERE tenant_id = $1::uuid`,
            [tenantId],
          );
          roasDays = Number(roas.rows[0]?.days ?? 0);
        }
        return { cpql: cpqlDays, roas: roasDays };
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
