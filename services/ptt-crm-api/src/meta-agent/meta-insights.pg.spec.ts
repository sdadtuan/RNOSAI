import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { MetaConsoleBase } from './meta-console.base';
import { C21_FLAGS } from './meta-insights.base';
import { MetaInsightsService } from './meta-insights.service';
import { MetaPrincipalService } from './meta-principal.service';
import { PortalAgentSummaryService } from './portal-agent-summary.service';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, TENANT_B, staffJwt } from './meta-agent-testkit-spec';

/**
 * Runs the REAL SQL of the C21 APIs on a local Postgres test database with the real DDL files.
 * Skipped unless PTT_META_TENANT_TEST_DATABASE_URL is set; the database name must contain "test".
 * Everything lives in its own schema (c21_insights). NEVER point this at production.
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
const SCHEMA = 'c21_insights';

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
const AM_A1 = 'aaaaaaaa-0000-4000-8000-000000000006';
const ADMIN_B = 'bbbbbbbb-0000-4000-8000-000000000001';

describeDb('C21 insights APIs against real Postgres', () => {
  let admin: Pool;
  let insights: MetaInsightsService;
  let portal: PortalAgentSummaryService;
  let base: MetaConsoleBase;
  let principals: MetaPrincipalService;
  const saved: Record<string, string | undefined> = {};
  const ENV = [...Object.values(C21_FLAGS), 'PTT_META_AGENT_TENANT_RLS_ENABLED'];
  const as = (sub: string) => staffJwt(sub);

  async function seed() {
    for (const table of [
      'meta_trust_scores', 'meta_shadow_actions', 'meta_backtest_runs', 'meta_agent_runs', 'meta_agent_role_runs',
      'meta_verifier_results', 'meta_llm_spend', 'meta_client_memory', 'meta_recommendation_feedback', 'meta_recommendations',
      'meta_tenant_portal_settings', 'daily_performance', 'portal_client_settings', 'staff_user_clients', 'tenant_role_assignments', 'staff_users', 'clients',
    ]) {
      await admin.query(`DELETE FROM ${table}`);
    }
    for (const [id, tenant, name] of [
      [CLIENT_A1, TENANT_A, 'Khách mẫu A1'],
      [CLIENT_A2, TENANT_A, 'Khách mẫu A2'],
      [CLIENT_B1, TENANT_B, 'Khách mẫu B1'],
    ]) {
      await admin.query('INSERT INTO clients (id, tenant_id, name) VALUES ($1, $2, $3)', [id, tenant, name]);
    }
    for (const id of [ADMIN_A, APPROVER_A1, BUYER_A1, AM_A1, ADMIN_B]) {
      await admin.query('INSERT INTO staff_users (id, display_name) VALUES ($1, $2)', [id, 'Người thử']);
    }
    for (const [tenant, user, role] of [
      [TENANT_A, ADMIN_A, 'admin_tenant'],
      [TENANT_A, APPROVER_A1, 'approver'],
      [TENANT_A, BUYER_A1, 'media_buyer'],
      [TENANT_A, AM_A1, 'account_manager'],
      [TENANT_B, ADMIN_B, 'admin_tenant'],
    ]) {
      await admin.query('INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (gen_random_uuid(), $1, $2, $3)', [tenant, user, role]);
    }
    for (const [user, client] of [
      [APPROVER_A1, CLIENT_A1],
      [BUYER_A1, CLIENT_A1],
      [AM_A1, CLIENT_A1],
    ]) {
      await admin.query('INSERT INTO staff_user_clients (user_id, client_id) VALUES ($1, $2)', [user, client]);
    }
    const trust = (tenant: string, client: string, account: string, date: string, score: string | null) =>
      admin.query(
        `INSERT INTO meta_trust_scores (id, tenant_id, client_id, ad_account_id, action_type, score_date, acceptance_rate, n_acceptance,
           n_improvement, n_rollback, n_decisions, n_shadow, n_shadow_no_action, score, weak_indicator, eligible, reason, cb11_marked, cb11_reason)
         VALUES (gen_random_uuid(), $1, $2, $3, 'budget', $4, 0.5, 10, 0, 0, 12, 5, 1, $5, true, false, 'chưa đủ mẫu', false, '')`,
        [tenant, client, account, date, score],
      );
    await trust(TENANT_A, CLIENT_A1, 'act_1', '2026-12-01', null);
    await trust(TENANT_A, CLIENT_A1, 'act_1', '2026-12-10', null);
    await trust(TENANT_A, CLIENT_A2, 'act_2', '2026-12-10', null);
    await trust(TENANT_B, CLIENT_B1, 'act_9', '2026-12-10', '0.9');
    for (const [tenant, client, agreement, matched] of [
      [TENANT_A, CLIENT_A1, true, 'd1'],
      [TENANT_A, CLIENT_A1, false, 'd2'],
      [TENANT_A, CLIENT_A1, null, null],
      [TENANT_B, CLIENT_B1, true, 'd9'],
    ] as Array<[string, string, boolean | null, string | null]>) {
      await admin.query(
        `INSERT INTO meta_shadow_actions (id, tenant_id, client_id, object_ref, action, proposed_at, matched_decision_id, agreement)
         VALUES (gen_random_uuid(), $1, $2, 'cmp_1', 'pause', now(), $3, $4)`,
        [tenant, client, matched, agreement],
      );
    }
    await admin.query(
      `INSERT INTO meta_backtest_runs (id, tenant_id, client_id, ad_account_id, rule_or_playbook, code_version, seed, metrics, passed, reason, l2_ready)
       VALUES (gen_random_uuid(), $1, $2, 'act_1', 'PB-01', 'v1', 's', '{"agreement": 0.7}', NULL, 'threshold_unset', false),
              (gen_random_uuid(), $3, $4, 'act_9', 'PB-01', 'v1', 's', '{}', true, 'ok', false)`,
      [TENANT_A, CLIENT_A1, TENANT_B, CLIENT_B1],
    );
    for (const [tenant, client, kind, summary] of [
      [TENANT_A, CLIENT_A1, 'goal', 'Mục tiêu CPL A1'],
      [TENANT_A, CLIENT_A1, 'decision', 'Đã từ chối đề xuất tăng ngân sách'],
      [TENANT_A, CLIENT_A2, 'goal', 'Mục tiêu A2'],
      [TENANT_B, CLIENT_B1, 'goal', 'Mục tiêu B1'],
    ]) {
      await admin.query(
        `INSERT INTO meta_client_memory (id, tenant_id, client_id, kind, source, source_ref, version, created_by, payload)
         VALUES (gen_random_uuid(), $1, $2, $3, 'human', 'ref', 1, 'u', $4)`,
        [tenant, client, kind, JSON.stringify({ summary })],
      );
    }
    const rec = (tenant: string, client: string, status: string, key: string) =>
      admin.query(
        `INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, action, reason, evidence, expected_impact,
           confidence, measurement_method, risk_level, playbook_code, status, expires_at, idempotency_key, data_fingerprint)
         VALUES (gen_random_uuid(), $1, $2, 'act_1', 'budget', 'cmp_1', '{}', 'r', '{}', '{}', 'thấp', 'm', 'chua_cau_hinh', 'PB-01', $3,
           now() + interval '1 day', $4, 'f')`,
        [tenant, client, status, key],
      );
    await rec(TENANT_A, CLIENT_A1, 'accepted_manual', 'k1');
    await rec(TENANT_A, CLIENT_A1, 'accepted_manual', 'k2');
    await rec(TENANT_A, CLIENT_A1, 'từ chối', 'k3');
    await rec(TENANT_A, CLIENT_A1, 'chờ duyệt', 'k4');
    await rec(TENANT_A, CLIENT_A2, 'chờ duyệt', 'k5');
    await rec(TENANT_B, CLIENT_B1, 'accepted_manual', 'k6');
    const spend = (tenant: string, client: string, user: string, role: string, kind: string, usd: string) =>
      admin.query(
        `INSERT INTO meta_llm_spend (id, tenant_id, client_id, user_id, role_name, task_name, model_name, usage_kind, input_tokens, output_tokens,
           cost_usd, period_day, period_month, status)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 't', 'm', $5, 1, 1, $6, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
           date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'posted')`,
        [tenant, client, user, role, kind, usd],
      );
    await spend(TENANT_A, CLIENT_A1, BUYER_A1, 'media_buyer', 'chat', '20');
    await spend(TENANT_A, CLIENT_A1, 'reporter', 'Reporter', 'background', '1.25');
    await spend(TENANT_B, CLIENT_B1, ADMIN_B, 'admin_tenant', 'chat', '9');
    await admin.query(
      `INSERT INTO meta_agent_runs (id, tenant_id, client_id, ad_account_id, playbook_code, workflow_id, status, started_at, idempotency_key)
       VALUES (gen_random_uuid(), $1, $2, 'act_1', 'PB-01', 'w1', 'completed', now(), 'i1'),
              (gen_random_uuid(), $3, $4, 'act_9', 'PB-01', 'w9', 'running', now(), 'i9')`,
      [TENANT_A, CLIENT_A1, TENANT_B, CLIENT_B1],
    );
    await admin.query(
      `INSERT INTO meta_verifier_results (id, tenant_id, report_kind, ok) VALUES
         (gen_random_uuid(), $1, 'digest', false), (gen_random_uuid(), $1, 'digest', true), (gen_random_uuid(), $2, 'digest', false)`,
      [TENANT_A, TENANT_B],
    );
    await admin.query(
      `INSERT INTO meta_agent_role_runs (id, tenant_id, client_id, role_name, verdict, masked_note) VALUES
         (gen_random_uuid(), $1, $2, 'Verifier', 'block', ''), (gen_random_uuid(), $3, $4, 'Verifier', 'block', '')`,
      [TENANT_A, CLIENT_A1, TENANT_B, CLIENT_B1],
    );
  }

  beforeAll(async () => {
    for (const name of ENV) saved[name] = process.env[name];
    for (const flag of Object.values(C21_FLAGS)) process.env[flag] = '1';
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
      CREATE TABLE tenant_role_assignments (
        id UUID PRIMARY KEY, tenant_id UUID NOT NULL, user_ref TEXT NOT NULL, role_code TEXT NOT NULL,
        UNIQUE (tenant_id, user_ref, role_code));
      CREATE TABLE daily_performance (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), client_id UUID NOT NULL REFERENCES clients (id), channel VARCHAR(16) NOT NULL DEFAULT 'meta',
        external_campaign_id VARCHAR(128) NOT NULL, performance_date DATE NOT NULL, currency VARCHAR(3) NOT NULL DEFAULT 'VND',
        spend NUMERIC(18, 2) NOT NULL DEFAULT 0, leads_crm INT NOT NULL DEFAULT 0, insight_level VARCHAR(16) NOT NULL DEFAULT 'campaign');
    `);
    await admin.query(ddl('2026-07-23-postgresql-ddl-v3-portal-settings.sql'));
    for (const file of [
      '2026-08-07-postgresql-ddl-staff-user-clients.sql',
      '2026-12-15-meta-agent-gd2-recommendations.sql',
      '2026-12-15-meta-agent-gd2-agent-runs.sql',
      '2026-12-15-meta-agent-gd2-shadow-account.sql',
      '2026-12-15-meta-agent-gd2-trust.sql',
      '2026-12-15-meta-agent-gd2-backtest.sql',
      '2026-12-15-meta-agent-gd2-memory.sql',
      '2026-12-15-meta-agent-gd2-memory-version.sql',
      '2026-12-15-meta-agent-gd2-roles.sql',
      '2026-12-15-meta-agent-gd2-llm.sql',
      '2026-12-18-meta-agent-gd2-tenant-portal-settings.sql',
    ]) {
      // agent-run-durability.sql inspects the public schema; only its shadow column matters here.
      if (file.endsWith('shadow-account.sql')) await admin.query('ALTER TABLE meta_shadow_actions ADD COLUMN IF NOT EXISTS playbook_code TEXT');
      await admin.query(ddl(file));
    }
    const config = { databaseUrl: scopedUrl(DB_URL) } as never;
    principals = new MetaPrincipalService(config);
    base = new MetaConsoleBase(config, principals);
    insights = new MetaInsightsService(base);
    portal = new PortalAgentSummaryService(config);
  });

  beforeEach(seed);

  afterAll(async () => {
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    base?.onModuleDestroy();
    principals?.onModuleDestroy();
    portal?.onModuleDestroy();
    await admin?.end();
    const root = new Pool({ connectionString: DB_URL });
    await root.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await root.query('DROP ROLE IF EXISTS c22_rls_probe');
    await root.end();
  });

  it('trust: latest row per account and action, own tenant only, assigned clients only for approver; null score stays null', async () => {
    const all = (await insights.trust(as(ADMIN_A))) as { rows: Array<Record<string, unknown>> };
    expect(all.rows).toHaveLength(2);
    expect(all.rows.every((row) => row.score === null)).toBe(true);
    expect(all.rows.map((row) => row.score_date).sort()).toEqual(['2026-12-10', '2026-12-10']);
    const approver = (await insights.trust(as(APPROVER_A1))) as { rows: Array<Record<string, unknown>> };
    expect(approver.rows.map((row) => row.client_id)).toEqual([CLIENT_A1]);
    const b = (await insights.trust(as(ADMIN_B))) as { rows: Array<Record<string, unknown>> };
    expect(b.rows.map((row) => row.client_id)).toEqual([CLIENT_B1]);
    await expect(insights.trust(as(APPROVER_A1), { client_id: CLIENT_A2 })).rejects.toMatchObject({ status: 403 });
    await expect(insights.trust(as(BUYER_A1))).rejects.toMatchObject({ status: 403 });
  });

  it('shadow: agreement rate over matched proposals only, with its sample size', async () => {
    const out = (await insights.shadow(as(ADMIN_A))) as { rows: unknown[]; summary: Record<string, unknown> };
    expect(out.rows).toHaveLength(3);
    expect(out.summary).toMatchObject({ total: 3, matched: 2, agreed: 1, agreement: { value: 0.5, n: 2 } });
  });

  it('backtest: passed null stays null ("Chưa chốt"), tenant B rows never appear', async () => {
    const out = (await insights.backtest(as(ADMIN_A))) as { rows: Array<Record<string, unknown>>; thresholds: Array<{ key: string; value: unknown }> };
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ passed: null, l2_ready: false, client_id: CLIENT_A1 });
    expect(out.thresholds.find((t) => t.key === 'backtest.step_minutes')?.value).toBeNull();
  });

  it('agent health: runs, Verifier blocks, role runs and LLM cost of the session tenant only', async () => {
    const out = (await insights.agentHealth(as(ADMIN_A))) as Record<string, any>;
    expect(out.runs).toEqual([{ status: 'completed', n: 1 }]);
    expect(out.verifier).toEqual([{ report_kind: 'digest', total: 2, blocked: 1 }]);
    expect(out.roles).toEqual([{ role_name: 'Verifier', verdict: 'block', n: 1 }]);
    expect(out.llm.tenant_month_usd).toBe('21.2500');
    expect(JSON.stringify(out)).not.toContain(ADMIN_B);
    await expect(insights.agentHealth(as(APPROVER_A1))).rejects.toMatchObject({ status: 403 });
  });

  it('memory: client filter on the server, decision rows hidden from media_buyer, AM sees only A1', async () => {
    const adminRows = (await insights.memory(as(ADMIN_A), { client_id: CLIENT_A1 })) as { rows: Array<Record<string, unknown>> };
    expect(adminRows.rows.map((r) => r.kind).sort()).toEqual(['decision', 'goal']);
    const buyer = (await insights.memory(as(BUYER_A1))) as { rows: Array<Record<string, unknown>> };
    expect(buyer.rows.map((r) => r.summary)).toEqual(['Mục tiêu CPL A1']);
    const am = (await insights.memory(as(AM_A1))) as { rows: Array<Record<string, unknown>> };
    expect(am.rows.every((r) => r.client_id === CLIENT_A1)).toBe(true);
    await expect(insights.memory(as(AM_A1), { client_id: CLIENT_A2 })).rejects.toMatchObject({ status: 403 });
  });

  it('chat: per-user quota from params, mock answer, nothing written; at 100% it stops', async () => {
    const before = (await admin.query('SELECT count(*)::int AS n FROM meta_llm_spend')).rows[0].n;
    const info = (await insights.chatInfo(as(BUYER_A1))) as Record<string, any>;
    expect(info.quota).toEqual([expect.objectContaining({ role: 'media_buyer', cap_usd: 25, spent_usd: '20.00000000', state: 'warn' })]);
    const answer = (await insights.chatAsk(as(BUYER_A1), { question: 'Tổng quan khách?' })) as Record<string, any>;
    expect(answer).toMatchObject({ mode: 'mock', writes: false, saved: false });
    expect(answer.facts).toEqual([
      { label: 'Khách bạn được xem', value: 1 },
      { label: 'Mục bộ nhớ khách', value: 1 },
    ]);
    expect((await admin.query('SELECT count(*)::int AS n FROM meta_llm_spend')).rows[0].n).toBe(before);
    await admin.query(`UPDATE meta_llm_spend SET cost_usd = 25 WHERE user_id = $1`, [BUYER_A1]);
    await expect(insights.chatAsk(as(BUYER_A1), { question: 'x' })).rejects.toMatchObject({ status: 409 });
  });

  async function reportWeek() {
    const out = await admin.query(
      `SELECT (w - 7)::text AS from_d, (w - 1)::text AS to_d, (w - 14)::text AS prev_from
       FROM (SELECT date_trunc('week', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::date AS w) s`,
    );
    return out.rows[0] as { from_d: string; to_d: string; prev_from: string };
  }

  async function seedWeek() {
    const week = await reportWeek();
    const lastWeek = `(${`'${week.from_d}'`}::date + 2 + time '10:00') AT TIME ZONE 'Asia/Ho_Chi_Minh'`;
    const id = async (key: string) => (await admin.query('SELECT id FROM meta_recommendations WHERE idempotency_key = $1', [key])).rows[0].id as string;
    await admin.query(`UPDATE meta_recommendations SET created_at = ${lastWeek} WHERE idempotency_key IN ('k1', 'k2', 'k3')`);
    await admin.query(
      `UPDATE meta_recommendations SET action = '{"old": 5000000, "new": 4600000}', reason = 'cpl cao, báo lead@example.invalid', playbook_code = 'PB-04'
       WHERE idempotency_key = 'k1'`,
    );
    await admin.query(`UPDATE meta_recommendations SET type = 'pause', action = '{"old": "active", "new": "pause"}', reason = 'chi tiền chưa có lead' WHERE idempotency_key = 'k2'`);
    await admin.query(`UPDATE meta_recommendations SET object_id = 'cmp_next', reason = 'giảm ngân sách nhóm học lâu' WHERE idempotency_key = 'k4'`);
    for (const [key, decision, by] of [['k1', 'accept', APPROVER_A1], ['k2', 'edit_accept', ADMIN_A]]) {
      await admin.query(
        `INSERT INTO meta_recommendation_feedback (id, tenant_id, recommendation_id, decision, decided_by, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, ${lastWeek})`,
        [TENANT_A, await id(key), decision, by],
      );
    }
    const perf = (client: string, campaign: string, date: string, spend: number, leads: number, extra: { level?: string; channel?: string; currency?: string } = {}) =>
      admin.query(
        `INSERT INTO daily_performance (client_id, channel, external_campaign_id, performance_date, currency, spend, leads_crm, insight_level)
         VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)`,
        [client, extra.channel ?? 'meta', campaign, date, extra.currency ?? 'VND', spend, leads, extra.level ?? 'campaign'],
      );
    await perf(CLIENT_A1, 'c1', week.from_d, 600000, 2);
    await perf(CLIENT_A1, 'c2', week.to_d, 400000, 2);
    await perf(CLIENT_A1, 'c1-adset', week.from_d, 600000, 2, { level: 'adset' });
    await perf(CLIENT_A1, 'z1', week.from_d, 999000, 9, { channel: 'zalo' });
    await perf(CLIENT_A1, 'c1', week.prev_from, 800000, 2);
    await perf(CLIENT_B1, 'b1', week.from_d, 7000000, 70);
    await admin.query(
      `INSERT INTO portal_client_settings (client_id, display_name, accent_color) VALUES ($1, 'Agency Mẫu', '#1f6f43'), ($2, 'Agency A2', 'red')`,
      [CLIENT_A1, CLIENT_A2],
    );
    return week;
  }

  it('client report: last full week, campaign level only, VND kept, changes with roles, masked, white-label', async () => {
    const week = await seedWeek();
    const out = (await insights.clientReport(as(APPROVER_A1), { client_id: CLIENT_A1 })) as Record<string, any>;
    const report = out.report;
    expect(report.week).toMatchObject({ from: week.from_d, to: week.to_d, previous_from: week.prev_from });
    expect(report.brand).toEqual({ name: 'Agency Mẫu', color: '#1f6f43' });
    expect(report.summary.currency).toBe('VND');
    expect(report.summary.mixed_currency).toBe(false);
    const row = (key: string) => report.summary.rows.find((r: { key: string }) => r.key === key);
    expect(row('spend')).toMatchObject({ current: '1000000', previous: '800000' });
    expect(row('leads')).toMatchObject({ current: 4, previous: 2 });
    expect(row('cpl')).toMatchObject({ current: '250000', previous: '400000' });
    expect(row('cpql')).toMatchObject({ current: null, previous: null });
    expect(row('revenue')).toMatchObject({ current: null, previous: null });
    expect(report.effectiveness).toMatchObject({ total: 3, accepted: 2, rejected: 1, acceptance: { value: 2 / 3, n: 3 } });
    expect(report.changes).toHaveLength(2);
    const change = (decision: string) => report.changes.find((c: { decision: string }) => c.decision === decision);
    expect(change('accept')).toMatchObject({ old: 5000000, new: 4600000, playbook_code: 'PB-04', decision: 'accept', roles: ['approver'] });
    expect(change('edit_accept')).toMatchObject({ old: 'active', new: 'pause', decision: 'edit_accept', roles: ['admin_tenant'] });
    expect(JSON.stringify(report)).not.toContain('lead@example.invalid');
    expect(report.why).toHaveLength(2);
    expect(report.result).toEqual({ text: null, weak: true });
    expect(report.next_steps).toEqual([{ type: 'budget', object_id: 'cmp_next', reason: 'giảm ngân sách nhóm học lâu' }]);
    expect(report.verifier).toEqual({ status: 'not_checked' });
    expect(JSON.stringify(report)).not.toContain('7000000');
    expect(JSON.stringify(report)).not.toMatch(new RegExp(`${APPROVER_A1}|${ADMIN_A}`));
    await expect(insights.clientReport(as(APPROVER_A1), { client_id: CLIENT_A2 })).rejects.toMatchObject({ status: 403 });
    await expect(insights.clientReport(as(ADMIN_B), { client_id: CLIENT_A1 })).rejects.toMatchObject({ status: 403 });
  });

  it('client report: no data stays null, bad colour dropped, two currencies are never added, missing table is not an error', async () => {
    const week = await seedWeek();
    const a2 = ((await insights.clientReport(as(ADMIN_A), { client_id: CLIENT_A2 })) as Record<string, any>).report;
    expect(a2.brand).toEqual({ name: 'Agency A2', color: null });
    expect(a2.summary.rows.every((r: { current: unknown; previous: unknown }) => r.current === null && r.previous === null)).toBe(true);
    expect(a2.changes).toEqual([]);
    expect(a2.why).toBeNull();
    await admin.query(`INSERT INTO daily_performance (client_id, external_campaign_id, performance_date, currency, spend, leads_crm) VALUES ($1, 'usd', $2::date, 'USD', 50, 1)`, [
      CLIENT_A1,
      week.from_d,
    ]);
    const mixed = ((await insights.clientReport(as(ADMIN_A), { client_id: CLIENT_A1 })) as Record<string, any>).report.summary;
    expect(mixed).toMatchObject({ currency: null, mixed_currency: true });
    expect(mixed.rows.find((r: { key: string }) => r.key === 'spend').current).toBeNull();
    expect(mixed.rows.find((r: { key: string }) => r.key === 'cpl').current).toBeNull();
    await admin.query('ALTER TABLE daily_performance RENAME TO daily_performance_off');
    await admin.query('ALTER TABLE portal_client_settings RENAME TO portal_client_settings_off');
    try {
      const gone = ((await insights.clientReport(as(ADMIN_A), { client_id: CLIENT_A1 })) as Record<string, any>).report;
      expect(gone.summary.rows.every((r: { current: unknown }) => r.current === null)).toBe(true);
      expect(gone.brand).toEqual({ name: null, color: null });
    } finally {
      await admin.query('ALTER TABLE daily_performance_off RENAME TO daily_performance');
      await admin.query('ALTER TABLE portal_client_settings_off RENAME TO portal_client_settings');
    }
  });

  it('dashboard card: counts from meta_recommendations this month, LLM cost only for admin', async () => {
    const card = (await insights.dashboardCard(as(ADMIN_A))) as Record<string, any>;
    expect(card.proposals).toMatchObject({ total: 5, pending: 2 });
    expect(card.llm_month_usd).toBe('21.2500');
    expect(card.trust).toEqual({ rows: 2, scored: 0, eligible: 0, weak: 2 });
    const approverCard = (await insights.dashboardCard(as(APPROVER_A1))) as Record<string, any>;
    expect(approverCard.llm_month_usd).toBeNull();
    expect(approverCard.proposals.total).toBe(4);
  });

  it('portal: enabled row shows only the signed-in client, no trust or LLM data; other tenants unaffected', async () => {
    await admin.query(`INSERT INTO meta_tenant_portal_settings (tenant_id, portal_summary_enabled, updated_by) VALUES ($1, true, 'test')`, [TENANT_A]);
    const a1 = (await portal.summary({ client_id: CLIENT_A1 } as never)) as Record<string, any>;
    expect(a1).toMatchObject({ ok: true, counts: { accepted: 2, pending: 1 } });
    expect(JSON.stringify(a1)).not.toMatch(/trust|llm|cost/i);
    expect(await portal.summary({ client_id: CLIENT_B1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
  });

  it('portal: FALSE row and no row both mean not enabled', async () => {
    expect(await portal.summary({ client_id: CLIENT_A1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    await admin.query(`INSERT INTO meta_tenant_portal_settings (tenant_id) VALUES ($1)`, [TENANT_A]);
    expect((await admin.query('SELECT portal_summary_enabled FROM meta_tenant_portal_settings WHERE tenant_id = $1', [TENANT_A])).rows[0].portal_summary_enabled).toBe(false);
    expect(await portal.summary({ client_id: CLIENT_A1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    await admin.query(`INSERT INTO meta_tenant_portal_settings (tenant_id, portal_summary_enabled) VALUES ($1, true)`, [TENANT_B]);
    expect(await portal.summary({ client_id: CLIENT_A1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    expect(await portal.summary({ client_id: CLIENT_B1 } as never)).toMatchObject({ ok: true });
  });

  it('portal: table or column missing (migration not run) means not enabled, never an error', async () => {
    await admin.query(`INSERT INTO meta_tenant_portal_settings (tenant_id, portal_summary_enabled) VALUES ($1, true)`, [TENANT_A]);
    await admin.query('ALTER TABLE meta_tenant_portal_settings RENAME COLUMN portal_summary_enabled TO portal_summary_on');
    try {
      expect(await portal.summary({ client_id: CLIENT_A1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    } finally {
      await admin.query('ALTER TABLE meta_tenant_portal_settings RENAME COLUMN portal_summary_on TO portal_summary_enabled');
    }
    await admin.query('ALTER TABLE meta_tenant_portal_settings RENAME TO meta_tenant_portal_settings_off');
    try {
      expect(await portal.summary({ client_id: CLIENT_A1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    } finally {
      await admin.query('ALTER TABLE meta_tenant_portal_settings_off RENAME TO meta_tenant_portal_settings');
    }
  });

  it('portal settings: RLS on means a tenant reads only its own row; the down file drops the table', async () => {
    await admin.query(`INSERT INTO meta_tenant_portal_settings (tenant_id, portal_summary_enabled) VALUES ($1, true), ($2, true)`, [TENANT_A, TENANT_B]);
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'c22_rls_probe') THEN CREATE ROLE c22_rls_probe; END IF; END $$`);
    await admin.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO c22_rls_probe; GRANT SELECT ON meta_tenant_portal_settings TO c22_rls_probe`);
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE c22_rls_probe');
      await client.query(`SELECT set_config('app.meta_tenant_rls', 'on', true), set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      const rows = (await client.query('SELECT tenant_id::text AS tenant_id FROM meta_tenant_portal_settings')).rows;
      expect(rows).toEqual([{ tenant_id: TENANT_A }]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    await admin.query(`REVOKE ALL ON meta_tenant_portal_settings FROM c22_rls_probe; REVOKE USAGE ON SCHEMA ${SCHEMA} FROM c22_rls_probe`);
    await admin.query(ddl('2026-12-18-meta-agent-gd2-tenant-portal-settings.down.sql'));
    expect((await admin.query(`SELECT to_regclass('meta_tenant_portal_settings') AS t`)).rows[0].t).toBeNull();
    expect(await portal.summary({ client_id: CLIENT_A1 } as never)).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    await admin.query(ddl('2026-12-18-meta-agent-gd2-tenant-portal-settings.sql'));
  });
});
