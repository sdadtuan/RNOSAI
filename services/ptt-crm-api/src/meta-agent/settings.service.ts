import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { queryWithMetaTenant, runWithMetaTenant, withMetaTenantTransaction } from '../meta-alerts/meta-tenant-scope';
import { TENANT_ROLE_TEMPLATES } from '../meta-intelligence/meta-rbac.util';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { appendAuditEvent, auditLogEnabled } from './meta-agent-audit-chain';
import { C20_CAPS, C20_FLAGS, c20FlagEnabled, Gate, MetaConsoleBase, UUID_RE } from './meta-console.base';
import type { MetaPrincipal } from './meta-principal.service';
import PARAMS from './policy-params.generated.json';

/** Levels the schema allows today. L2 and above do not exist in GĐ2 (autonomy.max_level = L1). */
const LEVELS = ['L0', 'L1'] as const;
type Level = (typeof LEVELS)[number];
const LEVEL_RANK: Record<Level, number> = { L0: 0, L1: 1 };
const AD_ACCOUNT_RE = /^[A-Za-z0-9_]{1,64}$/;
const PLAYBOOK_RE = /^PB-\d{2}$/;
const OBJECT_ID_RE = /^[A-Za-z0-9_.:\-]{1,64}$/;

export type Param = { key: string; value: unknown; source: string; status: string };

/** The decided ceiling, or null when `autonomy.max_level` is missing or not a known level ("Chưa chốt"). */
export function maxAutonomyLevel(params: readonly Param[] = PARAMS as Param[]): Level | null {
  const found = params.find((row) => row.key === 'autonomy.max_level')?.value;
  return (LEVELS as readonly unknown[]).includes(found) ? (found as Level) : null;
}

/** Fail closed: with no decided ceiling, only L0 (suggest only) may be written. */
export function writableMaxLevel(params: readonly Param[] = PARAMS as Param[]): Level {
  return maxAutonomyLevel(params) ?? 'L0';
}

/** `act_123` and `123` name the same Meta ad account. */
export function bareAdAccountId(value: string): string {
  return value.replace(/^act_/i, '');
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export type CapThresholds = { warn: number | null; light_only: number | null; stop: number | null };
/** null = a cap or a threshold is missing, so the state is "Chưa chốt", never "ok". */
export type CapState = 'ok' | 'warn' | 'light_only' | 'stopped' | null;
const STATE_RANK: Record<Exclude<CapState, null>, number> = { ok: 0, warn: 1, light_only: 2, stopped: 3 };

/** Same rule as ptt_meta/llm_gateway.py `cap_decision`: warn, then light model only, then stop. */
export function capState(spentUsd: number, capUsd: number | null, t: CapThresholds): { ratio: number | null; state: CapState } {
  if (capUsd == null || capUsd <= 0 || !Number.isFinite(spentUsd)) return { ratio: null, state: null };
  const ratio = spentUsd / capUsd;
  if (t.warn == null || t.light_only == null || t.stop == null) return { ratio, state: null };
  if (ratio >= t.stop) return { ratio, state: 'stopped' };
  if (ratio >= t.light_only) return { ratio, state: 'light_only' };
  if (ratio >= t.warn) return { ratio, state: 'warn' };
  return { ratio, state: 'ok' };
}

export function worstState(states: CapState[]): CapState {
  if (states.some((state) => state === null)) {
    const known = states.filter((state): state is Exclude<CapState, null> => state !== null);
    return known.some((state) => state === 'stopped') ? 'stopped' : null;
  }
  return states.reduce<CapState>((worst, state) => (STATE_RANK[state!] > STATE_RANK[worst ?? 'ok'] ? state : worst), 'ok');
}

/** Postgres "relation / column does not exist": the mapping cannot be checked, so the write is refused. */
function mappingMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01' || code === '42703';
}

@Injectable()
export class SettingsService {
  /** policy_params export. A spec may swap it to prove what happens when a key is missing. */
  params: readonly Param[] = PARAMS as Param[];

  constructor(private readonly base: MetaConsoleBase) {}

  private gate(staff: StaffJwtPayload | undefined, cap: string): Promise<Gate> {
    return this.base.authorize(staff, C20_FLAGS.settings, 'settings_disabled', cap);
  }

  /** Writes also need the audit log: a change without a trace is refused before it starts. */
  private requireAudit(): void {
    if (!auditLogEnabled()) throw new ConflictException({ error: 'audit_log_disabled' });
  }

  /**
   * The ad account must be linked to this client in `client_channel_accounts` (channel meta, active),
   * and the client must belong to the session tenant. Anything else is 403 and nothing is written.
   */
  private async assertAdAccountOwned(client: PoolClient, tenantId: string, clientId: string, adAccountId: string): Promise<void> {
    let found: { rowCount: number | null };
    try {
      found = await client.query(
        `SELECT 1 FROM client_channel_accounts cca
         JOIN clients c ON c.id = cca.client_id
         WHERE c.tenant_id = $1::uuid AND cca.client_id = $2::uuid AND cca.channel = 'meta' AND cca.status = 'active'
           AND regexp_replace(cca.external_account_id, '^act_', '', 'i') = $3
         LIMIT 1`,
        [tenantId, clientId, bareAdAccountId(adAccountId)],
      );
    } catch (err) {
      if (mappingMissing(err)) throw new ForbiddenException({ error: 'ad_account_mapping_unavailable' });
      throw err;
    }
    if ((found.rowCount ?? 0) < 1) throw new ForbiddenException({ error: 'ad_account_scope_denied' });
  }

  /**
   * A pinned object must be a campaign, ad set or ad that the synced performance rows tie to this client
   * (`daily_performance`, channel meta) inside the session tenant. There is no other object-to-client table.
   */
  private async assertObjectOwned(client: PoolClient, tenantId: string, clientId: string, objectId: string): Promise<void> {
    let found: { rowCount: number | null };
    try {
      found = await client.query(
        `SELECT 1 FROM daily_performance dp
         JOIN clients c ON c.id = dp.client_id
         WHERE c.tenant_id = $1::uuid AND dp.client_id = $2::uuid AND dp.channel = 'meta'
           AND (dp.external_campaign_id = $3 OR dp.external_adset_id = $3 OR dp.external_ad_id = $3)
         LIMIT 1`,
        [tenantId, clientId, objectId],
      );
    } catch (err) {
      if (mappingMissing(err)) throw new ForbiddenException({ error: 'object_mapping_unavailable' });
      throw err;
    }
    if ((found.rowCount ?? 0) < 1) throw new ForbiddenException({ error: 'object_scope_denied' });
  }

  private access(principal: MetaPrincipal) {
    return {
      scope: principal.tenantWide ? 'tenant' : 'assigned',
      can_manage_autonomy: principal.caps.has(C20_CAPS.autonomyManage),
      can_lower_autonomy: principal.caps.has(C20_CAPS.autonomyLower),
      can_edit_playbooks: principal.caps.has(C20_CAPS.playbookEdit),
      can_write_pins: principal.caps.has(C20_CAPS.pinWrite),
      can_view_roles: principal.caps.has(C20_CAPS.rolesView),
      can_view_llm: principal.caps.has(C20_CAPS.llmView),
      audit_log_enabled: auditLogEnabled(),
      max_level: maxAutonomyLevel(this.params),
    };
  }

  /** Which tabs this caller may open and what they may do in them. The browser only renders this. */
  async overview(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.settingsView);
    if ('error' in gate) return { ok: false, error: gate.error };
    return { ok: true, access: this.access(gate.principal), llm_flag_enabled: c20FlagEnabled(C20_FLAGS.llm) };
  }

  // ---- autonomy -----------------------------------------------------------------------------

  async listAutonomy(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.settingsView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => {
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      const scope = this.base.scopeSql(principal, 's.client_id', values);
      const result =
        !principal.tenantWide && principal.clientIds.length === 0
          ? { rows: [] as unknown[] }
          : await queryWithMetaTenant(
              this.base.db,
              `SELECT DISTINCT ON (s.client_id, s.ad_account_id)
                      s.id::text AS id, s.client_id::text AS client_id, c.name AS client_name,
                      s.ad_account_id, s.level, s.created_at
               FROM meta_autonomy_settings s
               LEFT JOIN clients c ON c.id = s.client_id AND c.tenant_id = s.tenant_id
               WHERE s.tenant_id = $1::uuid${scope}
               ORDER BY s.client_id, s.ad_account_id, s.created_at DESC, s.id`,
              values,
            );
      return { ok: true, rows: result.rows, clients, access: this.access(principal) };
    });
  }

  async setAutonomy(
    staff: StaffJwtPayload | undefined,
    body: { client_id?: string; ad_account_id?: string; level?: string },
  ) {
    const gate = await this.gate(staff, C20_CAPS.settingsView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = String(body?.client_id ?? '').trim();
    const adAccountId = String(body?.ad_account_id ?? '').trim();
    const level = String(body?.level ?? '').trim();
    const canManage = principal.caps.has(C20_CAPS.autonomyManage);
    const canLower = principal.caps.has(C20_CAPS.autonomyLower);
    if (!canManage && !canLower) throw new ForbiddenException({ error: 'missing_cap' });
    if (!UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    if (!AD_ACCOUNT_RE.test(adAccountId)) throw new BadRequestException({ error: 'ad_account_id_invalid' });
    if (!(LEVELS as readonly string[]).includes(level)) throw new BadRequestException({ error: 'level_not_allowed' });
    if (LEVEL_RANK[level as Level] > LEVEL_RANK[writableMaxLevel(this.params)]) {
      throw new BadRequestException({ error: 'level_not_allowed' });
    }
    this.requireAudit();

    return runWithMetaTenant(principal.tenantId, async () => {
      await this.base.assertClientInScope(principal, clientId);
      return withMetaTenantTransaction(this.base.db, principal.tenantId, async (client) => {
        await this.assertAdAccountOwned(client, principal.tenantId, clientId, adAccountId);
        const current = await client.query(
          `SELECT level FROM meta_autonomy_settings
           WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND ad_account_id = $3
           ORDER BY created_at DESC, id LIMIT 1`,
          [principal.tenantId, clientId, adAccountId],
        );
        const before = ((current.rows[0] as { level?: string } | undefined)?.level as Level | undefined) ?? 'L0';
        if (!canManage && LEVEL_RANK[level as Level] >= LEVEL_RANK[before]) {
          throw new ForbiddenException({ error: 'lower_only' });
        }
        if (before === level) throw new ConflictException({ error: 'level_unchanged' });
        await client.query(
          `INSERT INTO meta_autonomy_settings (id, tenant_id, client_id, ad_account_id, level, actor_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)`,
          [randomUUID(), principal.tenantId, clientId, adAccountId, level, principal.userId],
        );
        await appendAuditEvent(client, principal.tenantId, {
          actor: principal.userId,
          action: 'meta_agent.autonomy.set',
          objectRef: `autonomy:${clientId}:${adAccountId}`,
          before: { level: before },
          after: { level },
        });
        return { ok: true, level, previous_level: before };
      });
    });
  }

  // ---- playbooks ----------------------------------------------------------------------------

  async listPlaybooks(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.settingsView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => {
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      const scope = this.base.scopeSql(principal, 'p.client_id', values);
      const result =
        !principal.tenantWide && principal.clientIds.length === 0
          ? { rows: [] as unknown[] }
          : await queryWithMetaTenant(
              this.base.db,
              `SELECT p.id::text AS id, p.client_id::text AS client_id, c.name AS client_name,
                      p.playbook_code, p.enabled, p.max_level
               FROM meta_playbooks p
               LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
               WHERE p.tenant_id = $1::uuid${scope}
               ORDER BY c.name NULLS LAST, p.client_id, p.playbook_code`,
              values,
            );
      return { ok: true, rows: result.rows, clients, access: this.access(principal) };
    });
  }

  async setPlaybook(
    staff: StaffJwtPayload | undefined,
    body: { client_id?: string; playbook_code?: string; enabled?: unknown; max_level?: string },
  ) {
    const gate = await this.gate(staff, C20_CAPS.playbookEdit);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = String(body?.client_id ?? '').trim();
    const code = String(body?.playbook_code ?? '').trim().toUpperCase();
    const maxLevel = String(body?.max_level ?? 'L0').trim();
    if (!UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    if (!PLAYBOOK_RE.test(code)) throw new BadRequestException({ error: 'playbook_code_invalid' });
    if (typeof body?.enabled !== 'boolean') throw new BadRequestException({ error: 'enabled_required' });
    if (!(LEVELS as readonly string[]).includes(maxLevel) || LEVEL_RANK[maxLevel as Level] > LEVEL_RANK[writableMaxLevel(this.params)]) {
      throw new BadRequestException({ error: 'level_not_allowed' });
    }
    const enabled = body.enabled;
    this.requireAudit();

    return runWithMetaTenant(principal.tenantId, async () => {
      await this.base.assertClientInScope(principal, clientId);
      return withMetaTenantTransaction(this.base.db, principal.tenantId, async (client) => {
        const current = await client.query(
          `SELECT enabled, max_level FROM meta_playbooks
           WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND playbook_code = $3 FOR UPDATE`,
          [principal.tenantId, clientId, code],
        );
        const before = current.rows[0] as { enabled: boolean; max_level: string } | undefined;
        await client.query(
          `INSERT INTO meta_playbooks (id, tenant_id, client_id, playbook_code, enabled, max_level)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)
           ON CONFLICT (tenant_id, client_id, playbook_code)
           DO UPDATE SET enabled = EXCLUDED.enabled, max_level = EXCLUDED.max_level`,
          [randomUUID(), principal.tenantId, clientId, code, enabled, maxLevel],
        );
        await appendAuditEvent(client, principal.tenantId, {
          actor: principal.userId,
          action: 'meta_agent.playbook.set',
          objectRef: `playbook:${clientId}:${code}`,
          before: before ? { enabled: before.enabled, max_level: before.max_level } : null,
          after: { enabled, max_level: maxLevel },
        });
        return { ok: true, playbook_code: code, enabled, max_level: maxLevel };
      });
    });
  }

  // ---- pins ---------------------------------------------------------------------------------

  async listPins(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.settingsView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => {
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      const scope = this.base.scopeSql(principal, 'p.client_id', values);
      const result =
        !principal.tenantWide && principal.clientIds.length === 0
          ? { rows: [] as unknown[] }
          : await queryWithMetaTenant(
              this.base.db,
              `SELECT p.id::text AS id, p.client_id::text AS client_id, c.name AS client_name,
                      p.object_id, p.until_at, p.created_at
               FROM meta_object_pins p
               LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
               WHERE p.tenant_id = $1::uuid AND (p.until_at IS NULL OR p.until_at > now())${scope}
               ORDER BY p.created_at DESC, p.id`,
              values,
            );
      return { ok: true, rows: result.rows, clients, access: this.access(principal) };
    });
  }

  async addPin(staff: StaffJwtPayload | undefined, body: { client_id?: string; object_id?: string; until_at?: string | null }) {
    const gate = await this.gate(staff, C20_CAPS.pinWrite);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = String(body?.client_id ?? '').trim();
    const objectId = String(body?.object_id ?? '').trim();
    const untilRaw = body?.until_at == null || body.until_at === '' ? null : String(body.until_at);
    if (!UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    if (!OBJECT_ID_RE.test(objectId)) throw new BadRequestException({ error: 'object_id_invalid' });
    let until: Date | null = null;
    if (untilRaw) {
      until = new Date(untilRaw);
      if (Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
        throw new BadRequestException({ error: 'until_at_invalid' });
      }
    }
    this.requireAudit();

    return runWithMetaTenant(principal.tenantId, async () => {
      await this.base.assertClientInScope(principal, clientId);
      return withMetaTenantTransaction(this.base.db, principal.tenantId, async (client) => {
        await this.assertObjectOwned(client, principal.tenantId, clientId, objectId);
        const id = randomUUID();
        await client.query(
          `INSERT INTO meta_object_pins (id, tenant_id, client_id, object_id, actor_id, until_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)`,
          [id, principal.tenantId, clientId, objectId, principal.userId, until],
        );
        await appendAuditEvent(client, principal.tenantId, {
          actor: principal.userId,
          action: 'meta_agent.pin.add',
          objectRef: `pin:${clientId}:${objectId}`,
          before: null,
          after: { until_at: until ? until.toISOString() : null },
        });
        return { ok: true, id };
      });
    });
  }

  /** Unpinning ends the pin now (until_at = now). The history row stays. */
  async endPin(staff: StaffJwtPayload | undefined, id: string) {
    const gate = await this.gate(staff, C20_CAPS.pinWrite);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    if (!UUID_RE.test(id)) throw new NotFoundException({ error: 'not_found' });
    this.requireAudit();

    return runWithMetaTenant(principal.tenantId, () =>
      withMetaTenantTransaction(this.base.db, principal.tenantId, async (client) => {
        const found = await client.query(
          `SELECT client_id::text AS client_id, object_id FROM meta_object_pins
           WHERE id = $1::uuid AND tenant_id = $2::uuid AND (until_at IS NULL OR until_at > now()) FOR UPDATE`,
          [id, principal.tenantId],
        );
        const row = found.rows[0] as { client_id: string; object_id: string } | undefined;
        const visible =
          row && (principal.tenantWide || principal.clientIds.map((c) => c.toLowerCase()).includes(row.client_id.toLowerCase()));
        if (!row || !visible) throw new NotFoundException({ error: 'not_found' });
        await client.query(`UPDATE meta_object_pins SET until_at = now() WHERE id = $1::uuid AND tenant_id = $2::uuid`, [
          id,
          principal.tenantId,
        ]);
        await appendAuditEvent(client, principal.tenantId, {
          actor: principal.userId,
          action: 'meta_agent.pin.end',
          objectRef: `pin:${row.client_id}:${row.object_id}`,
          before: { active: true },
          after: { active: false },
        });
        return { ok: true };
      }),
    );
  }

  // ---- params (read only; values come from ptt_meta/policy_params.py through the JSON export) ----

  async listParams(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.settingsView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    // LLM caps and prices are not shown to people who cannot open the LLM tab.
    const seeLlm = principal.caps.has(C20_CAPS.llmView);
    const rows = this.params.filter((row) => seeLlm || !row.key.startsWith('llm.'));
    return { ok: true, rows, access: this.access(principal) };
  }

  // ---- roles (read only; the role -> cap table is TENANT_ROLE_TEMPLATES) ------------------------

  async listRoles(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.rolesView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => {
      const result = await queryWithMetaTenant(
        this.base.db,
        `SELECT a.role_code, a.user_ref, su.display_name
         FROM tenant_role_assignments a
         LEFT JOIN staff_users su ON su.id::text = a.user_ref
         WHERE a.tenant_id = $1::uuid
         ORDER BY a.role_code, su.display_name NULLS LAST, a.user_ref`,
        [principal.tenantId],
      );
      const assignments = (result.rows as Array<{ role_code: string; user_ref: string; display_name: string | null }>).map(
        (row) => ({
          role_code: row.role_code,
          display_name: String(row.display_name ?? '').trim() || `Người dùng ${row.user_ref.slice(0, 8)}`,
        }),
      );
      const templates = Object.entries(TENANT_ROLE_TEMPLATES).map(([role, caps]) => ({
        role_code: role,
        caps: [...caps].filter((cap) => cap.startsWith('meta_') || cap.startsWith('tenant_') || cap.startsWith('client_')),
      }));
      return { ok: true, assignments, templates, access: this.access(principal) };
    });
  }

  // ---- LLM (read only, no model picker) -----------------------------------------------------

  async llm(staff: StaffJwtPayload | undefined) {
    const gate = await this.gate(staff, C20_CAPS.llmView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    if (!c20FlagEnabled(C20_FLAGS.llm)) return { ok: false, error: 'llm_disabled' };
    const caps = this.params
      .filter((row) => /^llm\.(daily|monthly|tenant_daily|tenant_monthly|task)_cap_usd$|^llm\.cap_.*_ratio$/.test(row.key))
      .map((row) => ({ key: row.key, value: row.value, status: row.status }));
    const value = (key: string) => this.params.find((row) => row.key === key)?.value ?? null;
    const thresholds = {
      warn: numberOrNull(value('llm.cap_warn_ratio')),
      light_only: numberOrNull(value('llm.cap_light_only_ratio')),
      stop: numberOrNull(value('llm.cap_stop_ratio')),
    };
    const tz = typeof value('llm.cap_timezone') === 'string' ? String(value('llm.cap_timezone')) : null;
    const roleCaps = (value('agents.role_monthly_cap_usd') ?? null) as Record<string, unknown> | null;
    return runWithMetaTenant(principal.tenantId, async () => {
      const month = await queryWithMetaTenant(
        this.base.db,
        `SELECT role_name, usage_kind, count(*)::int AS calls,
                COALESCE(sum(cost_usd), 0)::text AS cost_usd,
                COALESCE(sum(input_tokens + output_tokens), 0)::int AS tokens
         FROM meta_llm_spend
         WHERE tenant_id = $1::uuid AND status = 'posted'
           AND period_month = date_trunc('month', now())::date
         GROUP BY role_name, usage_kind
         ORDER BY role_name, usage_kind`,
        [principal.tenantId],
      );
      // Same windows and statuses as ptt_meta/llm_gateway.py `_spent`: reserved money counts against the cap.
      const today = tz ? `(now() AT TIME ZONE $2)::date` : 'current_date';
      const values: unknown[] = tz ? [principal.tenantId, tz] : [principal.tenantId];
      const spent = await queryWithMetaTenant(
        this.base.db,
        `SELECT COALESCE(sum(cost_usd) FILTER (WHERE period_day = ${today}), 0)::text AS tenant_day,
                COALESCE(sum(cost_usd) FILTER (WHERE period_month = date_trunc('month', ${today})::date), 0)::text AS tenant_month
         FROM meta_llm_spend
         WHERE tenant_id = $1::uuid AND status IN ('reserved', 'posted')`,
        values,
      );
      // Chat quota is per user and role (gateway `_spent`). Only the highest user per role leaves the API, never who.
      const perUser = await queryWithMetaTenant(
        this.base.db,
        `SELECT role_name, max(spent)::text AS top_user_usd, count(*)::int AS users
         FROM (
           SELECT role_name, user_id, sum(cost_usd) AS spent
           FROM meta_llm_spend
           WHERE tenant_id = $1::uuid AND usage_kind = 'chat' AND status IN ('reserved', 'posted')
             AND period_month = date_trunc('month', ${today})::date
           GROUP BY role_name, user_id
         ) per_user
         GROUP BY role_name`,
        values,
      );
      const rows = month.rows as Array<{ cost_usd: string }>;
      const total = rows.reduce((sum, row) => sum + Number(row.cost_usd), 0);
      const used = (spent.rows[0] ?? { tenant_day: '0', tenant_month: '0' }) as { tenant_day: string; tenant_month: string };
      const tenantDayCap = numberOrNull(value('llm.tenant_daily_cap_usd'));
      const tenantMonthCap = numberOrNull(value('llm.tenant_monthly_cap_usd'));
      const tenant = [
        { key: 'tenant_day', spent_usd: used.tenant_day, cap_usd: tenantDayCap },
        { key: 'tenant_month', spent_usd: used.tenant_month, cap_usd: tenantMonthCap },
      ].map((row) => ({ ...row, ...capState(Number(row.spent_usd), row.cap_usd, thresholds) }));
      const top = new Map(
        (perUser.rows as Array<{ role_name: string; top_user_usd: string; users: number }>).map((row) => [row.role_name, row]),
      );
      const roleQuotas = roleCaps
        ? Object.entries(roleCaps).map(([role, cap]) => {
            const found = top.get(role);
            const capUsd = numberOrNull(cap);
            const topUsd = found ? found.top_user_usd : '0';
            return { role, cap_usd: capUsd, top_user_usd: topUsd, users: found?.users ?? 0, ...capState(Number(topUsd), capUsd, thresholds) };
          })
        : null;
      return {
        ok: true,
        month_total_usd: total.toFixed(4),
        by_role: month.rows,
        caps,
        thresholds,
        tenant,
        state: worstState(tenant.map((row) => row.state)),
        role_quotas: roleQuotas,
        model_selectable: false,
        access: this.access(principal),
      };
    });
  }
}
