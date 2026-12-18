import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { maskText, maskValue } from './meta-agent-log-mask';
import { MetaConsoleBase, UUID_RE } from './meta-console.base';
import { C21_CAPS, C21_FLAGS, numberOrNull, paramValue, rate } from './meta-insights.base';
import type { MetaPrincipal } from './meta-principal.service';
import { capState, worstState, type Param } from './settings.service';
import PARAMS from './policy-params.generated.json';

const LIMIT = 200;
const MEMORY_KINDS = new Set(['goal', 'banned_term_ref', 'seasonality_ref', 'experiment_ref', 'decision']);
/** Kinds that carry what was proposed or decided: hidden from callers who may not see proposals. */
const PROPOSAL_KINDS = new Set(['decision']);
const REC_VIEW = 'meta_agent_rec:view';
const MEMORY_READ = 'meta_agent_memory:read';

type Staff = StaffJwtPayload | undefined;
type Query = { client_id?: string; kind?: string };
type Row = Record<string, unknown>;
type ReportWeek = { from: string; to: string; prevFrom: string; prevTo: string };

/** A number or a short word from `action.old` / `action.new`; objects and arrays are never passed on. */
function primitive(value: unknown): string | number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) return maskText(value.trim()).slice(0, 80);
  return null;
}

/** A payload's one-line summary, masked. Never the whole JSON. */
function summaryOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  for (const key of ['summary', 'text', 'label', 'value']) {
    const raw = record[key];
    if (typeof raw === 'string' && raw.trim()) return maskText(raw.trim());
    if (typeof raw === 'number') return String(raw);
  }
  return null;
}

/**
 * C21 pages (trust, shadow, backtest, agent health, chat, memory, client report, dashboard card).
 * Read only: nothing here writes to the database, to Meta, or calls a real LLM. Flag first, then the
 * session (MetaPrincipalService), then the cap; the client filter and the tenant come from the server.
 */
@Injectable()
export class MetaInsightsService {
  /** policy_params export. A spec may swap it to prove what happens when a key is missing. */
  params: readonly Param[] = PARAMS as Param[];

  constructor(private readonly base: MetaConsoleBase) {}

  private value(key: string): unknown {
    return paramValue(this.params, key);
  }

  private settings(keys: string[]): Array<{ key: string; value: unknown }> {
    return keys.map((key) => ({ key, value: this.value(key) }));
  }

  private clientParam(query: Query): string {
    const clientId = (query.client_id ?? '').trim();
    if (clientId && !UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    return clientId;
  }

  /** `t.tenant_id = $1 [AND t.client_id = $n] [AND t.client_id = ANY(assigned)]`. */
  private where(principal: MetaPrincipal, alias: string, clientId: string, values: unknown[]): string {
    let where = `${alias}.tenant_id = $1::uuid`;
    if (clientId) {
      values.push(clientId);
      where += ` AND ${alias}.client_id = $${values.length}::uuid`;
    }
    return where + this.base.scopeSql(principal, `${alias}.client_id`, values);
  }

  /** First day of the current month in `llm.cap_timezone` (same window as the LLM tab). */
  private monthStart(values: unknown[]): string {
    const tz = this.value('llm.cap_timezone');
    if (typeof tz !== 'string' || !tz) return `date_trunc('month', current_date)::date`;
    values.push(tz);
    return `date_trunc('month', (now() AT TIME ZONE $${values.length}))::date`;
  }

  private access(principal: MetaPrincipal) {
    return { scope: principal.tenantWide ? 'tenant' : 'assigned' };
  }

  private async open(staff: Staff, flag: string, disabled: string, cap: string) {
    return this.base.authorize(staff, flag, disabled, cap);
  }

  async trust(staff: Staff, query: Query = {}) {
    const gate = await this.open(staff, C21_FLAGS.trust, 'trust_disabled', C21_CAPS.trust);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = this.clientParam(query);
    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.base.assertClientInScope(principal, clientId);
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      const where = this.where(principal, 't', clientId, values);
      const rows = await queryWithMetaTenant(
        this.base.db,
        `SELECT * FROM (
           SELECT DISTINCT ON (t.client_id, t.ad_account_id, t.action_type)
                  t.id::text AS id, t.client_id::text AS client_id, c.name AS client_name, t.ad_account_id, t.action_type,
                  t.score_date::text AS score_date, t.acceptance_rate::text AS acceptance_rate,
                  t.improve_72h_rate::text AS improve_72h_rate, t.rollback_rate::text AS rollback_rate,
                  t.shadow_agreement_rate::text AS shadow_agreement_rate, t.n_acceptance, t.n_improvement, t.n_rollback,
                  t.n_decisions, t.n_shadow, t.n_shadow_no_action, t.score::text AS score, t.weak_indicator, t.eligible,
                  t.reason, t.cb11_marked, t.cb11_reason
           FROM meta_trust_scores t
           LEFT JOIN clients c ON c.id = t.client_id AND c.tenant_id = t.tenant_id
           WHERE ${where}
           ORDER BY t.client_id, t.ad_account_id, t.action_type, t.score_date DESC, t.id
         ) latest
         ORDER BY score_date DESC, client_id, ad_account_id, action_type
         LIMIT ${LIMIT}`,
        values,
      );
      return {
        ok: true,
        rows: (rows.rows as Row[]).map((row) => ({
          ...row,
          reason: maskText(String(row.reason ?? '')),
          cb11_reason: maskText(String(row.cb11_reason ?? '')),
        })),
        thresholds: this.settings([
          'trust_score.window_days',
          'trust_score.min_decisions',
          'trust_score.min_acceptance_rate',
          'trust_score.min_improvement_72h_rate',
          'trust_score.worsen_tolerance_pct',
        ]),
        max_level: this.value('autonomy.max_level'),
        clients,
        access: this.access(principal),
      };
    });
  }

  async shadow(staff: Staff, query: Query = {}) {
    const gate = await this.open(staff, C21_FLAGS.shadow, 'shadow_disabled', C21_CAPS.shadow);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = this.clientParam(query);
    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.base.assertClientInScope(principal, clientId);
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      const where = this.where(principal, 's', clientId, values);
      const rows = await queryWithMetaTenant(
        this.base.db,
        `SELECT s.id::text AS id, s.client_id::text AS client_id, c.name AS client_name, s.object_ref, s.action,
                s.proposed_at, (s.matched_decision_id IS NOT NULL) AS matched, s.agreement
         FROM meta_shadow_actions s
         LEFT JOIN clients c ON c.id = s.client_id AND c.tenant_id = s.tenant_id
         WHERE ${where}
         ORDER BY s.proposed_at DESC, s.id
         LIMIT ${LIMIT}`,
        values,
      );
      const sumValues: unknown[] = [principal.tenantId];
      const sumWhere = this.where(principal, 's', clientId, sumValues);
      const counted = await queryWithMetaTenant(
        this.base.db,
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE s.matched_decision_id IS NOT NULL)::int AS matched,
                count(*) FILTER (WHERE s.agreement IS TRUE)::int AS agreed,
                count(DISTINCT (s.proposed_at)::date)::int AS days
         FROM meta_shadow_actions s
         WHERE ${sumWhere}`,
        sumValues,
      );
      const sum = (counted.rows[0] ?? { total: 0, matched: 0, agreed: 0, days: 0 }) as {
        total: number;
        matched: number;
        agreed: number;
        days: number;
      };
      return {
        ok: true,
        rows: (rows.rows as Row[]).map((row) => ({ ...row, object_ref: maskText(String(row.object_ref ?? '')) })),
        summary: { ...sum, agreement: rate(sum.agreed, sum.matched) },
        thresholds: this.settings(['shadow.match_window_hours', 'shadow.min_days', 'shadow.min_agreement_rate']),
        clients,
        access: this.access(principal),
      };
    });
  }

  async backtest(staff: Staff, query: Query = {}) {
    const gate = await this.open(staff, C21_FLAGS.backtest, 'backtest_disabled', C21_CAPS.backtest);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = this.clientParam(query);
    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.base.assertClientInScope(principal, clientId);
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      const where = this.where(principal, 'b', clientId, values);
      const rows = await queryWithMetaTenant(
        this.base.db,
        `SELECT b.id::text AS id, b.client_id::text AS client_id, c.name AS client_name, b.ad_account_id,
                b.rule_or_playbook, b.code_version, b.period_start, b.period_end, b.metrics, b.passed, b.reason,
                b.l2_ready, b.run_at
         FROM meta_backtest_runs b
         LEFT JOIN clients c ON c.id = b.client_id AND c.tenant_id = b.tenant_id
         WHERE ${where}
         ORDER BY b.run_at DESC, b.id
         LIMIT ${LIMIT}`,
        values,
      );
      return {
        ok: true,
        rows: (rows.rows as Row[]).map((row) => ({
          ...row,
          metrics: maskValue(row.metrics),
          reason: maskText(String(row.reason ?? '')),
        })),
        thresholds: this.settings([
          'backtest.min_history_days',
          'backtest.min_agreement_rate',
          'backtest.max_false_positive_rate',
          'backtest.allow_cap_violations',
          'backtest.step_minutes',
          'backtest.max_steps',
        ]),
        max_level: this.value('autonomy.max_level'),
        clients,
        access: this.access(principal),
      };
    });
  }

  /** NFR-O.4: loop runs, roles, Verifier blocks and LLM cost of the session tenant, this month. */
  async agentHealth(staff: Staff) {
    const gate = await this.open(staff, C21_FLAGS.health, 'agent_health_disabled', C21_CAPS.health);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => {
      const q = async (build: (values: unknown[]) => string) => {
        const values: unknown[] = [principal.tenantId];
        const text = build(values);
        return (await queryWithMetaTenant(this.base.db, text, values)).rows as Row[];
      };
      const runs = await q(
        (v) => `SELECT status, count(*)::int AS n FROM meta_agent_runs
                WHERE tenant_id = $1::uuid AND started_at::date >= ${this.monthStart(v)}
                GROUP BY status ORDER BY status`,
      );
      const recent = await q(
        () => `SELECT id::text AS id, playbook_code, status, decision, started_at, finished_at, (error IS NOT NULL) AS failed
               FROM meta_agent_runs WHERE tenant_id = $1::uuid ORDER BY started_at DESC, id LIMIT 20`,
      );
      const roles = await q(
        (v) => `SELECT role_name, verdict, count(*)::int AS n FROM meta_agent_role_runs
                WHERE tenant_id = $1::uuid AND created_at::date >= ${this.monthStart(v)}
                GROUP BY role_name, verdict ORDER BY role_name, verdict`,
      );
      const verifier = await q(
        (v) => `SELECT report_kind, count(*)::int AS total, count(*) FILTER (WHERE NOT ok)::int AS blocked
                FROM meta_verifier_results
                WHERE tenant_id = $1::uuid AND created_at::date >= ${this.monthStart(v)}
                GROUP BY report_kind ORDER BY report_kind`,
      );
      const llm = await q(
        (v) => `SELECT role_name, usage_kind, count(*)::int AS calls, COALESCE(sum(cost_usd), 0)::text AS cost_usd
                FROM meta_llm_spend
                WHERE tenant_id = $1::uuid AND status IN ('reserved', 'posted') AND period_month = ${this.monthStart(v)}
                GROUP BY role_name, usage_kind ORDER BY role_name, usage_kind`,
      );
      const llmTotal = llm.reduce((sum, row) => sum + Number(row.cost_usd), 0);
      return {
        ok: true,
        runs,
        recent,
        roles,
        verifier,
        llm: { by_role: llm, tenant_month_usd: llmTotal.toFixed(4), tenant_month_cap_usd: numberOrNull(this.value('llm.tenant_monthly_cap_usd')) },
        access: this.access(principal),
      };
    });
  }

  private chatThresholds() {
    return {
      warn: numberOrNull(this.value('llm.cap_warn_ratio')),
      light_only: numberOrNull(this.value('llm.cap_light_only_ratio')),
      stop: numberOrNull(this.value('llm.cap_stop_ratio')),
    };
  }

  /** The caller's own chat quota per role this month (agents.role_monthly_cap_usd), never anyone else's. */
  private async chatQuota(principal: MetaPrincipal) {
    const caps = (this.value('agents.role_monthly_cap_usd') ?? null) as Record<string, unknown> | null;
    const values: unknown[] = [principal.tenantId, principal.userId];
    const month = this.monthStart(values);
    const spent = await queryWithMetaTenant(
      this.base.db,
      `SELECT role_name, COALESCE(sum(cost_usd), 0)::text AS spent_usd
       FROM meta_llm_spend
       WHERE tenant_id = $1::uuid AND user_id = $2 AND usage_kind = 'chat' AND status IN ('reserved', 'posted')
         AND period_month = ${month}
       GROUP BY role_name`,
      values,
    );
    const byRole = new Map((spent.rows as Array<{ role_name: string; spent_usd: string }>).map((row) => [row.role_name, row.spent_usd]));
    const thresholds = this.chatThresholds();
    const quota = principal.roles.map((role) => {
      const capUsd = caps ? numberOrNull(caps[role]) : null;
      const spentUsd = byRole.get(role) ?? '0';
      return { role, cap_usd: capUsd, spent_usd: spentUsd, ...capState(Number(spentUsd), capUsd, thresholds) };
    });
    return { quota, state: quota.length ? worstState(quota.map((row) => row.state)) : null, thresholds };
  }

  async chatInfo(staff: Staff) {
    const gate = await this.open(staff, C21_FLAGS.chat, 'chat_disabled', C21_CAPS.chat);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    return runWithMetaTenant(principal.tenantId, async () => ({
      ok: true,
      ...(await this.chatQuota(principal)),
      clients: await this.base.visibleClients(principal),
      mode: 'mock',
      model_selectable: false,
      writes: false,
      access: this.access(principal),
    }));
  }

  /**
   * READ chat with a recorded (mock) model: the answer is built from counts the caller may already see.
   * Nothing is stored, no proposal is drafted, no real LLM is called, the question is not echoed back.
   */
  async chatAsk(staff: Staff, body: { question?: string; client_id?: string }) {
    const gate = await this.open(staff, C21_FLAGS.chat, 'chat_disabled', C21_CAPS.chat);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const question = String(body?.question ?? '').trim();
    if (!question) throw new BadRequestException({ error: 'question_required' });
    const clientId = this.clientParam({ client_id: body?.client_id });
    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.base.assertClientInScope(principal, clientId);
      const quota = await this.chatQuota(principal);
      if (quota.state === 'stopped') throw new ConflictException({ error: 'chat_quota_reached' });
      if (quota.state === null) throw new ConflictException({ error: 'chat_quota_unset' });
      const facts: Array<{ label: string; value: number }> = [];
      const clients = await this.base.visibleClients(principal);
      facts.push({ label: 'Khách bạn được xem', value: clients.length });
      const count = async (table: string, extra = '') => {
        const values: unknown[] = [principal.tenantId];
        const where = this.where(principal, 'x', clientId, values);
        const out = await queryWithMetaTenant(this.base.db, `SELECT count(*)::int AS n FROM ${table} x WHERE ${where}${extra}`, values);
        return Number((out.rows[0] as { n?: number } | undefined)?.n ?? 0);
      };
      if (principal.caps.has(MEMORY_READ)) {
        const hide = principal.caps.has(REC_VIEW) ? '' : ` AND x.kind <> 'decision'`;
        facts.push({ label: 'Mục bộ nhớ khách', value: await count('meta_client_memory', hide) });
      }
      if (principal.caps.has(REC_VIEW)) {
        facts.push({ label: 'Đề xuất đang chờ duyệt', value: await count('meta_recommendations', ` AND x.status = 'chờ duyệt'`) });
      }
      const answer = [
        'Trả lời mẫu (mô hình giả, không gọi LLM thật). Chỉ đọc số liệu bạn đã được xem:',
        ...facts.map((fact) => `- ${fact.label}: ${fact.value}`),
        'Chat chỉ đọc: không tạo đề xuất, không đổi cài đặt, không gửi gì lên Meta.',
      ].join('\n');
      return { ok: true, answer, facts, mode: 'mock', writes: false, saved: false, state: quota.state };
    });
  }

  async memory(staff: Staff, query: Query = {}) {
    const gate = await this.open(staff, C21_FLAGS.memory, 'memory_disabled', C21_CAPS.memory);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = this.clientParam(query);
    const kind = (query.kind ?? '').trim();
    if (kind && !MEMORY_KINDS.has(kind)) throw new BadRequestException({ error: 'kind_unknown' });
    const seesProposals = principal.caps.has(REC_VIEW);
    if (kind && PROPOSAL_KINDS.has(kind) && !seesProposals) throw new BadRequestException({ error: 'kind_unknown' });
    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.base.assertClientInScope(principal, clientId);
      const clients = await this.base.visibleClients(principal);
      const values: unknown[] = [principal.tenantId];
      let where = this.where(principal, 'm', clientId, values);
      if (kind) {
        values.push(kind);
        where += ` AND m.kind = $${values.length}`;
      }
      if (!seesProposals) {
        values.push([...PROPOSAL_KINDS]);
        where += ` AND NOT (m.kind = ANY($${values.length}::text[]))`;
      }
      const rows = await queryWithMetaTenant(
        this.base.db,
        `SELECT m.id::text AS id, m.client_id::text AS client_id, c.name AS client_name, m.kind, m.source, m.source_ref,
                m.version, m.retention_until, m.payload, m.created_at
         FROM meta_client_memory m
         LEFT JOIN clients c ON c.id = m.client_id AND c.tenant_id = m.tenant_id
         WHERE ${where}
         ORDER BY m.created_at DESC, m.id
         LIMIT ${LIMIT}`,
        values,
      );
      return {
        ok: true,
        rows: (rows.rows as Row[]).map(({ payload, source_ref, ...row }) => ({
          ...row,
          source_ref: maskText(String(source_ref ?? '')),
          summary: summaryOf(payload),
        })),
        kinds: [...MEMORY_KINDS].filter((item) => seesProposals || !PROPOSAL_KINDS.has(item)),
        settings: this.settings(['memory.retention_days', 'memory.learning_scope', 'memory.cross_tenant_learning']),
        clients,
        access: this.access(principal),
      };
    });
  }

  /** Proposal counts and acceptance of one client (or the caller's scope): current month, or one report week. */
  private async effectiveness(principal: MetaPrincipal, clientId: string, week?: ReportWeek) {
    const values: unknown[] = [principal.tenantId];
    const where = this.where(principal, 'r', clientId, values);
    const window = week ? this.inWeek('r.created_at', week, values) : `r.created_at::date >= ${this.monthStart(values)}`;
    const out = await queryWithMetaTenant(
      this.base.db,
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE r.status = 'accepted_manual')::int AS accepted,
              count(*) FILTER (WHERE r.status = 'từ chối')::int AS rejected,
              count(*) FILTER (WHERE r.status = 'hoãn')::int AS postponed,
              count(*) FILTER (WHERE r.status = 'chờ duyệt')::int AS pending,
              count(*) FILTER (WHERE r.status = 'hết hạn')::int AS expired
       FROM meta_recommendations r
       WHERE ${where} AND ${window}`,
      values,
    );
    const row = (out.rows[0] ?? {}) as Record<string, number>;
    const n = (key: string) => Number(row[key] ?? 0);
    return {
      total: n('total'),
      accepted: n('accepted'),
      rejected: n('rejected'),
      postponed: n('postponed'),
      pending: n('pending'),
      expired: n('expired'),
      acceptance: rate(n('accepted'), n('accepted') + n('rejected')),
    };
  }

  private async trustSummary(principal: MetaPrincipal, clientId: string) {
    const values: unknown[] = [principal.tenantId];
    const where = this.where(principal, 't', clientId, values);
    const out = await queryWithMetaTenant(
      this.base.db,
      `SELECT count(*)::int AS rows, count(score)::int AS scored,
              count(*) FILTER (WHERE eligible)::int AS eligible, count(*) FILTER (WHERE weak_indicator)::int AS weak
       FROM (
         SELECT DISTINCT ON (t.client_id, t.ad_account_id, t.action_type) t.score, t.eligible, t.weak_indicator
         FROM meta_trust_scores t
         WHERE ${where}
         ORDER BY t.client_id, t.ad_account_id, t.action_type, t.score_date DESC, t.id
       ) latest`,
      values,
    );
    const row = (out.rows[0] ?? {}) as Record<string, number>;
    return { rows: Number(row.rows ?? 0), scored: Number(row.scored ?? 0), eligible: Number(row.eligible ?? 0), weak: Number(row.weak ?? 0) };
  }

  /** Narrative sections from code and counts only; no causal sentence (no holdout in GĐ2). */
  private sections(effect: { accepted: number; pending: number }) {
    const order = (this.value('reporting.narrative_sections') as unknown[] | null) ?? [];
    const text: Record<string, string | null> = {
      what_changed: effect.accepted > 0 ? `${effect.accepted} đề xuất được duyệt và làm thủ công trong kỳ.` : null,
      why: null,
      result: null,
      next_step: effect.pending > 0 ? `${effect.pending} đề xuất đang chờ duyệt.` : null,
    };
    return order.map((key) => ({ key: String(key), text: text[String(key)] ?? null }));
  }

  /** `col` falls inside the report week, counted in `llm.cap_timezone` when it is set. */
  private inWeek(col: string, week: ReportWeek, values: unknown[]): string {
    const tz = this.value('llm.cap_timezone');
    values.push(week.from, week.to);
    const from = `$${values.length - 1}::date`;
    const to = `$${values.length}::date`;
    if (typeof tz !== 'string' || !tz) return `${col}::date BETWEEN ${from} AND ${to}`;
    values.push(tz);
    return `(${col} AT TIME ZONE $${values.length})::date BETWEEN ${from} AND ${to}`;
  }

  /** The last complete Monday–Sunday week, and the week before it, in `llm.cap_timezone`. */
  private async reportWeek(): Promise<ReportWeek> {
    const tz = this.value('llm.cap_timezone');
    const values: unknown[] = [];
    let today = 'current_date';
    if (typeof tz === 'string' && tz) {
      values.push(tz);
      today = `(now() AT TIME ZONE $1)::date`;
    }
    const out = await this.base.db.query(
      `SELECT (w - 7)::text AS from_d, (w - 1)::text AS to_d, (w - 14)::text AS prev_from, (w - 8)::text AS prev_to
       FROM (SELECT date_trunc('week', ${today})::date AS w) s`,
      values,
    );
    const row = out.rows[0] as Record<string, string>;
    return { from: row.from_d, to: row.to_d, prevFrom: row.prev_from, prevTo: row.prev_to };
  }

  /**
   * Spend, CRM leads and CPL of this week and the week before, campaign level only (ad set and ad rows
   * repeat the same money). Money keeps the ad account currency; two currencies are never added up.
   * CPQL needs a lead quality threshold and deal revenue needs a source; neither exists, so both are null.
   */
  private async weekMetrics(principal: MetaPrincipal, clientId: string, week: ReportWeek) {
    const out = await this.base.db
      .query(
      `SELECT dp.currency, dp.performance_date >= $3::date AS current,
              sum(dp.spend)::text AS spend, sum(dp.leads_crm)::int AS leads
       FROM daily_performance dp
       JOIN clients c ON c.id = dp.client_id
       WHERE c.tenant_id = $1::uuid AND dp.client_id = $2::uuid AND dp.channel = 'meta'
         AND COALESCE(NULLIF(dp.insight_level, ''), 'campaign') = 'campaign'
         AND dp.performance_date BETWEEN $4::date AND $5::date
       GROUP BY dp.currency, current`,
        [principal.tenantId, clientId, week.from, week.prevFrom, week.to],
      )
      .catch((err: { code?: string }) => {
        if (err.code === '42P01' || err.code === '42703') return { rows: [] };
        throw err;
      });
    const rows = out.rows as Array<{ currency: string; current: boolean; spend: string; leads: number }>;
    const currencies = [...new Set(rows.map((row) => String(row.currency || '').toUpperCase()).filter(Boolean))];
    const single = currencies.length === 1;
    const pick = (current: boolean) => rows.find((row) => row.current === current);
    const period = (current: boolean) => {
      const row = pick(current);
      if (!row) return { spend: null, leads: null, cpl: null };
      const spend = single ? Number(row.spend) : null;
      const leads = Number(row.leads);
      const cpl = spend !== null && leads > 0 ? Math.round((spend / leads) * 100) / 100 : null;
      return { spend: spend === null ? null : String(spend), leads, cpl: cpl === null ? null : String(cpl) };
    };
    const now = period(true);
    const before = period(false);
    return {
      currency: single ? currencies[0] : null,
      mixed_currency: currencies.length > 1,
      rows: [
        { key: 'spend', current: now.spend, previous: before.spend, kind: 'money' },
        { key: 'leads', current: now.leads, previous: before.leads, kind: 'count' },
        { key: 'cpl', current: now.cpl, previous: before.cpl, kind: 'money' },
        { key: 'cpql', current: null, previous: null, kind: 'money' },
        { key: 'revenue', current: null, previous: null, kind: 'money' },
      ],
    };
  }

  /** Proposals of this client done by hand this week (latest accept), with the roles that decided. */
  private async weekChanges(principal: MetaPrincipal, clientId: string, week: ReportWeek) {
    const values: unknown[] = [principal.tenantId, clientId];
    const window = this.inWeek('f.created_at', week, values);
    const out = await queryWithMetaTenant(
      this.base.db,
      `SELECT r.type, r.object_id, r.playbook_code, r.action, r.reason, r.weak_label, f.decision,
              (SELECT string_agg(DISTINCT ta.role_code, ',' ORDER BY ta.role_code) FROM tenant_role_assignments ta
               WHERE ta.tenant_id = r.tenant_id AND ta.user_ref = f.decided_by) AS roles
       FROM meta_recommendations r
       JOIN LATERAL (
         SELECT fb.decision, fb.decided_by, fb.created_at FROM meta_recommendation_feedback fb
         WHERE fb.tenant_id = r.tenant_id AND fb.recommendation_id = r.id AND fb.decision IN ('accept', 'edit_accept')
         ORDER BY fb.created_at DESC LIMIT 1
       ) f ON true
       WHERE r.tenant_id = $1::uuid AND r.client_id = $2::uuid AND r.status = 'accepted_manual' AND ${window}
       ORDER BY f.created_at, r.id
       LIMIT 20`,
      values,
    );
    return (out.rows as Row[]).map((row) => {
      const action = (row.action ?? {}) as Record<string, unknown>;
      return {
        type: String(row.type ?? ''),
        object_id: maskText(String(row.object_id ?? '')),
        old: primitive(action.old),
        new: primitive(action.new),
        reason: maskText(String(row.reason ?? '')).trim() || null,
        playbook_code: String(row.playbook_code ?? '') || null,
        decision: String(row.decision ?? ''),
        roles: String(row.roles ?? '').split(',').filter(Boolean),
        weak_label: row.weak_label ? maskText(String(row.weak_label)) : null,
      };
    });
  }

  /** Proposals still waiting for a person (not expired): the next steps, newest first. */
  private async nextSteps(principal: MetaPrincipal, clientId: string) {
    const out = await queryWithMetaTenant(
      this.base.db,
      `SELECT r.type, r.object_id, r.reason FROM meta_recommendations r
       WHERE r.tenant_id = $1::uuid AND r.client_id = $2::uuid AND r.status = 'chờ duyệt' AND r.expires_at > now()
       ORDER BY r.created_at DESC, r.id
       LIMIT 5`,
      [principal.tenantId, clientId],
    );
    return (out.rows as Row[]).map((row) => ({
      type: String(row.type ?? ''),
      object_id: maskText(String(row.object_id ?? '')),
      reason: maskText(String(row.reason ?? '')).trim() || null,
    }));
  }

  /** White-label name and colour the client already sees on its portal. No logo URL is loaded. */
  private async brand(clientId: string) {
    try {
      const out = await this.base.db.query(
        `SELECT display_name, accent_color FROM portal_client_settings WHERE client_id = $1::uuid LIMIT 1`,
        [clientId],
      );
      const row = (out.rows[0] ?? {}) as Row;
      const name = typeof row.display_name === 'string' && row.display_name.trim() ? maskText(row.display_name.trim()) : null;
      const color = typeof row.accent_color === 'string' && /^#[0-9a-f]{6}$/i.test(row.accent_color) ? row.accent_color : null;
      return { name, color };
    } catch (err) {
      if ((err as { code?: string }).code === '42P01' || (err as { code?: string }).code === '42703') return { name: null, color: null };
      throw err;
    }
  }

  async clientReport(staff: Staff, query: Query = {}) {
    const gate = await this.open(staff, C21_FLAGS.report, 'client_report_disabled', C21_CAPS.report);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = this.clientParam(query);
    return runWithMetaTenant(principal.tenantId, async () => {
      const clients = await this.base.visibleClients(principal);
      if (!clientId) return { ok: true, report: null, clients, access: this.access(principal) };
      await this.base.assertClientInScope(principal, clientId);
      const week = await this.reportWeek();
      const effect = await this.effectiveness(principal, clientId, week);
      const changes = await this.weekChanges(principal, clientId, week);
      const next = await this.nextSteps(principal, clientId);
      const why = changes.map((item) => item.reason).filter((text): text is string => Boolean(text));
      return {
        ok: true,
        report: {
          client_id: clientId,
          client_name: clients.find((item) => item.id === clientId)?.name ?? null,
          period: 'week',
          week: { from: week.from, to: week.to, previous_from: week.prevFrom, previous_to: week.prevTo },
          timezone: this.value('llm.cap_timezone'),
          brand: await this.brand(clientId),
          summary: await this.weekMetrics(principal, clientId, week),
          changes,
          why: why.length ? why : null,
          result: { text: null, weak: true },
          next_steps: next,
          verifier: { status: 'not_checked' },
          sections: this.sections({ accepted: changes.length, pending: next.length }),
          effectiveness: effect,
          trust: await this.trustSummary(principal, clientId),
          source: 'template',
          sent: false,
        },
        clients,
        access: this.access(principal),
      };
    });
  }

  async dashboardCard(staff: Staff) {
    const gate = await this.open(staff, C21_FLAGS.card, 'dashboard_card_disabled', C21_CAPS.card);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const canLlm = principal.caps.has(C21_CAPS.llmCost);
    return runWithMetaTenant(principal.tenantId, async () => {
      const effect = await this.effectiveness(principal, '');
      const trust = await this.trustSummary(principal, '');
      let llmMonth: string | null = null;
      if (canLlm) {
        const values: unknown[] = [principal.tenantId];
        const month = this.monthStart(values);
        const out = await queryWithMetaTenant(
          this.base.db,
          `SELECT COALESCE(sum(cost_usd), 0)::text AS usd FROM meta_llm_spend
           WHERE tenant_id = $1::uuid AND status IN ('reserved', 'posted') AND period_month = ${month}`,
          values,
        );
        llmMonth = Number((out.rows[0] as { usd?: string } | undefined)?.usd ?? 0).toFixed(4);
      }
      return {
        ok: true,
        proposals: { total: effect.total, pending: effect.pending, acceptance: effect.acceptance },
        trust,
        llm_month_usd: llmMonth,
        access: { ...this.access(principal), can_view_llm: canLlm },
      };
    });
  }
}
