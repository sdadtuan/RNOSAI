import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ClientOffboardService } from '../agency/client-offboard.service';
import { AppConfigService } from '../config/app-config.service';
import { PortalAuthService } from '../portal/portal-auth.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { MetaConsoleBase } from './meta-console.base';
import { C21_FLAGS } from './meta-insights.base';
import { MetaInsightsController, PortalAgentSummaryController } from './meta-insights.controllers';
import { MetaInsightsService } from './meta-insights.service';
import { MetaPrincipalService } from './meta-principal.service';
import { PortalAgentSummaryService } from './portal-agent-summary.service';
import { StaffOnlyGuard } from './staff-only.guard';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, TENANT_B, USER_A, USER_B, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';
import { TENANT_ROLE_TEMPLATES } from '../meta-intelligence/meta-rbac.util';

const ENV = [...Object.values(C21_FLAGS), 'PTT_META_AGENT_TENANT_RLS_ENABLED'];
const USER_MB = '33333333-0000-4000-8000-00000000000c';
const USER_AM = '44444444-0000-4000-8000-00000000000d';
const caps = (role: string) => new Set(TENANT_ROLE_TEMPLATES[role]);

const STAFF_ROUTES = [
  '/api/v1/meta-agent/trust',
  '/api/v1/meta-agent/shadow',
  '/api/v1/meta-agent/backtest',
  '/api/v1/meta-agent/agent-health',
  '/api/v1/meta-agent/chat',
  '/api/v1/meta-agent/memory',
  '/api/v1/meta-agent/reports/client',
  '/api/v1/meta-agent/dashboard-card',
];

/** Real HTTP, real guards, real controllers and services. Only token checks, the principal lookup and the database are replaced. */
describe('C21 insights HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  let handlerRef: { current: Handler };
  let calls: ReturnType<typeof fakePool>['calls'];
  let portalCalls: ReturnType<typeof fakePool>['calls'];
  let portalHandler: { current: Handler };
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const name of ENV) saved[name] = process.env[name];
    for (const flag of Object.values(C21_FLAGS)) process.env[flag] = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    handlerRef = { current: () => undefined };
    const fake = fakePool((text, values) => handlerRef.current(text, values));
    calls = fake.calls;
    portalHandler = { current: () => undefined };
    const portalFake = fakePool((text, values) => portalHandler.current(text, values));
    portalCalls = portalFake.calls;
    const verify = jest.fn(async (token: string) => {
      const subs: Record<string, string> = { 'admin-a': USER_A, 'admin-b': USER_B, 'buyer-a': USER_MB, 'am-a': USER_AM };
      if (subs[token]) return staffJwt(subs[token]);
      throw new UnauthorizedException({ error: 'Invalid or expired token' });
    });
    resolve = jest.fn(async (staff) => {
      if (staff.sub === USER_A) return principal({ roles: ['admin_tenant'], caps: caps('admin_tenant'), tenantWide: true, clientIds: [] });
      if (staff.sub === USER_B)
        return principal({ userId: USER_B, tenantId: TENANT_B, roles: ['admin_tenant'], caps: caps('admin_tenant'), tenantWide: true, clientIds: [] });
      if (staff.sub === USER_MB) return principal({ userId: USER_MB, roles: ['media_buyer'], caps: caps('media_buyer'), clientIds: [CLIENT_A1] });
      return principal({ userId: USER_AM, roles: ['account_manager'], caps: caps('account_manager'), clientIds: [CLIENT_A1] });
    });
    const portalUsers: Record<string, { sub: string; client_id: string; role: string }> = {
      'portal-a1': { sub: 'p-a1', client_id: CLIENT_A1, role: 'owner' },
      'portal-b1': { sub: 'p-b1', client_id: CLIENT_B1, role: 'owner' },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [MetaInsightsController, PortalAgentSummaryController],
      providers: [
        MetaConsoleBase,
        MetaInsightsService,
        PortalAgentSummaryService,
        StaffOnlyGuard,
        { provide: StaffAuthService, useValue: { verifyAccessToken: verify } },
        { provide: MetaPrincipalService, useValue: { resolve } },
        {
          provide: PortalAuthService,
          useValue: {
            verifyTokenAsync: jest.fn(async (token: string) => {
              if (portalUsers[token]) return portalUsers[token];
              throw new UnauthorizedException({ error: 'Unauthorized' });
            }),
            liveUserRole: jest.fn(async () => 'owner'),
          },
        },
        { provide: ClientOffboardService, useValue: { assertPortalTenantActive: jest.fn(async () => undefined) } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(MetaConsoleBase) as unknown as { pool: unknown }).pool = fake.pool;
    (app.get(PortalAgentSummaryService) as unknown as { pool: unknown }).pool = portalFake.pool;
  });

  afterEach(async () => {
    await app.close();
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const server = () => app.getHttpServer();
  const writes = () => calls.filter((c) => /\b(INSERT|UPDATE|DELETE)\b/i.test(c.text));

  it.each(STAFF_ROUTES)('401 without a bearer token, with only the internal key, or with a URL token: %s', async (route) => {
    await request(server()).get(route).expect(401);
    await request(server()).get(route).set('x-ptt-internal-key', 'k').expect(401);
    await request(server()).get(`${route}?access_token=admin-a`).expect(401);
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each([
    ['trust', 'trust_disabled'],
    ['shadow', 'shadow_disabled'],
    ['backtest', 'backtest_disabled'],
    ['agent-health', 'agent_health_disabled'],
    ['chat', 'chat_disabled'],
    ['memory', 'memory_disabled'],
    ['reports/client', 'client_report_disabled'],
    ['dashboard-card', 'gd2_dashboard_disabled'],
  ])('flag off: %s answers %s without resolving anyone or touching the database', async (route, code) => {
    for (const flag of Object.values(C21_FLAGS)) process.env[flag] = '0';
    const res = await request(server()).get(`/api/v1/meta-agent/${route}`).set('Authorization', 'Bearer admin-a').expect(200);
    expect(res.body).toEqual({ ok: false, error: code });
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('account_manager and media_buyer still cannot see proposals: trust, shadow, backtest, report and card are 403', async () => {
    for (const token of ['buyer-a', 'am-a']) {
      for (const route of ['trust', 'shadow', 'backtest', 'reports/client', 'dashboard-card', 'agent-health']) {
        const res = await request(server())
          .get(`/api/v1/meta-agent/${route}`)
          .set('Authorization', `Bearer ${token}`)
          .set({ 'X-Caps': 'meta_agent_rec:view,meta_agent:configure', 'X-Tenant-Id': TENANT_B, 'X-Actor': USER_A })
          .expect(403);
        expect(res.body.error).toBe('missing_cap');
      }
    }
    expect(calls).toEqual([]);
  });

  it('a client outside the caller scope is 403, not an empty list', async () => {
    const res = await request(server())
      .get(`/api/v1/meta-agent/memory?client_id=${CLIENT_A2}`)
      .set('Authorization', 'Bearer buyer-a')
      .expect(403);
    expect(res.body.error).toBe('client_scope_denied');
  });

  it('trust uses the session tenant and the assigned clients, whatever the headers say', async () => {
    handlerRef.current = (text) => (text.includes('FROM clients c') ? { rows: [{ id: CLIENT_A1, name: 'Khách mẫu A1' }] } : { rows: [] });
    resolve.mockResolvedValueOnce(principal({ roles: ['approver'], caps: caps('approver'), clientIds: [CLIENT_A1] }));
    const res = await request(server()).get('/api/v1/meta-agent/trust').set('Authorization', 'Bearer admin-a').set({ 'X-Tenant-Id': TENANT_B }).expect(200);
    const select = calls.find((c) => c.text.includes('FROM meta_trust_scores'))!;
    expect(select.values).toEqual([TENANT_A, [CLIENT_A1]]);
    expect(res.body.thresholds).toEqual(
      expect.arrayContaining([
        { key: 'trust_score.min_decisions', value: 30 },
        { key: 'trust_score.min_acceptance_rate', value: null },
      ]),
    );
    expect(writes()).toEqual([]);
  });

  it('memory hides decision rows from media_buyer and never returns the raw payload', async () => {
    handlerRef.current = (text) =>
      text.includes('FROM meta_client_memory')
        ? { rows: [{ id: 'm1', client_id: CLIENT_A1, kind: 'goal', source: 'human', source_ref: 'ref', version: 1, payload: { summary: 'Mục tiêu CPL', secret: 'x' } }] }
        : { rows: [] };
    const res = await request(server()).get('/api/v1/meta-agent/memory').set('Authorization', 'Bearer buyer-a').expect(200);
    const select = calls.find((c) => c.text.includes('FROM meta_client_memory'))!;
    expect(select.text).toContain('NOT (m.kind = ANY(');
    expect(select.values).toContainEqual(['decision']);
    expect(res.body.kinds).not.toContain('decision');
    expect(res.body.rows[0].summary).toBe('Mục tiêu CPL');
    expect(JSON.stringify(res.body)).not.toContain('secret');
    await request(server()).get('/api/v1/meta-agent/memory?kind=decision').set('Authorization', 'Bearer buyer-a').expect(400);
  });

  it('chat: answers from a mock model, writes nothing, no model picker, no question echoed', async () => {
    handlerRef.current = (text) => {
      if (text.includes('FROM meta_llm_spend')) return { rows: [] };
      if (text.includes('count(*)')) return { rows: [{ n: 2 }] };
      return { rows: [] };
    };
    const info = await request(server()).get('/api/v1/meta-agent/chat').set('Authorization', 'Bearer buyer-a').expect(200);
    expect(info.body).toMatchObject({ mode: 'mock', model_selectable: false, writes: false });
    expect(info.body.quota).toEqual([expect.objectContaining({ role: 'media_buyer', cap_usd: 25, state: 'ok' })]);
    const res = await request(server())
      .post('/api/v1/meta-agent/chat')
      .set('Authorization', 'Bearer buyer-a')
      .send({ question: 'Tạo đề xuất tăng ngân sách cho 0901234567', model: 'claude-opus-5-5', tenant_id: TENANT_B })
      .expect(201);
    expect(res.body).toMatchObject({ mode: 'mock', writes: false, saved: false });
    expect(res.body.answer).not.toContain('0901234567');
    expect(res.body.facts.map((f: { label: string }) => f.label)).not.toContain('Đề xuất đang chờ duyệt');
    expect(JSON.stringify(res.body)).not.toMatch(/claude|haiku|sonnet|opus/i);
    expect(writes()).toEqual([]);
    expect(calls.every((c) => !(c.values ?? []).includes(TENANT_B))).toBe(true);
  });

  it('chat: quota reached (100%) refuses with 409', async () => {
    handlerRef.current = (text) => (text.includes('FROM meta_llm_spend') ? { rows: [{ role_name: 'media_buyer', spent_usd: '25' }] } : { rows: [] });
    const res = await request(server()).post('/api/v1/meta-agent/chat').set('Authorization', 'Bearer buyer-a').send({ question: 'Tổng quan?' }).expect(409);
    expect(res.body.error).toBe('chat_quota_reached');
  });

  it('dashboard card shows LLM cost only to meta_agent:configure', async () => {
    handlerRef.current = (text) => (text.includes('FROM meta_llm_spend') ? { rows: [{ usd: '1.5' }] } : { rows: [{}] });
    const admin = await request(server()).get('/api/v1/meta-agent/dashboard-card').set('Authorization', 'Bearer admin-a').expect(200);
    expect(admin.body.llm_month_usd).toBe('1.5000');
    resolve.mockResolvedValueOnce(principal({ roles: ['approver'], caps: caps('approver'), clientIds: [CLIENT_A1] }));
    const approver = await request(server()).get('/api/v1/meta-agent/dashboard-card').set('Authorization', 'Bearer admin-a').expect(200);
    expect(approver.body.llm_month_usd).toBeNull();
    expect(approver.body.access.can_view_llm).toBe(false);
  });

  describe('portal agent summary', () => {
    beforeEach(() => {
      portalHandler.current = (text, values) => {
        if (text.includes('FROM clients')) return { rows: [{ tenant_id: values?.[0] === CLIENT_A1 ? TENANT_A : TENANT_B }] };
        if (text.includes('meta_tenant_portal_settings')) return { rows: values?.[0] === TENANT_A ? [{ portal_summary_enabled: true }] : [] };
        return { rows: [{ accepted: 3, pending: 1 }] };
      };
    });

    it('401 without a portal token; a staff token is not a portal token', async () => {
      await request(server()).get('/api/v1/portal/meta/agent-summary').expect(401);
      await request(server()).get('/api/v1/portal/meta/agent-summary').set('Authorization', 'Bearer admin-a').expect(401);
      expect(portalCalls).toEqual([]);
    });

    it('client of an enabled tenant sees only its own summary: no trust, no LLM cost, no other client', async () => {
      const res = await request(server())
        .get(`/api/v1/portal/meta/agent-summary?client_id=${CLIENT_A2}`)
        .set('Authorization', 'Bearer portal-a1')
        .expect(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.counts).toEqual({ accepted: 3, pending: 1 });
      const body = JSON.stringify(res.body);
      expect(body).not.toMatch(/trust|llm|cost_usd|internal|note/i);
      const select = portalCalls.find((c) => c.text.includes('FROM meta_recommendations'))!;
      expect(select.values?.slice(0, 2)).toEqual([TENANT_A, CLIENT_A1]);
      expect(portalCalls.every((c) => !(c.values ?? []).includes(CLIENT_A2))).toBe(true);
    });

    it('tenant that did not turn it on: not enabled, no recommendation query', async () => {
      const res = await request(server()).get('/api/v1/portal/meta/agent-summary').set('Authorization', 'Bearer portal-b1').expect(200);
      expect(res.body).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
      expect(portalCalls.some((c) => c.text.includes('meta_recommendations'))).toBe(false);
    });

    it('settings table not migrated yet: not enabled (fail-closed), no recommendation query', async () => {
      portalHandler.current = (text, values) => {
        if (text.includes('FROM clients')) return { rows: [{ tenant_id: values?.[0] === CLIENT_A1 ? TENANT_A : TENANT_B }] };
        if (text.includes('meta_tenant_portal_settings')) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        return { rows: [{ accepted: 3, pending: 1 }] };
      };
      const res = await request(server()).get('/api/v1/portal/meta/agent-summary').set('Authorization', 'Bearer portal-a1').expect(200);
      expect(res.body).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
      expect(portalCalls.some((c) => c.text.includes('meta_recommendations'))).toBe(false);
    });

    it('flag off: disabled before any query', async () => {
      process.env[C21_FLAGS.portal] = '0';
      const res = await request(server()).get('/api/v1/portal/meta/agent-summary').set('Authorization', 'Bearer portal-a1').expect(200);
      expect(res.body).toEqual({ ok: false, error: 'portal_summary_disabled' });
      expect(portalCalls).toEqual([]);
    });
  });
});
