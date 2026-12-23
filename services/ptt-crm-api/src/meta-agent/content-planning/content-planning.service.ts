import { ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../../config/app-config.service';
import { queryWithMetaTenant, runWithMetaTenant, withMetaTenantTransaction } from '../../meta-alerts/meta-tenant-scope';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { appendAuditEvent, auditLogEnabled } from '../meta-agent-audit-chain';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CALENDAR_MANAGE_CAP,
  CALENDAR_VIEW_CAP,
  CHANNEL_FROM_DB,
  CONTENT_PLANNING_DISABLED,
  FORMATS,
  OBJECTIVES,
  PlanningError,
  ProposalPillar,
  SLOT_STATUSES,
  buildProposal,
  channelToDb,
  choice,
  contentPlanningEnabled,
  day,
  examples,
  instant,
  shareToWeight,
  text,
  uuid,
  weightToShare,
  zone,
  zonedMidnight,
} from './content-planning.rules';

/** Every statement on the content tables sets app.tenant_id (strict E1 policy) - see content-planning.static.spec.ts. */
const TENANT_GUC = { alwaysTenant: true } as const;

type Body = Record<string, unknown>;

const SLOT_SELECT = `SELECT c.id::text AS id, c.channel, c.planned_at, c.timezone, c.pillar_id::text AS pillar_id, p.name AS pillar_name,
       c.objective, c.campaign_ref, c.status, c.approved_by, c.approved_at, c.created_by
FROM content_calendar c LEFT JOIN content_pillars p ON p.tenant_id = c.tenant_id AND p.id = c.pillar_id
WHERE c.tenant_id = $1::uuid AND c.client_id = $2::uuid`;

const TEMPLATE_SELECT = `SELECT i.id::text AS id, i.pillar_id::text AS pillar_id, p.name AS pillar_name, i.channel, i.format, i.caption,
       i.script, i.status, i.updated_at, i.is_template
FROM content_items i LEFT JOIN content_pillars p ON p.tenant_id = i.tenant_id AND p.id = i.pillar_id
WHERE i.tenant_id = $1::uuid AND i.client_id = $2::uuid AND i.is_template`;

// campaign_ref is read-only: a campaign of this tenant in meta_entities mapped to this client in hub_campaign_map.
const CAMPAIGNS_SQL = `SELECT e.external_id AS campaign_ref, m.external_campaign_name AS name, m.active
FROM meta_entities e
JOIN clients c ON c.id = $2::uuid AND c.tenant_id = $1::uuid
JOIN hub_campaign_map m ON m.client_id = c.id AND m.external_campaign_id = e.external_id
WHERE e.tenant_id = $1::uuid AND e.entity_type = 'campaign'`;

const iso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : value == null ? null : String(value));

function slotOut(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    channel: CHANNEL_FROM_DB[String(row.channel)] ?? row.channel,
    planned_at: iso(row.planned_at),
    approved_at: iso(row.approved_at),
  };
}

function templateOut(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, channel: row.channel ? CHANNEL_FROM_DB[String(row.channel)] ?? row.channel : null, updated_at: iso(row.updated_at) };
}

function pillarOut(row: Record<string, unknown>): Record<string, unknown> {
  const { target_share: share, ...rest } = row;
  return { ...rest, weight_pct: shareToWeight(share), updated_at: iso(row.updated_at) };
}

/**
 * Content Agent E2: pillars, calendar, proposal, approval and pillar templates (spec v2.6 FR-17.1, 17.2, 17.7, 18.12).
 * Flag off: 404 before the principal is resolved and before any query. Reads need content_calendar:manage or
 * meta_intelligence:view; every write needs content_calendar:manage. Client scope is the principal's, from the server.
 */
@Injectable()
export class ContentPlanningService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
  ) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  // ---- gates ---------------------------------------------------------------------------------------------------

  private async gate(staff: StaffJwtPayload | undefined, write: boolean): Promise<MetaPrincipal> {
    if (!contentPlanningEnabled()) throw new NotFoundException({ error: CONTENT_PLANNING_DISABLED });
    const principal = await this.principals.resolve(staff);
    const allowed = write
      ? principal.caps.has(CALENDAR_MANAGE_CAP)
      : principal.caps.has(CALENDAR_MANAGE_CAP) || principal.caps.has(CALENDAR_VIEW_CAP);
    if (!allowed) throw new ForbiddenException({ error: 'missing_cap' });
    return principal;
  }

  private clientOf(principal: MetaPrincipal, value: unknown): string {
    const clientId = uuid('client_id', value);
    if (!principal.tenantWide && !principal.clientIds.map((c) => c.toLowerCase()).includes(clientId)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return clientId;
  }

  private read<T>(principal: MetaPrincipal, clientId: string, fn: (q: Query, client: string) => Promise<T>): Promise<T> {
    return runWithMetaTenant(principal.tenantId, async () => {
      const q: Query = (sql, values) => queryWithMetaTenant(this.db, sql, values, TENANT_GUC);
      await this.assertClient(q, principal.tenantId, clientId);
      return fn(q, clientId);
    });
  }

  private write<T>(principal: MetaPrincipal, clientId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return runWithMetaTenant(principal.tenantId, () =>
      withMetaTenantTransaction(
        this.db,
        principal.tenantId,
        async (client) => {
          // Legacy policies (clients, meta_entities) hide other tenants only with the switch on.
          await client.query("SELECT set_config('app.meta_tenant_rls', 'on', true)");
          const q: Query = (sql, values) => client.query(sql, values);
          await this.assertClient(q, principal.tenantId, clientId);
          return fn(client);
        },
        TENANT_GUC,
      ),
    );
  }

  private async assertClient(q: Query, tenantId: string, clientId: string): Promise<void> {
    const found = await q('SELECT 1 FROM clients WHERE id = $1::uuid AND tenant_id = $2::uuid', [clientId, tenantId]);
    if (found.rowCount === 0) throw new NotFoundException({ error: 'client_not_found' });
  }

  private async audit(client: PoolClient, principal: MetaPrincipal, action: string, objectRef: string, after: Body): Promise<void> {
    if (!auditLogEnabled()) return;
    await appendAuditEvent(client, principal.tenantId, { actor: principal.userId, action, objectRef, after });
  }

  /** Clients the caller may plan for: the tenant's clients, narrowed to the assigned ones. */
  async listClients(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff, false);
    return runWithMetaTenant(principal.tenantId, async () => {
      const values: unknown[] = [principal.tenantId];
      let scope = '';
      if (!principal.tenantWide) {
        values.push(principal.clientIds);
        scope = ' AND id = ANY($2::uuid[])';
      }
      const result = await queryWithMetaTenant(
        this.db,
        `SELECT id::text AS id, name FROM clients WHERE tenant_id = $1::uuid${scope} ORDER BY name`,
        values,
        TENANT_GUC,
      );
      return { ok: true, rows: result.rows, access: this.access(principal) };
    });
  }

  // ---- pillars -------------------------------------------------------------------------------------------------

  async listPillars(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    const includeArchived = query.include_archived === '1' || query.include_archived === 'true';
    return this.read(principal, clientId, async (q) => {
      const result = await q(
        `SELECT id::text AS id, name, objective, target_share, voice_notes, examples, status, updated_at
         FROM content_pillars WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND ($3 OR status = 'active') ORDER BY name`,
        [principal.tenantId, clientId, includeArchived],
      );
      return { ok: true, rows: result.rows.map(pillarOut), access: this.access(principal) };
    });
  }

  async createPillar(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const name = text('name', body.name, 120) as string;
    const objective = choice('objective', body.objective, OBJECTIVES);
    const share = weightToShare(body.weight_pct);
    const voice = text('voice_notes', body.voice_notes, 2000, false);
    const sample = examples(body.examples);
    return this.write(principal, clientId, async (client) => {
      await this.lockPillars(client, principal.tenantId, clientId);
      await this.checkWeightSum(client, principal.tenantId, clientId, share, null, true);
      const taken = await client.query('SELECT 1 FROM content_pillars WHERE client_id = $1::uuid AND name = $2', [clientId, name]);
      if (taken.rowCount) throw new PlanningError('pillar_name_taken', 409, name);
      const id = randomUUID();
      await client.query(
        `INSERT INTO content_pillars (id, tenant_id, client_id, name, objective, target_share, voice_notes, examples, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::jsonb, $9)`,
        [id, principal.tenantId, clientId, name, objective, share, voice, JSON.stringify(sample), principal.userId],
      );
      const row = await this.pillar(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_pillar_created', `content_pillar:${id}`, row);
      return { ok: true, row };
    });
  }

  async updatePillar(staff: StaffJwtPayload | undefined, pillarId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const id = uuid('pillar_id', pillarId);
    return this.write(principal, clientId, async (client) => {
      await this.lockPillars(client, principal.tenantId, clientId);
      const before = await this.pillar(client, principal.tenantId, clientId, id, true);
      const name = 'name' in body ? (text('name', body.name, 120) as string) : String(before.name);
      const objective = 'objective' in body ? choice('objective', body.objective, OBJECTIVES) : String(before.objective);
      const status = 'status' in body ? choice('status', body.status, ['active', 'archived'] as const) : String(before.status);
      // A rename or archive does not resend the weight. Reuse the stored share; do not re-validate it.
      const share = 'weight_pct' in body
        ? weightToShare(body.weight_pct)
        : (before.weight_pct == null ? null : Number(before.weight_pct) / 100);
      const voice = 'voice_notes' in body ? text('voice_notes', body.voice_notes, 2000, false) : (before.voice_notes as string | null);
      const sample = 'examples' in body ? examples(body.examples) : (before.examples as string[]);
      if (status === 'active') await this.checkWeightSum(client, principal.tenantId, clientId, share, id, true);
      if (name !== before.name) {
        const taken = await client.query('SELECT 1 FROM content_pillars WHERE client_id = $1::uuid AND name = $2 AND id <> $3::uuid', [
          clientId, name, id,
        ]);
        if (taken.rowCount) throw new PlanningError('pillar_name_taken', 409, name);
      }
      await client.query(
        `UPDATE content_pillars SET name = $4, objective = $5, target_share = $6, voice_notes = $7, examples = $8::jsonb,
           status = $9, updated_at = NOW()
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid`,
        [principal.tenantId, clientId, id, name, objective, share, voice, JSON.stringify(sample), status],
      );
      const row = await this.pillar(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_pillar_updated', `content_pillar:${id}`, row);
      return { ok: true, row };
    });
  }

  /** Pillars are archived, not deleted: slots and templates keep pointing at them. */
  archivePillar(staff: StaffJwtPayload | undefined, pillarId: string, body: Body) {
    return this.updatePillar(staff, pillarId, { client_id: body.client_id, status: 'archived' });
  }

  private async lockPillars(client: PoolClient, tenantId: string, clientId: string): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`content_pillars:${tenantId}:${clientId}`]);
  }

  private async checkWeightSum(
    client: PoolClient, tenantId: string, clientId: string, share: number | null, exclude: string | null, _active: boolean,
  ): Promise<void> {
    const result = await client.query(
      `SELECT COALESCE(SUM(target_share), 0) AS total FROM content_pillars
       WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND status = 'active' AND ($3::uuid IS NULL OR id <> $3::uuid)`,
      [tenantId, clientId, exclude],
    );
    const total = Math.round((Number(result.rows[0].total) + (share ?? 0)) * 10000) / 10000;
    if (total > 1) throw new PlanningError('pillar_weight_sum_over_100', 409, String(Math.round(total * 10000) / 100));
  }

  private async pillar(client: PoolClient, tenantId: string, clientId: string, id: string, lock = false) {
    const result = await client.query(
      `SELECT id::text AS id, name, objective, target_share, voice_notes, examples, status, updated_at FROM content_pillars
       WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid${lock ? ' FOR UPDATE' : ''}`,
      [tenantId, clientId, id],
    );
    if (result.rowCount === 0) throw new NotFoundException({ error: 'pillar_not_found' });
    return pillarOut(result.rows[0]);
  }

  private async activePillar(client: PoolClient, tenantId: string, clientId: string, value: unknown) {
    if (value === undefined || value === null || value === '') return null;
    const row = await this.pillar(client, tenantId, clientId, uuid('pillar_id', value));
    if (row.status !== 'active') throw new PlanningError('pillar_archived', 409);
    return row;
  }

  // ---- campaigns (read-only) -----------------------------------------------------------------------------------

  async listCampaigns(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.read(principal, clientId, async (q) => {
      const result = await q(`${CAMPAIGNS_SQL} ORDER BY m.external_campaign_name, e.external_id`, [principal.tenantId, clientId]);
      return { ok: true, rows: result.rows };
    });
  }

  private async campaign(client: PoolClient, tenantId: string, clientId: string, value: unknown): Promise<string | null> {
    if (value === undefined || value === null || value === '') return null;
    const ref = text('campaign_ref', value, 64) as string;
    const found = await client.query(`${CAMPAIGNS_SQL} AND e.external_id = $3`, [tenantId, clientId, ref]);
    if (found.rowCount === 0) throw new NotFoundException({ error: 'campaign_not_found' });
    return ref;
  }

  // ---- calendar ------------------------------------------------------------------------------------------------

  async listCalendar(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    const channel = query.channel ? channelToDb(query.channel) : null;
    const status = query.status ? choice('status', query.status, SLOT_STATUSES) : null;
    const from = query.date_from ? instant('date_from', query.date_from) : null;
    const to = query.date_to ? instant('date_to', query.date_to) : null;
    return this.read(principal, clientId, async (q) => {
      const result = await q(
        `${SLOT_SELECT} AND ($3::text IS NULL OR c.channel = $3) AND ($4::text IS NULL OR c.status = $4)
         AND ($5::timestamptz IS NULL OR c.planned_at >= $5) AND ($6::timestamptz IS NULL OR c.planned_at < $6)
         ORDER BY c.planned_at, c.channel`,
        [principal.tenantId, clientId, channel, status, from, to],
      );
      return { ok: true, rows: result.rows.map(slotOut), access: this.access(principal) };
    });
  }

  async createSlot(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const channel = channelToDb(body.channel);
    const planned = instant('planned_at', body.planned_at);
    const tz = zone(body.timezone);
    const objective = body.objective == null ? null : choice('objective', body.objective, OBJECTIVES);
    return this.write(principal, clientId, async (client) => {
      const pillar = await this.activePillar(client, principal.tenantId, clientId, body.pillar_id);
      const campaign = await this.campaign(client, principal.tenantId, clientId, body.campaign_ref);
      const id = randomUUID();
      await client.query(
        `INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, timezone, pillar_id, objective, campaign_ref,
           status, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8, $9, 'planned', $10)`,
        [id, principal.tenantId, clientId, channel, planned, tz, pillar?.id ?? null, objective ?? pillar?.objective ?? null, campaign,
          principal.userId],
      );
      const row = await this.slot(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_calendar_slot_created', `content_calendar:${id}`, row);
      return { ok: true, row };
    });
  }

  async updateSlot(staff: StaffJwtPayload | undefined, slotId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const id = uuid('slot_id', slotId);
    return this.write(principal, clientId, async (client) => {
      const before = await this.slot(client, principal.tenantId, clientId, id, true);
      if (before.status === 'approved') throw new PlanningError('slot_approved', 409);
      const channel = 'channel' in body ? channelToDb(body.channel) : channelToDb(before.channel);
      const planned = 'planned_at' in body ? instant('planned_at', body.planned_at) : new Date(String(before.planned_at));
      const tz = 'timezone' in body ? zone(body.timezone) : String(before.timezone);
      const pillarId = 'pillar_id' in body ? body.pillar_id : before.pillar_id;
      const pillar = await this.activePillar(client, principal.tenantId, clientId, pillarId);
      const objective = body.objective != null ? choice('objective', body.objective, OBJECTIVES) : (before.objective as string | null);
      const campaign = 'campaign_ref' in body
        ? await this.campaign(client, principal.tenantId, clientId, body.campaign_ref)
        : (before.campaign_ref as string | null);
      await client.query(
        `UPDATE content_calendar SET channel = $4, planned_at = $5, timezone = $6, pillar_id = $7::uuid, objective = $8,
           campaign_ref = $9, updated_at = NOW()
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid`,
        [principal.tenantId, clientId, id, channel, planned, tz, pillar?.id ?? null, objective, campaign],
      );
      const row = await this.slot(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_calendar_slot_updated', `content_calendar:${id}`, row);
      return { ok: true, row };
    });
  }

  async deleteSlot(staff: StaffJwtPayload | undefined, slotId: string, query: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, query.client_id);
    const id = uuid('slot_id', slotId);
    return this.write(principal, clientId, async (client) => {
      const before = await this.slot(client, principal.tenantId, clientId, id, true);
      if (before.status === 'approved') throw new PlanningError('slot_approved', 409);
      const used = await client.query('SELECT 1 FROM content_items WHERE tenant_id = $1::uuid AND calendar_id = $2::uuid LIMIT 1', [
        principal.tenantId, id,
      ]);
      if (used.rowCount) throw new PlanningError('slot_has_content', 409);
      await client.query('DELETE FROM content_calendar WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid', [
        principal.tenantId, clientId, id,
      ]);
      await this.audit(client, principal, 'content_calendar_slot_deleted', `content_calendar:${id}`, { deleted: true });
      return { ok: true };
    });
  }

  /**
   * Writes the proposed slots as 'proposed' and never approves them. A range that already has slots for the client on a
   * chosen channel is refused, unless replace_proposed is true: then only unapproved 'proposed' slots without content
   * are deleted first. Approved slots stay.
   */
  async proposeCalendar(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    if (Array.isArray(body.channels)) body.channels.forEach((c) => channelToDb(c));
    const dateFrom = day('date_from', body.date_from);
    const dateTo = day('date_to', body.date_to);
    const tz = zone(body.timezone);
    const replace = body.replace_proposed === true;
    return this.write(principal, clientId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `content_calendar_propose:${principal.tenantId}:${clientId}`,
      ]);
      const campaign = await this.campaign(client, principal.tenantId, clientId, body.campaign_ref);
      const pillars = await client.query(
        `SELECT id::text AS id, name, objective, target_share FROM content_pillars
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND status = 'active'`,
        [principal.tenantId, clientId],
      );
      if (pillars.rowCount === 0) throw new PlanningError('no_active_pillar', 409);
      const season = await client.query(
        `SELECT date_from::text AS date_from, date_to::text AS date_to, label FROM meta_seasonality_calendar
         WHERE tenant_id = $1::uuid AND (client_id IS NULL OR client_id = $2::uuid) AND date_from <= $4::date AND date_to >= $3::date
         ORDER BY date_from`,
        [principal.tenantId, clientId, dateFrom, dateTo],
      );
      const slots = buildProposal({
        date_from: dateFrom,
        date_to: dateTo,
        timezone: tz,
        channels: body.channels,
        posts_per_week: body.posts_per_week,
        post_times: body.post_times,
        weekdays: body.weekdays,
        pillars: pillars.rows.map((r) => ({ ...r, target_share: r.target_share === null ? null : Number(r.target_share) })) as ProposalPillar[],
        seasonality: season.rows,
        campaign_ref: campaign,
      });
      const rangeStart = zonedMidnight(dateFrom, tz);
      const endLocal = zonedMidnight(nextDay(dateTo), tz);
      const channels = (body.channels as string[]).map((c) => channelToDb(c));
      let replaced = 0;
      if (replace) {
        const deleted = await client.query(
          `DELETE FROM content_calendar c WHERE c.tenant_id = $1::uuid AND c.client_id = $2::uuid AND c.status = 'proposed'
             AND c.channel = ANY($3::text[]) AND c.planned_at >= $4 AND c.planned_at < $5
             AND NOT EXISTS (SELECT 1 FROM content_items i WHERE i.calendar_id = c.id)`,
          [principal.tenantId, clientId, channels, rangeStart, endLocal],
        );
        replaced = deleted.rowCount ?? 0;
      }
      const existing = await client.query(
        `SELECT count(*)::int AS n FROM content_calendar WHERE tenant_id = $1::uuid AND client_id = $2::uuid
           AND channel = ANY($3::text[]) AND planned_at >= $4 AND planned_at < $5`,
        [principal.tenantId, clientId, channels, rangeStart, endLocal],
      );
      if (existing.rows[0].n > 0 && !replace) throw new PlanningError('calendar_range_not_empty', 409);
      const occupied = await client.query(
        `SELECT channel, planned_at FROM content_calendar
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND channel = ANY($3::text[])
           AND planned_at >= $4 AND planned_at < $5`,
        [principal.tenantId, clientId, channels, rangeStart, endLocal],
      );
      const taken = new Set(occupied.rows.map((row) => `${row.channel}|${new Date(row.planned_at as string).toISOString()}`));
      const ids: string[] = [];
      for (const slot of slots) {
        const channel = channelToDb(slot.channel);
        const key = `${channel}|${new Date(slot.planned_at).toISOString()}`;
        if (taken.has(key)) continue;
        taken.add(key);
        const id = randomUUID();
        ids.push(id);
        await client.query(
          `INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, timezone, pillar_id, objective, campaign_ref,
             status, created_by)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8, $9, 'proposed', $10)`,
          [id, principal.tenantId, clientId, channel, new Date(slot.planned_at), tz, slot.pillar_id, slot.objective,
            campaign, principal.userId],
        );
      }
      const written = await client.query(`${SLOT_SELECT} AND c.id = ANY($3::uuid[]) ORDER BY c.planned_at, c.channel`, [
        principal.tenantId, clientId, ids,
      ]);
      const labels = new Map(slots.map((s) => [`${s.channel}|${s.planned_at}`, s.seasonality]));
      const rows = written.rows.map((r) => {
        const out = slotOut(r);
        return { ...out, seasonality: labels.get(`${out.channel}|${out.planned_at}`) ?? [] };
      });
      await this.audit(client, principal, 'content_calendar_proposed', `client:${clientId}`, {
        count: rows.length, replaced, date_from: dateFrom, date_to: dateTo,
      });
      return { ok: true, slots: rows, count: rows.length, replaced, status: 'proposed', approved: 0 };
    });
  }

  /** Approves slots: status 'approved', approved_by = the signed-in user, approved_at = now. All or nothing. */
  async approveCalendar(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    if (!Array.isArray(body.slot_ids) || body.slot_ids.length === 0) throw new PlanningError('invalid_value', 400, 'slot_ids');
    const ids = body.slot_ids.map((s) => uuid('slot_ids', s));
    if (new Set(ids).size !== ids.length) throw new PlanningError('invalid_value', 400, 'slot_ids');
    return this.write(principal, clientId, async (client) => {
      const found = await client.query(
        `SELECT id::text AS id, status FROM content_calendar
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = ANY($3::uuid[]) FOR UPDATE`,
        [principal.tenantId, clientId, ids],
      );
      if (found.rowCount !== ids.length) throw new NotFoundException({ error: 'slot_not_found' });
      const pending = found.rows.filter((r) => r.status !== 'approved').map((r) => r.id as string);
      if (pending.length) {
        await client.query(
          `UPDATE content_calendar SET status = 'approved', approved_by = $4, approved_at = NOW(), updated_at = NOW()
           WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = ANY($3::uuid[])`,
          [principal.tenantId, clientId, pending, principal.userId],
        );
        for (const id of pending) {
          await this.audit(client, principal, 'content_calendar_slot_approved', `content_calendar:${id}`, {
            status: 'approved', approved_by: principal.userId,
          });
        }
      }
      const rows = await client.query(`${SLOT_SELECT} AND c.id = ANY($3::uuid[]) ORDER BY c.planned_at, c.channel`, [
        principal.tenantId, clientId, ids,
      ]);
      return { ok: true, rows: rows.rows.map(slotOut) };
    });
  }

  private async slot(client: PoolClient, tenantId: string, clientId: string, id: string, lock = false) {
    const result = await client.query(`${SLOT_SELECT} AND c.id = $3::uuid${lock ? ' FOR UPDATE OF c' : ''}`, [tenantId, clientId, id]);
    if (result.rowCount === 0) throw new NotFoundException({ error: 'slot_not_found' });
    return slotOut(result.rows[0]);
  }

  // ---- templates -----------------------------------------------------------------------------------------------

  async listTemplates(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    const pillarId = query.pillar_id ? uuid('pillar_id', query.pillar_id) : null;
    const channel = query.channel ? channelToDb(query.channel) : null;
    return this.read(principal, clientId, async (q) => {
      const result = await q(
        `${TEMPLATE_SELECT} AND ($3::uuid IS NULL OR i.pillar_id = $3::uuid) AND ($4::text IS NULL OR i.channel = $4)
         ORDER BY i.created_at`,
        [principal.tenantId, clientId, pillarId, channel],
      );
      return { ok: true, rows: result.rows.map(templateOut), access: this.access(principal) };
    });
  }

  async createTemplate(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const channel = channelToDb(body.channel);
    const format = choice('format', body.format, FORMATS);
    const caption = text('caption', body.caption, 5000, false);
    const script = text('script', body.script, 20000, false);
    if (body.pillar_id == null) throw new PlanningError('required', 400, 'pillar_id');
    return this.write(principal, clientId, async (client) => {
      const pillar = await this.activePillar(client, principal.tenantId, clientId, body.pillar_id);
      const id = randomUUID();
      await client.query(
        `INSERT INTO content_items (id, tenant_id, client_id, pillar_id, is_template, channel, format, caption, script, status, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, true, $5, $6, $7, $8, 'draft', $9)`,
        [id, principal.tenantId, clientId, pillar?.id, channel, format, caption, script, principal.userId],
      );
      const row = await this.template(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_template_created', `content_item:${id}`, row);
      return { ok: true, row };
    });
  }

  async updateTemplate(staff: StaffJwtPayload | undefined, templateId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const id = uuid('template_id', templateId);
    return this.write(principal, clientId, async (client) => {
      const before = await this.template(client, principal.tenantId, clientId, id, true);
      if (before.status !== 'draft') throw new PlanningError('template_archived', 409);
      if (!('channel' in body) && before.channel == null) throw new PlanningError('required', 400, 'channel');
      const channel = 'channel' in body ? channelToDb(body.channel) : channelToDb(before.channel);
      const format = 'format' in body ? choice('format', body.format, FORMATS) : String(before.format);
      const caption = 'caption' in body ? text('caption', body.caption, 5000, false) : (before.caption as string | null);
      const script = 'script' in body ? text('script', body.script, 20000, false) : (before.script as string | null);
      let pillarId = before.pillar_id as string;
      if ('pillar_id' in body) pillarId = String((await this.activePillar(client, principal.tenantId, clientId, body.pillar_id))?.id);
      await client.query(
        `UPDATE content_items SET channel = $4, format = $5, caption = $6, script = $7, pillar_id = $8::uuid, updated_at = NOW()
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid AND is_template`,
        [principal.tenantId, clientId, id, channel, format, caption, script, pillarId],
      );
      const row = await this.template(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_template_updated', `content_item:${id}`, row);
      return { ok: true, row };
    });
  }

  async archiveTemplate(staff: StaffJwtPayload | undefined, templateId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    const id = uuid('template_id', templateId);
    return this.write(principal, clientId, async (client) => {
      await this.template(client, principal.tenantId, clientId, id, true);
      await client.query(
        `UPDATE content_items SET status = 'archived', updated_at = NOW()
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid AND is_template`,
        [principal.tenantId, clientId, id],
      );
      const row = await this.template(client, principal.tenantId, clientId, id);
      await this.audit(client, principal, 'content_template_archived', `content_item:${id}`, row);
      return { ok: true, row };
    });
  }

  private async template(client: PoolClient, tenantId: string, clientId: string, id: string, lock = false) {
    const result = await client.query(`${TEMPLATE_SELECT} AND i.id = $3::uuid${lock ? ' FOR UPDATE OF i' : ''}`, [tenantId, clientId, id]);
    if (result.rowCount === 0) throw new NotFoundException({ error: 'template_not_found' });
    return templateOut(result.rows[0]);
  }

  private access(principal: MetaPrincipal) {
    return { can_manage: principal.caps.has(CALENDAR_MANAGE_CAP), scope: principal.tenantWide ? 'tenant' : 'assigned' };
  }
}

type Query = (sql: string, values: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;

function nextDay(dayText: string): string {
  const [y, m, d] = dayText.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
