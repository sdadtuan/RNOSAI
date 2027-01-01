import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';
import {
  CHANGE_TYPE_BY_ACTION,
  ChangeRequestError,
  ObjectLevel,
  ObjectLockedError,
  crCoreEnabled,
} from '../campaign-writes/change-requests';
import { createChangeRequestInTx } from '../campaign-writes/change-requests.repository';
import { AppConfigService } from '../config/app-config.service';
import { queryWithMetaTenant, runWithMetaTenant, withMetaTenantTransaction } from '../meta-alerts/meta-tenant-scope';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { Gd3InternalClient } from './meta-gd3-forward';
import { gd3FlagOn } from './meta-gd3-routes';
import { TENANT_WIDE_SCOPE } from './meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from './meta-principal.service';
import PARAMS from './policy-params.generated.json';
import { runtimeFlagOn } from '../feature-flags/feature-flag-overlay';

const FLAG = 'PTT_META_AGENT_RECOMMENDATIONS_ENABLED';
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
export const REC_VIEW_CAP = 'meta_agent_rec:view';
export const REC_DECIDE_CAP = 'meta_agent_rec:decide';
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const STATUSES = new Set(['chờ duyệt', 'hết hạn', 'accepted_manual', 'từ chối', 'hoãn']);
const DECISIONS = ['accept', 'edit_accept', 'reject', 'postpone'];
/** Policy DENY is REJECTED_BY_POLICY (spec v2.6 section 3.8): only a rejection can still be recorded. */
const POLICY_DENY = 'DENY';
// Read-only columns the ops-web screens show. Nothing here is written back to Meta.
const READ_COLUMNS = `r.id, r.client_id, c.name AS client_name, r.ad_account_id, r.type, r.object_id, r.action,
       r.reason, r.expected_impact, r.confidence, r.risk_level, r.playbook_code, r.status, r.expires_at,
       r.created_at, r.weak_label, (r.expires_at <= now()) AS expired`;
const FROM_ROWS = `FROM meta_recommendations r
       LEFT JOIN clients c ON c.id = r.client_id AND c.tenant_id = r.tenant_id`;
/** meta_recommendations has the strict GĐ3 policy (S2-4): app.tenant_id is set whatever the RLS flag says. */
const TENANT_GUC = { alwaysTenant: true } as const;

type PolicyView = { decision: string; explanation: string };
type Param = { key: string; value: unknown };

/** policy_params keys for the feedback form. Neither is in spec v2.6 or policy_params yet (open question). */
export const FEEDBACK_REASON_CODES_KEY = 'feedback.reason_codes';
export const FEEDBACK_COMMENT_MAX_KEY = 'feedback.comment_max_chars';

export type FeedbackRules = { reason_codes: string[] | null; comment_max_chars: number | null };

/**
 * FR-6.5 asks for a reason "from a list", but no list exists yet: null means free text.
 * No comment length is set either: null means no limit. Neither value is invented here.
 */
export function feedbackRules(params: readonly Param[] = PARAMS as Param[]): FeedbackRules {
  const codes = params.find((row) => row.key === FEEDBACK_REASON_CODES_KEY)?.value;
  const max = params.find((row) => row.key === FEEDBACK_COMMENT_MAX_KEY)?.value;
  const list = Array.isArray(codes) ? codes.map((code) => String(code).trim()).filter(Boolean) : [];
  const limit = Number(max);
  return {
    reason_codes: list.length ? list : null,
    comment_max_chars: max != null && Number.isInteger(limit) && limit > 0 ? limit : null,
  };
}

export function checkFeedbackText(
  decision: string,
  body: { reason_code?: string; comment?: string },
  rules: FeedbackRules,
): string | null {
  const reason = (body.reason_code ?? '').trim();
  if (decision === 'reject' && !reason) return 'reason_required';
  if (reason && rules.reason_codes && !rules.reason_codes.includes(reason)) return 'reason_unknown';
  if (rules.comment_max_chars != null && [...(body.comment ?? '')].length > rules.comment_max_chars) return 'comment_too_long';
  return null;
}

export function recommendationsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(FLAG, env, TRUTHY.has((env[FLAG] ?? '').trim().toLowerCase()));
}

/** The cr_api policy-check route needs CR core and the executor flag; with either off Nest does not call it. */
export function policyCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return crCoreEnabled((name) => env[name]) && gd3FlagOn('executor', env);
}

@Injectable()
export class RecommendationsService implements OnModuleDestroy {
  private pool: Pool | null = null;
  private readonly logger = new Logger(RecommendationsService.name);
  private readonly gd3: Gd3InternalClient;

  /** policy_params export. A spec may swap it to prove a configured list or limit is enforced. */
  params: readonly Param[] = PARAMS as Param[];

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
    @Optional() gd3?: Gd3InternalClient,
  ) {
    this.gd3 = gd3 ?? new Gd3InternalClient();
  }

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  /** Flag, then who is calling, then the cap. Caps come from the server, never from a header. */
  private async authorize(
    staff: StaffJwtPayload | undefined,
    needed: string,
  ): Promise<{ principal: MetaPrincipal } | { error: string }> {
    if (!recommendationsEnabled()) return { error: 'recommendations_disabled' };
    const principal = await this.principals.resolve(staff);
    if (!principal.caps.has(needed)) throw new ForbiddenException({ error: 'missing_cap' });
    return { principal };
  }

  /** Extra predicate that limits rows to the clients the caller may see. Empty for tenant-wide roles. */
  private scopeSql(principal: MetaPrincipal, column: string, values: unknown[]): string {
    if (principal.tenantWide) return '';
    values.push([...principal.clientIds]);
    return ` AND ${column} = ANY($${values.length}::uuid[])`;
  }

  async list(
    staff: StaffJwtPayload | undefined,
    query: { status?: string; client_id?: string } = {},
  ): Promise<{
    ok: boolean;
    error?: string;
    rows?: unknown[];
    access?: { can_decide: boolean; scope: string };
    feedback_rules?: FeedbackRules;
  }> {
    const gate = await this.authorize(staff, REC_VIEW_CAP);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const status = (query.status ?? '').trim();
    const clientId = (query.client_id ?? '').trim();
    if (status && !STATUSES.has(status)) return { ok: false, error: 'status_unknown' };
    if (clientId && !UUID.test(clientId)) return { ok: false, error: 'client_id_invalid' };
    const access = {
      can_decide: principal.caps.has(REC_DECIDE_CAP),
      scope: principal.tenantWide ? 'tenant' : 'assigned',
    };

    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.assertClientInScope(principal, clientId);
      const feedback_rules = feedbackRules(this.params);
      if (!principal.tenantWide && principal.clientIds.length === 0) return { ok: true, rows: [], access, feedback_rules };
      const values: unknown[] = [principal.tenantId];
      let where = 'r.tenant_id = $1::uuid';
      if (status) {
        values.push(status);
        where += ` AND r.status = $${values.length}`;
      }
      if (clientId) {
        values.push(clientId);
        where += ` AND r.client_id = $${values.length}::uuid`;
      }
      where += this.scopeSql(principal, 'r.client_id', values);
      const result = await queryWithMetaTenant(
        this.db,
        `SELECT ${READ_COLUMNS}
         ${FROM_ROWS}
         WHERE ${where}
         ORDER BY r.created_at DESC, r.id`,
        values,
        TENANT_GUC,
      );
      const rows = result.rows as Array<Record<string, unknown> & { id: string }>;
      const policy = await this.latestPolicy(
        principal.tenantId,
        rows.map((row) => row.id),
      );
      return {
        ok: true,
        rows: rows.map((row) => this.present(row, policy.get(row.id) ?? null, principal)),
        access,
        feedback_rules,
      };
    });
  }

  /** A client outside the caller's scope is a 403, never a silently empty list. */
  private async assertClientInScope(principal: MetaPrincipal, clientId: string): Promise<void> {
    if (!principal.tenantWide) {
      if (!principal.clientIds.includes(clientId.toLowerCase()) && !principal.clientIds.includes(clientId)) {
        throw new ForbiddenException({ error: 'client_scope_denied' });
      }
      return;
    }
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT 1 FROM clients WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [clientId, principal.tenantId],
      TENANT_GUC,
    );
    if ((result.rowCount ?? 0) < 1) throw new ForbiddenException({ error: 'client_scope_denied' });
  }

  /**
   * `can_decide` = the caller may decide and the row is pending and unexpired. A policy DENY row stays decidable
   * only as a reject: the UI hides accept/postpone for DENY and the API refuses them (`rejected_by_policy`).
   */
  private present(row: Record<string, unknown>, policy: PolicyView | null, principal: MetaPrincipal) {
    const expired = Boolean(row.expired);
    const canDecide = principal.caps.has(REC_DECIDE_CAP) && row.status === 'chờ duyệt' && !expired;
    const { expired: _expired, ...rest } = row;
    void _expired;
    return { ...rest, policy, can_decide: canDecide };
  }

  /** Latest simulate-stage policy result per recommendation. A missing table means "not evaluated". */
  private async latestPolicy(tenantId: string, ids: string[]): Promise<Map<string, PolicyView>> {
    const out = new Map<string, PolicyView>();
    if (ids.length === 0) return out;
    const exists = await queryWithMetaTenant(this.db, `SELECT to_regclass('public.meta_policy_evaluations') AS t`);
    if (!(exists.rows[0] as { t: string | null } | undefined)?.t) return out;
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT DISTINCT ON (recommendation_id) recommendation_id::text AS recommendation_id, decision, explanation
       FROM meta_policy_evaluations
       WHERE tenant_id = $1::uuid AND stage = 'simulate' AND recommendation_id = ANY($2::uuid[])
       ORDER BY recommendation_id, evaluated_at DESC`,
      [tenantId, ids],
      TENANT_GUC,
    );
    for (const row of result.rows as Array<{ recommendation_id: string; decision: string; explanation: string }>) {
      out.set(row.recommendation_id, { decision: row.decision, explanation: row.explanation });
    }
    return out;
  }

  async detail(
    staff: StaffJwtPayload | undefined,
    id: string,
  ): Promise<{ ok: boolean; error?: string; row?: unknown }> {
    const gate = await this.authorize(staff, REC_VIEW_CAP);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    if (!UUID.test(id)) return { ok: false, error: 'id_invalid' };
    return runWithMetaTenant(principal.tenantId, async () => {
      const values: unknown[] = [id, principal.tenantId];
      const scope = this.scopeSql(principal, 'r.client_id', values);
      const result = await queryWithMetaTenant(
        this.db,
        `SELECT ${READ_COLUMNS}, r.evidence, r.measurement_method
         ${FROM_ROWS}
         WHERE r.id = $1::uuid AND r.tenant_id = $2::uuid${scope}`,
        values,
        TENANT_GUC,
      );
      const row = result.rows[0] as (Record<string, unknown> & { id: string }) | undefined;
      // Another tenant's row and another client's row look the same as a row that does not exist.
      if (!row) throw new NotFoundException({ error: 'not_found' });
      const policy = await this.latestPolicy(principal.tenantId, [row.id]);
      return { ok: true, row: this.present(row, policy.get(row.id) ?? null, principal) };
    });
  }

  async kpi(staff: StaffJwtPayload | undefined): Promise<{ ok: boolean; error?: string; rows?: unknown[] }> {
    const gate = await this.authorize(staff, REC_VIEW_CAP);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => {
      if (!principal.tenantWide && principal.clientIds.length === 0) return { ok: true, rows: [] };
      const values: unknown[] = [principal.tenantId];
      const scope = this.scopeSql(principal, 'r.client_id', values);
      const result = await queryWithMetaTenant(
        this.db,
        `SELECT f.decision, count(*)::int AS n
         FROM meta_recommendation_feedback f
         JOIN meta_recommendations r ON r.tenant_id = f.tenant_id AND r.id = f.recommendation_id
         WHERE f.tenant_id = $1::uuid${scope}
         GROUP BY f.decision`,
        values,
        TENANT_GUC,
      );
      return { ok: true, rows: result.rows };
    });
  }

  async feedback(
    staff: StaffJwtPayload | undefined,
    id: string,
    body: { decision?: string; reason_code?: string; comment?: string },
  ): Promise<{
    ok: boolean;
    error?: string;
    status?: string;
    change_request_id?: string;
    created?: boolean;
    change_request_skipped?: string;
    change_request_status?: string;
    change_request_policy?: 'pending';
  }> {
    const gate = await this.authorize(staff, REC_DECIDE_CAP);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const decision = (body.decision ?? '').trim();
    if (!DECISIONS.includes(decision)) return { ok: false, error: 'decision_unknown' };
    const textError = checkFeedbackText(decision, body, feedbackRules(this.params));
    if (textError) return { ok: false, error: textError };
    if (!UUID.test(id)) return { ok: false, error: 'id_invalid' };

    const status = decision === 'reject' ? 'từ chối' : decision === 'postpone' ? 'hoãn' : 'accepted_manual';
    const manual =
      status === 'accepted_manual'
        ? { kind: 'manual_ads_manager', waiting_on: 'Q-N2', summary: 'Người phụ trách tự làm trên Ads Manager' }
        : null;

    const decided = await runWithMetaTenant(principal.tenantId, () =>
      withMetaTenantTransaction(this.db, principal.tenantId, async (client) => {
        // Lock the row first, so a double click or two staff cannot both decide it.
        const values: unknown[] = [id, principal.tenantId];
        const scope = this.scopeSql(principal, 'client_id', values);
        const found = await client.query(
          `SELECT status, (expires_at <= now()) AS expired
           FROM meta_recommendations
           WHERE id = $1::uuid AND tenant_id = $2::uuid${scope}
           FOR UPDATE`,
          values,
        );
        const row = found.rows[0] as { status: string; expired: boolean } | undefined;
        if (!row) throw new NotFoundException({ error: 'not_found' });
        if (row.status !== 'chờ duyệt') throw new ConflictException({ error: 'not_pending' });
        if (row.expired) throw new ConflictException({ error: 'recommendation_expired' });
        if (decision !== 'reject') {
          const exists = await client.query(`SELECT to_regclass('public.meta_policy_evaluations') AS t`);
          if ((exists.rows[0] as { t: string | null } | undefined)?.t) {
            const policy = await client.query(
              `SELECT decision FROM meta_policy_evaluations
               WHERE tenant_id = $1::uuid AND recommendation_id = $2::uuid AND stage = 'simulate'
               ORDER BY evaluated_at DESC LIMIT 1`,
              [principal.tenantId, id],
            );
            if ((policy.rows[0] as { decision?: string } | undefined)?.decision === POLICY_DENY) {
              throw new ConflictException({ error: 'rejected_by_policy' });
            }
          }
        }
        const updated = await client.query(
          `UPDATE meta_recommendations SET status = $3
           WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'chờ duyệt'
             AND (expires_at IS NULL OR expires_at > now())`,
          [id, principal.tenantId, status],
        );
        if ((updated.rowCount ?? 0) < 1) throw new ConflictException({ error: 'not_pending' });
        await client.query(
          `INSERT INTO meta_recommendation_feedback
             (id, tenant_id, recommendation_id, decision, reason_code, comment, decided_by, manual_task)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::jsonb)`,
          [
            randomUUID(),
            principal.tenantId,
            id,
            decision,
            body.reason_code ?? null,
            body.comment ?? '',
            principal.userId,
            manual ? JSON.stringify(manual) : null,
          ],
        );
        if (status !== 'accepted_manual' || !crCoreEnabled()) return { ok: true, status };
        return { ok: true, status, ...(await this.draftChangeRequest(client, principal, id)) };
      }, TENANT_GUC),
    );
    if (!('change_request_id' in decided) || !decided.change_request_id || !policyCheckEnabled()) return decided;
    return { ...decided, ...(await this.policyCheck(principal, decided.change_request_id)) };
  }

  /**
   * S2-1: after the decision has committed, the DRAFT goes through the create-stage policy check in ptt_meta/cr_api.py
   * (signed like MetaGd3Service). A failure never undoes the decision: the CR stays DRAFT and the answer says
   * `change_request_policy: 'pending'`.
   */
  private async policyCheck(
    principal: MetaPrincipal,
    crId: string,
  ): Promise<{ change_request_status: string } | { change_request_policy: 'pending' }> {
    try {
      const reply = await this.gd3.forward('POST', `/change-requests/${crId}/policy-check`, {}, {}, {
        tenant: principal.tenantId,
        client: '',
        clientScope: principal.tenantWide ? TENANT_WIDE_SCOPE : [...principal.clientIds].sort(),
        actor: principal.userId,
        kind: 'staff',
        requestId: randomUUID(),
      });
      const status = (reply.body as { status?: unknown } | null)?.status;
      if (reply.status === 200 && typeof status === 'string') return { change_request_status: status };
      const code = (reply.body as { error?: unknown } | null)?.error;
      this.logger.warn(`policy check pending for change request ${crId}: HTTP ${reply.status}${typeof code === 'string' ? ` ${code}` : ''}`);
    } catch (err) {
      this.logger.warn(`policy check pending for change request ${crId}: ${(err as Error)?.name ?? 'error'}`);
    }
    return { change_request_policy: 'pending' };
  }

  /**
   * GĐ3 D2, flag PTT_META_AGENT_CR_CORE_ENABLED only: an accepted recommendation also becomes a DRAFT
   * ChangeRequest in the same transaction. edit_accept uses the stored action (no edited payload yet).
   * A locked object rolls the whole decision back with 409.
   */
  private async draftChangeRequest(
    client: PoolClient,
    principal: MetaPrincipal,
    id: string,
  ): Promise<{ change_request_id?: string; created?: boolean; change_request_skipped?: string }> {
    const found = await client.query(
      `SELECT client_id::text AS client_id, ad_account_id, type, object_id, action, evidence, risk_level, playbook_code
       FROM meta_recommendations WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [id, principal.tenantId],
    );
    const rec = found.rows[0] as RecommendationForCr | undefined;
    if (!rec) throw new NotFoundException({ error: 'not_found' });
    const objectLevel = recommendationObjectLevel(rec.type, rec.playbook_code);
    if (!objectLevel) return { change_request_skipped: 'object_level_unknown' };
    const action = (rec.action ?? {}) as { old?: unknown; new?: unknown };
    const campaignId = objectLevel === 'campaign' ? null : recommendationCampaignId(rec.action, rec.evidence);
    try {
      const result = await createChangeRequestInTx(client, {
        tenant_id: principal.tenantId,
        client_id: rec.client_id,
        submitted_by: principal.userId,
        source: 'human',
        idempotency_key: `rec:${id}`,
        items: [{ object_level: objectLevel, object_id: rec.object_id, old_value: action.old ?? null, new_value: action.new ?? null }],
        action: rec.type,
        recommendation_id: id,
        risk_level: CR_RISK_LEVELS.has(rec.risk_level) ? rec.risk_level : null,
        precondition: recommendationPrecondition(rec.type, action.old),
        diff: rec.action,
        ad_account_id: rec.ad_account_id,
        campaign_id: campaignId,
      });
      return { change_request_id: result.change_request.id, created: result.created };
    } catch (err) {
      if (err instanceof ObjectLockedError) throw new ConflictException({ error: 'object_locked', cr_id: err.heldBy });
      if (err instanceof ChangeRequestError && err.code === 'change_type_unknown') {
        return { change_request_skipped: 'action_unknown' };
      }
      throw err;
    }
  }
}

/**
 * GĐ3 D8 (Q2): a CR drafted from a recommendation stores its precondition as {field: value}, the field being the
 * change_type of the action (daily_budget / status / name). No old value -> null. Older CRs keep their scalar
 * precondition; the executor reads both forms.
 */
export function recommendationPrecondition(type: string, old: unknown): Record<string, unknown> | null {
  if (old === null || old === undefined) return null;
  const field = CHANGE_TYPE_BY_ACTION[type];
  return field ? { [field]: old } : null;
}

type RecommendationForCr = {
  client_id: string;
  ad_account_id: string;
  type: string;
  object_id: string;
  action: unknown;
  evidence?: unknown;
  risk_level: string;
  playbook_code: string;
};

/** meta_recommendations.risk_level also allows 'chua_cau_hinh', which is not a CR risk level. */
const CR_RISK_LEVELS = new Set(['R2', 'R3', 'R4']);

/**
 * Proposal (not in spec): which Meta object a recommendation acts on, by type then playbook.
 * PB-04 allocate_budget moves budget between several objects and has no single level yet: skipped.
 */
export const RECOMMENDATION_OBJECT_LEVEL: Readonly<Record<string, ObjectLevel>> = {
  pause_adset: 'adset',
  'PB-02': 'adset',
  pause_review: 'adset',
  'PB-13': 'adset',
  pause_ad: 'ad',
  'PB-03': 'ad',
  increase_budget: 'campaign',
  decrease_budget: 'campaign',
  budget: 'campaign',
  'FR-6.1': 'campaign',
};

export function recommendationObjectLevel(type: string, playbookCode: string): ObjectLevel | null {
  return RECOMMENDATION_OBJECT_LEVEL[type] ?? RECOMMENDATION_OBJECT_LEVEL[playbookCode] ?? null;
}

/**
 * Parent campaign id stored on a recommendation (action or evidence JSONB), if present as a non-empty string.
 * Never queries Meta or guesses from object_id.
 */
export function recommendationCampaignId(action: unknown, evidence: unknown): string | null {
  for (const bag of [action, evidence]) {
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue;
    const record = bag as Record<string, unknown>;
    for (const key of ['campaign_id', 'external_campaign_id']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  return null;
}
