import { BadRequestException, ConflictException, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { isCeoAutomationPosition } from '../automation-engine/automation-approver.util';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { resolveSeoFlag, seoEnvDecision, seoFlagTenant } from '../seo-agent/seo-flag-overlay';
import { SEO_FLAG_ROWS_SQL, SeoFlagsRuntimeService, SeoFlagStore, seoFlagStoreReady, withSeoFlagTenant } from '../seo-agent/seo-flags.runtime';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { LEGACY_SEO_FLAGS, SEO_FLAG_NAMES, SEO_FLAGS, SeoFlagDef, seoFlagDef, seoFlagDependents, seoFlagDependsOn } from './seo-flag-catalog';
import { evaluateSeoPrereqs, failedBlockers, loadSeoPrereqFacts, SeoCheck, SeoPrereqFacts } from './seo-flag-prerequisites';

export type SeoFlagWriteBody = { enabled?: unknown; reason?: unknown };

type StateRow = { flag_name: string; enabled: boolean; updated_by: string | null; updated_at: string | null; last_reason: string | null; actor_email?: string | null };
type Actor = { id: string; email: string | null; tenant: string };

const STORE_WARNINGS: Record<Exclude<SeoFlagStore, 'ready'>, string> = {
  no_tenant: 'Chưa xác định được tenant mặc định (PTT_META_AGENT_DEFAULT_TENANT_ID). Không đổi được cờ từ trang này; cờ chỉ theo env.',
  no_table: 'Chưa có bảng feature_flag_states hoặc feature_flag_audit_log. Không đổi được cờ từ trang này; cờ chỉ theo env.',
  error: 'Không đọc được cờ SEO trong DB. Mọi cờ SEO đang tạm tắt.',
};

@Injectable()
export class SeoFlagsService {
  constructor(
    private readonly principals: MetaPrincipalService,
    private readonly staffAuth: StaffAuthService,
    private readonly runtime: SeoFlagsRuntimeService,
  ) {}

  private async access(staff: StaffJwtPayload | undefined) {
    const principal = await this.principals.resolve(staff);
    const me = await this.staffAuth.me(staff!);
    // Read access matches FeatureFlagsService. Its write rule also admits super-admin, so writes need a CEO position.
    const baseWrite = principal.roles.includes('admin_tenant') && this.staffAuth.hasCap(me.caps ?? [], 'ceo_command', 'configure');
    const canRead = principal.roles.includes('admin_tenant') || principal.caps.has('meta_agent_settings:view') || baseWrite;
    if (!canRead) throw new ForbiddenException({ error: 'feature_flags_forbidden' });
    const tenant = seoFlagTenant();
    const isCeo = principal.roles.includes('admin_tenant') && isCeoAutomationPosition(me.position_code);
    const inTenant = Boolean(tenant) && tenant === principal.tenantId.toLowerCase();
    return { principal, tenant, isCeo, inTenant };
  }

  private async writer(staff: StaffJwtPayload | undefined): Promise<Actor> {
    const { principal, tenant, isCeo, inTenant } = await this.access(staff);
    if (!isCeo) throw new ForbiddenException({ error: 'feature_flags_write_forbidden' });
    if (!tenant) throw new ConflictException({ error: 'default_tenant_missing' });
    if (!inTenant) throw new ForbiddenException({ error: 'feature_flags_default_tenant_required' });
    return { id: staff?.sub ? String(staff.sub) : principal.userId, email: staff?.email ? String(staff.email) : null, tenant };
  }

  /** Any signed-in staff member: SEO screens need these values. Only booleans leave. */
  async effective(staff: StaffJwtPayload | undefined) {
    if (!staff || staff.token_type !== 'access' || staff.scope) throw new UnauthorizedException({ error: 'Unauthorized' });
    await this.runtime.refresh();
    const flags: Record<string, { enabled: boolean }> = {};
    for (const name of SEO_FLAG_NAMES) flags[name] = { enabled: this.runtime.effective(name).enabled };
    return { flags };
  }

  async list(staff: StaffJwtPayload | undefined) {
    const { tenant, isCeo, inTenant } = await this.access(staff);
    const visible = !tenant || inTenant;
    let store = 'no_tenant' as SeoFlagStore;
    let rows = new Map<string, StateRow>();
    if (tenant && inTenant) {
      try {
        await withSeoFlagTenant(this.runtime.db, tenant, async (client) => {
          if (!(await seoFlagStoreReady(client))) {
            store = 'no_table';
            return;
          }
          store = 'ready';
          rows = await this.loadRows(client, tenant);
          const actors = await client.query(
            `SELECT DISTINCT ON (flag_name) flag_name, actor_email FROM feature_flag_audit_log
              WHERE tenant_id = $1::uuid AND flag_name = ANY($2::text[]) ORDER BY flag_name, created_at DESC`,
            [tenant, SEO_FLAG_NAMES],
          );
          for (const actor of actors.rows) {
            const row = rows.get(actor.flag_name);
            if (row) row.actor_email = actor.actor_email;
          }
        });
      } catch {
        store = 'error';
        rows = new Map();
      }
    }
    if (!visible) {
      return { can_write: false, scope: 'platform', warning: 'Cờ SEO toàn hệ thống chỉ quản lý được từ tenant mặc định.', flags: [], legacy_flags: [] };
    }
    const facts = await this.facts();
    const state = (name: string) => resolveSeoFlag(process.env[name], rows.get(name)?.enabled, store === 'error');
    const isOn = (name: string) => state(name).enabled;
    return {
      can_write: isCeo && inTenant && store === 'ready',
      scope: 'platform',
      warning: store === 'ready' ? null : STORE_WARNINGS[store],
      flags: SEO_FLAGS.map((flag) => {
        const row = rows.get(flag.name);
        const checks = evaluateSeoPrereqs(flag, facts, process.env, isOn);
        return {
          name: flag.name,
          phase: flag.phase,
          label: flag.label,
          description: flag.description,
          screens: flag.screens,
          workflows: flag.workflows,
          ...state(flag.name),
          depends_on: seoFlagDependsOn(flag),
          dependents: seoFlagDependents(flag.name),
          prerequisites: checks,
          blocked: failedBlockers(checks).length > 0,
          updated_by: row?.updated_by ?? null,
          updated_by_email: row?.actor_email ?? null,
          updated_at: row?.updated_at ?? null,
          last_reason: row?.last_reason ?? null,
        };
      }),
      legacy_flags: LEGACY_SEO_FLAGS.map((name) => ({ name, value: legacyValue(process.env[name]) })),
    };
  }

  async audit(staff: StaffJwtPayload | undefined, flagName?: string) {
    const { tenant, inTenant } = await this.access(staff);
    if (flagName && !seoFlagDef(flagName)) throw new BadRequestException({ error: 'unknown_flag' });
    if (!inTenant) return { items: [] };
    const items = await withSeoFlagTenant(this.runtime.db, tenant, async (client) => {
      if (!(await seoFlagStoreReady(client))) return [];
      const found = await client.query(
        `SELECT id, flag_name, action, old_state, new_state, actor_user_id, actor_email, reason, prerequisites_snapshot, created_at
           FROM feature_flag_audit_log WHERE tenant_id = $1::uuid AND flag_name = ANY($2::text[])
          ORDER BY created_at DESC LIMIT 100`,
        [tenant, flagName ? [flagName] : SEO_FLAG_NAMES],
      );
      return found.rows;
    });
    return { items };
  }

  async write(staff: StaffJwtPayload | undefined, flagName: string, body: SeoFlagWriteBody) {
    const actor = await this.writer(staff);
    const flag = seoFlagDef(flagName);
    if (!flag) throw new BadRequestException({ error: 'unknown_flag' });
    if (typeof body.enabled !== 'boolean') throw new BadRequestException({ error: 'enabled_required' });
    const enabled = body.enabled;
    const reason = requireReason(body.reason);
    if (enabled && seoEnvDecision(process.env[flag.name]) === 'locked_off') throw new ConflictException({ error: 'env_locked_off' });
    const facts = await this.facts();
    const dependents = await this.locked(actor.tenant, async (client, isOn) => {
      const checks = evaluateSeoPrereqs(flag, facts, process.env, isOn);
      const failed = failedBlockers(checks);
      if (enabled && failed.length) throw new ConflictException({ error: 'prerequisites_failed', checks: failed });
      await this.save(client, actor, flag, enabled, reason, checks, 'single');
      return enabled ? [] : seoFlagDependents(flag.name).filter(isOn);
    });
    await this.runtime.invalidate();
    return { name: flag.name, ...this.runtime.effective(flag.name), dependents_on: dependents };
  }

  async enableAll(staff: StaffJwtPayload | undefined, body: SeoFlagWriteBody) {
    const actor = await this.writer(staff);
    const reason = requireReason(body.reason);
    const facts = await this.facts();
    const result = await this.locked(actor.tenant, async (client, isOn, mark) => {
      const enabled: string[] = [];
      const skipped: Array<{ name: string; reason: string; checks?: SeoCheck[] }> = [];
      for (const flag of SEO_FLAGS) {
        if (seoEnvDecision(process.env[flag.name]) === 'locked_off') {
          skipped.push({ name: flag.name, reason: 'env_locked_off' });
          continue;
        }
        if (isOn(flag.name)) {
          skipped.push({ name: flag.name, reason: 'already_enabled' });
          continue;
        }
        const checks = evaluateSeoPrereqs(flag, facts, process.env, isOn);
        const failed = failedBlockers(checks);
        if (failed.length) {
          skipped.push({ name: flag.name, reason: 'prerequisites_failed', checks: failed });
          continue;
        }
        await this.save(client, actor, flag, true, reason, checks, 'enable_all');
        mark(flag.name);
        enabled.push(flag.name);
      }
      return { enabled, skipped };
    });
    await this.runtime.invalidate();
    return result;
  }

  private facts(): Promise<SeoPrereqFacts> {
    return loadSeoPrereqFacts((sql, params) => this.runtime.db.query(sql, params));
  }

  private async loadRows(client: PoolClient, tenant: string): Promise<Map<string, StateRow>> {
    const found = await client.query(SEO_FLAG_ROWS_SQL, [tenant]);
    return new Map((found.rows as StateRow[]).map((row) => [row.flag_name, row]));
  }

  /** Serializes SEO flag writes so the audited old value is the real one. */
  private locked<T>(tenant: string, fn: (client: PoolClient, isOn: (name: string) => boolean, mark: (name: string) => void) => Promise<T>): Promise<T> {
    return withSeoFlagTenant(this.runtime.db, tenant, async (client) => {
      if (!(await seoFlagStoreReady(client))) throw new ConflictException({ error: 'feature_flags_table_missing' });
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('seo_feature_flags'))`);
      const rows = await this.loadRows(client, tenant);
      const stored = new Map([...rows].map(([name, row]) => [name, row.enabled]));
      return fn(client, (name) => resolveSeoFlag(process.env[name], stored.get(name)).enabled, (name) => { stored.set(name, true); });
    });
  }

  private async save(client: PoolClient, actor: Actor, flag: SeoFlagDef, enabled: boolean, reason: string, checks: SeoCheck[], mode: string) {
    const previous = (await this.loadRows(client, actor.tenant)).get(flag.name);
    const oldState = resolveSeoFlag(process.env[flag.name], previous?.enabled);
    // A stray tenant-scope row would shadow the platform row, so keep it in step.
    await client.query(
      `UPDATE feature_flag_states SET enabled = $3, updated_by = $4, updated_at = now(), last_reason = $5
        WHERE tenant_id = $1::uuid AND flag_name = $2 AND scope = 'tenant'`,
      [actor.tenant, flag.name, enabled, actor.id, reason],
    );
    await client.query(
      `INSERT INTO feature_flag_states (tenant_id, flag_name, scope, enabled, updated_by, updated_at, last_reason)
       VALUES ($1::uuid, $2, 'platform', $3, $4, now(), $5)
       ON CONFLICT (tenant_id, flag_name, scope) DO UPDATE SET
         enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now(), last_reason = EXCLUDED.last_reason`,
      [actor.tenant, flag.name, enabled, actor.id, reason],
    );
    const newState = { ...resolveSeoFlag(process.env[flag.name], enabled), stored: enabled };
    await client.query(
      `INSERT INTO feature_flag_audit_log
         (tenant_id, flag_name, action, old_state, new_state, actor_user_id, actor_email, reason, prerequisites_snapshot, created_at)
       VALUES ($1::uuid, $2, 'toggle', $3::jsonb, $4::jsonb, $5, $6, $7, $8::jsonb, clock_timestamp())`,
      [actor.tenant, flag.name, JSON.stringify(oldState), JSON.stringify(newState), actor.id, actor.email, reason, JSON.stringify({ mode, scope: 'platform', checks })],
    );
  }
}

function requireReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (reason.length < 5) throw new BadRequestException({ error: 'reason_required' });
  return reason.slice(0, 1000);
}

function legacyValue(raw: string | undefined): 'on' | 'off' | 'unset' | 'other' {
  const text = (raw ?? '').trim().toLowerCase();
  if (!text) return 'unset';
  if (['1', 'true', 'yes', 'on'].includes(text)) return 'on';
  if (['0', 'false', 'no', 'off'].includes(text)) return 'off';
  return 'other';
}
