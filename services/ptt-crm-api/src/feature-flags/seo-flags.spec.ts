import { ForbiddenException, HttpException } from '@nestjs/common';
import { resolveSeoFlag } from '../seo-agent/seo-flag-overlay';
import { SeoFlagsRuntimeService } from '../seo-agent/seo-flags.runtime';
import { pagespeedReserveCount } from '../seo-agent/seo-providers';
import { seoGscIndexEnabled, seoPsiDesktopEnabled } from '../seo-agent/seo-report-flags';
import { seoReportManualInputsEnabled } from '../seo-agent/seo-report-inputs.flag';
import { SEO_FLAG_NAMES, SEO_FLAGS, seoFlagDef, seoFlagDependsOn } from './seo-flag-catalog';
import { evaluateSeoPrereqs, failedBlockers, loadSeoPrereqFacts, SeoPrereqFacts } from './seo-flag-prerequisites';
import { SeoFlagsService } from './seo-flags.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const GSC = 'SEO_GSC_INDEX_ENABLED';
const NODES = ['seo_index_coverage', 'seo_competitor_links', 'seo_trends', 'seo_ai_overview_check', 'seo_gsc_ai_pull'];
const CODES = ['WF01', 'WF02', 'WF15', 'WF16', 'WF17', 'WF18', 'WF20', 'WF21'];
const SECRET = 'fake-secret-value';
const ENV = {
  SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'a@b.test', private_key: `PRIVATE KEY ${SECRET}` }),
  SEO_PAGESPEED_API_KEY: SECRET, SEO_DATAFORSEO_LOGIN: SECRET, SEO_DATAFORSEO_PASSWORD: SECRET,
  PTT_GA4_OAUTH_CLIENT_ID: SECRET, PTT_GA4_OAUTH_CLIENT_SECRET: SECRET, PTT_GA4_SYNC_ENABLED: '1',
};
const q = (table: string) => (table.includes('.') ? table : `public.${table}`);
const def = (values: string[]) => `CHECK (x = ANY (ARRAY[${values.map((v) => `'${v}'::text`).join(', ')}]))`;

function goodFacts(): SeoPrereqFacts {
  const tables = new Map<string, Set<string>>();
  for (const item of SEO_FLAGS.flatMap((flag) => flag.requirements)) {
    if (!('table' in item)) continue;
    const columns = tables.get(q(item.table)) ?? new Set<string>();
    if (item.kind === 'columns') item.columns.forEach((c) => columns.add(c));
    tables.set(q(item.table), columns);
  }
  return {
    tables, triggers: new Set(['public.seo_report_period_snapshots:seo_report_snapshot_guard_trg']),
    nodeChecks: [def(NODES)], statusChecks: [def(['ok', 'vượt ngân sách'])],
    sites: [{ site_id: 's1', customer_id: '5', customer_name: 'Khách giả', codes: CODES }],
    ga4Tokens: 1, ga4LastRun: { status: 'done', at: '2027-01-01' },
  };
}

describe('SEO flag precedence', () => {
  it('orders env lock, DB, env on, default', () => {
    for (const raw of ['0', 'false', 'no', 'off', ' LOCKED ']) expect(resolveSeoFlag(raw, true)).toEqual({ enabled: false, source: 'env_locked_off' });
    expect(resolveSeoFlag('1', false)).toEqual({ enabled: false, source: 'db' });
    expect(resolveSeoFlag(undefined, true)).toEqual({ enabled: true, source: 'db' });
    expect(resolveSeoFlag('true', null)).toEqual({ enabled: true, source: 'env_override' });
    expect(resolveSeoFlag(undefined, null)).toEqual({ enabled: false, source: 'default_off' });
    expect(resolveSeoFlag('yes', null)).toEqual({ enabled: false, source: 'default_off' });
    expect(resolveSeoFlag('1', true, true).enabled).toBe(false);
  });
});

describe('SEO flag prerequisites', () => {
  const run = (name: string, facts: Partial<SeoPrereqFacts> = {}, env: NodeJS.ProcessEnv = ENV, on = true) =>
    evaluateSeoPrereqs(seoFlagDef(name)!, { ...goodFacts(), ...facts }, env, () => on);
  const find = (checks: ReturnType<typeof run>, id: string) => checks.find((c) => c.id === id)!;

  it('lists 12 flags with dependencies first', () => {
    expect(new Set(SEO_FLAG_NAMES).size).toBe(12);
    SEO_FLAGS.forEach((flag, i) => seoFlagDependsOn(flag).forEach((d) => expect(SEO_FLAG_NAMES.indexOf(d)).toBeLessThan(i)));
    for (const name of SEO_FLAG_NAMES) expect(failedBlockers(run(name))).toEqual([]);
  });

  it('blocks every missing table, column, trigger and node type', () => {
    for (const flag of SEO_FLAGS) {
      for (const item of flag.requirements) {
        const facts = goodFacts();
        if (item.kind === 'table') facts.tables!.delete(q(item.table));
        else if (item.kind === 'columns') facts.tables!.set(q(item.table), new Set(item.columns.slice(1)));
        else if (item.kind === 'trigger') facts.triggers = new Set();
        else if (item.kind === 'node_types') facts.nodeChecks = [def(NODES.filter((n) => n !== item.nodeTypes[0]))];
        else if (item.kind === 'source_status') facts.statusChecks = [def(['ok'])];
        else continue;
        expect(failedBlockers(run(flag.name, facts)).length).toBeGreaterThan(0);
      }
    }
    expect(find(run('SEO_REPORT_FULL_ENABLED', { triggers: new Set() }), 'trigger:seo_report_snapshot_guard_trg').status).toBe('fail');
  });

  it('only warns about credentials, workflows and dependencies', () => {
    const checks = run(GSC, { sites: [{ site_id: 's1', customer_id: '5', customer_name: 'A', codes: [] }] }, {});
    expect(find(checks, 'credential:gsc')).toMatchObject({ status: 'fail', blocking: false });
    expect(find(checks, 'workflow:WF16')).toMatchObject({ status: 'fail', customers: [{ active: 0, total: 1 }] });
    expect(failedBlockers(checks)).toEqual([]);
    expect(find(run(GSC, {}, { SEO_GSC_SERVICE_ACCOUNT_JSON: SECRET }), 'credential:gsc').reason).toContain('không đúng định dạng');
    expect(find(run(GSC, { sites: [] }), 'workflow:WF16').status).toBe('no_data');
    expect(find(run('SEO_TRENDS_ENABLED', {}, ENV, false), 'flag:SEO_REPORT_MANUAL_INPUTS_ENABLED')).toMatchObject({ status: 'fail', blocking: false });
    const ga4 = run('SEO_GA4_REPORT_ENABLED', { ga4Tokens: 0, ga4LastRun: 'none' }, {});
    expect(ga4.slice(2).map((c) => c.status)).toEqual(['fail', 'fail', 'unknown', 'no_data']);
    expect(find(run('SEO_GA4_REPORT_ENABLED', {}, { PTT_GSC_OAUTH_CLIENT_ID: 'a', PTT_GOOGLE_ADS_CLIENT_SECRET: 'b' }), 'ga4_client').ok).toBe(true);
  });

  it('never returns credential values', () => {
    for (const name of SEO_FLAG_NAMES) expect(JSON.stringify(run(name))).not.toContain(SECRET);
  });

  it('treats failed lookups as unknown and blocks on them', async () => {
    const facts = await loadSeoPrereqFacts(async () => { throw new Error('down'); });
    for (const name of SEO_FLAG_NAMES) {
      const checks = run(name, facts);
      expect(checks.filter((c) => c.blocking).every((c) => c.status === 'unknown' && !c.ok)).toBe(true);
    }
  });
});

describe('SeoFlagsService', () => {
  const saved = { ...process.env };
  let rows: Map<string, boolean>;
  let audit: any[];
  let facts: SeoPrereqFacts;
  let down: boolean;
  let table: boolean;
  let runtime: SeoFlagsRuntimeService;
  let service: SeoFlagsService;

  const users: Record<string, any> = {
    ceo: { roles: ['admin_tenant'], cap: true, position: 'CEO' },
    admin: { roles: ['admin_tenant'], cap: true, position: 'SUPER-ADMIN' },
    mkl: { roles: ['admin_tenant'], cap: true, position: 'MKL' },
    viewer: { roles: ['viewer'], cap: false, caps: ['meta_agent_settings:view'], position: 'AM' },
    nobody: { roles: ['viewer'], cap: false, position: 'AM' },
    outsider: { roles: ['admin_tenant'], cap: true, position: 'CEO', tenant: OTHER },
  };
  const as = (sub: string) => ({ sub, email: `${sub}@test.local`, token_type: 'access' }) as any;

  const query = async (sql: string, p: any[] = []) => {
    if (down) throw new Error('down');
    if (sql.includes("to_regclass('public.feature_flag_states')")) return { rows: [{ ok: table }] };
    if (sql.includes('FROM feature_flag_states')) return { rows: [...rows].map(([flag_name, enabled]) => ({ flag_name, enabled, updated_by: 'ceo' })) };
    if (sql.includes('INSERT INTO feature_flag_states')) rows.set(p[1], p[2]);
    if (sql.includes('INSERT INTO feature_flag_audit_log')) audit.push({ flag_name: p[1], old: JSON.parse(p[2]), next: JSON.parse(p[3]), actor: p[4], reason: p[6], snapshot: JSON.parse(p[7]) });
    if (sql.includes('FROM feature_flag_audit_log')) return { rows: audit.filter((a) => p[1].includes(a.flag_name)) };
    if (sql.includes('unnest')) return { rows: [...facts.tables!].map(([name, c]) => ({ name, columns: [...c] })) };
    if (sql.includes('pg_trigger')) return { rows: [...facts.triggers!].map((id) => ({ id })) };
    if (sql.includes('pg_constraint')) return { rows: (p[0].includes('workflow') ? facts.nodeChecks! : facts.statusChecks!).map((d) => ({ def: d })) };
    if (sql.includes('seo_agent_sites')) return { rows: facts.sites };
    if (sql.includes('seo_client_settings')) return { rows: [{ n: 1 }] };
    return { rows: [] };
  };

  async function failure(promise: Promise<unknown>) {
    try { await promise; } catch (e) { return { status: (e as HttpException).getStatus(), body: (e as HttpException).getResponse() as any }; }
    throw new Error('expected failure');
  }

  beforeEach(async () => {
    for (const name of SEO_FLAG_NAMES) delete process.env[name];
    process.env.PTT_META_AGENT_DEFAULT_TENANT_ID = TENANT;
    rows = new Map(); audit = []; facts = goodFacts(); down = false; table = true;
    runtime = new SeoFlagsRuntimeService({} as any);
    (runtime as any).pool = { query, connect: async () => { if (down) throw new Error('down'); return { query, release() {} }; }, end: async () => {} };
    await runtime.onModuleInit();
    const principals = { resolve: async (s: any) => {
      const u = users[s.sub];
      if (!u) throw new ForbiddenException();
      return { userId: s.sub, tenantId: u.tenant ?? TENANT, roles: u.roles, caps: new Set(u.caps ?? []) };
    } };
    const auth = { me: async (s: any) => ({ caps: users[s.sub].cap ? [1] : [], position_code: users[s.sub].position }), hasCap: (caps: any[]) => caps.length > 0 };
    service = new SeoFlagsService(principals as any, auth as any, runtime);
  });

  afterEach(() => {
    runtime.onModuleDestroy();
    process.env = { ...saved };
  });

  const on = { enabled: true, reason: 'đủ điều kiện' };
  const off = { enabled: false, reason: 'tạm dừng lại' };

  it('lets the CEO toggle, audits, and updates runtime readers', async () => {
    await service.write(as('ceo'), 'SEO_PSI_DESKTOP_ENABLED', on);
    await service.write(as('ceo'), 'SEO_REPORT_MANUAL_INPUTS_ENABLED', on);
    expect(seoPsiDesktopEnabled()).toBe(true);
    expect(pagespeedReserveCount()).toBe(2);
    expect(seoReportManualInputsEnabled()).toBe(true);
    expect(seoPsiDesktopEnabled({})).toBe(false);
    expect(audit[0]).toMatchObject({ old: { enabled: false, source: 'default_off' }, next: { enabled: true, source: 'db' }, actor: 'ceo', reason: on.reason });
    expect(audit[0].snapshot.checks.length).toBe(3);
    expect((await service.audit(as('viewer'), 'SEO_PSI_DESKTOP_ENABLED')).items).toHaveLength(1);
    expect((await service.effective(as('stranger'))).flags.SEO_PSI_DESKTOP_ENABLED).toEqual({ enabled: true });
  });

  it('enforces permissions', async () => {
    for (const user of ['admin', 'mkl', 'viewer', 'nobody', 'outsider']) {
      expect((await failure(service.write(as(user), GSC, on))).status).toBe(403);
      expect((await failure(service.enableAll(as(user), on))).status).toBe(403);
    }
    expect((await failure(service.list(as('nobody')))).status).toBe(403);
    expect((await failure(service.audit(as('nobody')))).status).toBe(403);
    expect((await service.list(as('viewer'))).can_write).toBe(false);
    expect((await service.list(as('ceo'))).can_write).toBe(true);
    expect((await service.list(as('outsider'))).flags).toEqual([]);
    expect(audit).toEqual([]);
  });

  it('validates input', async () => {
    expect((await failure(service.write(as('ceo'), GSC, { enabled: true, reason: 'abc' }))).body.error).toBe('reason_required');
    expect((await failure(service.write(as('ceo'), GSC, { reason: 'đủ dài rồi' }))).status).toBe(400);
    expect((await failure(service.write(as('ceo'), 'PTT_SEO_CRON_ENABLED', on))).body.error).toBe('unknown_flag');
  });

  it('returns 409 when blocked but still allows turning off', async () => {
    facts.tables!.delete('public.seo_gsc_sitemap_urls');
    const res = await failure(service.write(as('ceo'), GSC, on));
    expect(res).toMatchObject({ status: 409, body: { error: 'prerequisites_failed', checks: [{ id: 'table:seo_gsc_sitemap_urls' }] } });
    rows.set(GSC, true);
    rows.set('SEO_CONTENT_AUDIT_DETAIL_ENABLED', true);
    expect(await service.write(as('ceo'), GSC, off)).toMatchObject({ enabled: false, dependents_on: ['SEO_CONTENT_AUDIT_DETAIL_ENABLED'] });
    process.env[GSC] = '0';
    expect(await failure(service.write(as('ceo'), GSC, on))).toMatchObject({ status: 409, body: { error: 'env_locked_off' } });
  });

  it('turns off a flag enabled by env', async () => {
    process.env[GSC] = '1';
    expect(seoGscIndexEnabled()).toBe(true);
    await service.write(as('ceo'), GSC, off);
    expect(seoGscIndexEnabled()).toBe(false);
    expect(audit[0].old).toEqual({ enabled: true, source: 'env_override' });
  });

  it('enables eligible flags in order', async () => {
    rows.set('SEO_KEYWORD_MAPPING_ENABLED', true);
    process.env.SEO_GA4_REPORT_ENABLED = 'off';
    facts.triggers = new Set();
    const res = await service.enableAll(as('ceo'), on);
    const skip = ['SEO_GA4_REPORT_ENABLED', 'SEO_KEYWORD_MAPPING_ENABLED', 'SEO_REPORT_FULL_ENABLED'];
    expect(res.enabled).toEqual(SEO_FLAG_NAMES.filter((n) => !skip.includes(n)));
    expect(res.skipped.map((s) => [s.name, s.reason])).toEqual([[skip[0], 'env_locked_off'], [skip[1], 'already_enabled'], [skip[2], 'prerequisites_failed']]);
    expect(audit.map((a) => a.flag_name)).toEqual(res.enabled);
    const audit5 = audit.find((a) => a.flag_name === 'SEO_CONTENT_AUDIT_DETAIL_ENABLED');
    expect(audit5.snapshot.checks.find((c: any) => c.id === `flag:${GSC}`).ok).toBe(true);
  });

  it('fails closed on DB errors and warns without a tenant', async () => {
    process.env[GSC] = '1';
    down = true;
    await runtime.invalidate();
    expect(seoGscIndexEnabled()).toBe(false);
    expect(await service.list(as('ceo'))).toMatchObject({ can_write: false, warning: expect.any(String) });
    down = false; table = false;
    await runtime.invalidate();
    expect(seoGscIndexEnabled()).toBe(true);
    expect((await failure(service.write(as('ceo'), GSC, on))).body.error).toBe('feature_flags_table_missing');
    delete process.env.PTT_META_AGENT_DEFAULT_TENANT_ID;
    delete process.env[GSC];
    expect(seoGscIndexEnabled()).toBe(false);
    expect((await service.list(as('ceo'))).warning).toContain('PTT_META_AGENT_DEFAULT_TENANT_ID');
  });
});
