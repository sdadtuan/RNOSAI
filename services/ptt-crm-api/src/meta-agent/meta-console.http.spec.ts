import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppConfigService } from '../config/app-config.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { AuditFullService } from './audit-full.service';
import { C20_CAPS, MetaConsoleBase } from './meta-console.base';
import { AuditFullController, PreflightController, SettingsController } from './meta-console.controllers';
import { MetaPrincipalService } from './meta-principal.service';
import { PreflightService } from './preflight.service';
import { SettingsService } from './settings.service';
import { StaffOnlyGuard } from './staff-only.guard';
import { CLIENT_A1, TENANT_A, TENANT_B, USER_A, USER_B, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';

const FLAGS = [
  'PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED',
  'PTT_META_AGENT_PREFLIGHT_ENABLED',
  'PTT_META_AGENT_AUDIT_FULL_ENABLED',
  'PTT_META_AGENT_AUDIT_LOG_ENABLED',
  'PTT_META_AGENT_TENANT_RLS_ENABLED',
] as const;
const ALL = new Set(Object.values(C20_CAPS));

/** Real HTTP, real guard, real controllers and services. Only the token check, the principal lookup and the database are replaced. */
describe('C20 console HTTP', () => {
  let app: INestApplication;
  let verify: jest.Mock;
  let resolve: jest.Mock;
  let handlerRef: { current: Handler };
  let calls: ReturnType<typeof fakePool>['calls'];
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const name of FLAGS) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED = '1';
    process.env.PTT_META_AGENT_PREFLIGHT_ENABLED = '1';
    process.env.PTT_META_AGENT_AUDIT_FULL_ENABLED = '1';
    process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    handlerRef = { current: () => undefined };
    const fake = fakePool((text, values) => handlerRef.current(text, values));
    calls = fake.calls;
    verify = jest.fn(async (token: string) => {
      if (token === 'good-a') return staffJwt(USER_A);
      if (token === 'good-b') return staffJwt(USER_B);
      if (token === 'chat') return staffJwt(USER_A, { scope: 'chat' });
      throw new UnauthorizedException({ error: 'Invalid or expired token' });
    });
    resolve = jest.fn(async (staff) =>
      staff.sub === USER_A
        ? principal({ caps: new Set([C20_CAPS.settingsView]), clientIds: [CLIENT_A1] })
        : principal({ userId: USER_B, tenantId: TENANT_B, caps: ALL, tenantWide: true, clientIds: [], roles: ['admin_tenant'] }),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [SettingsController, PreflightController, AuditFullController],
      providers: [
        MetaConsoleBase,
        SettingsService,
        PreflightService,
        AuditFullService,
        StaffOnlyGuard,
        { provide: StaffAuthService, useValue: { verifyAccessToken: verify } },
        { provide: MetaPrincipalService, useValue: { resolve } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(MetaConsoleBase) as unknown as { pool: unknown }).pool = fake.pool;
  });

  afterEach(async () => {
    await app.close();
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const ROUTES = [
    '/api/v1/meta-agent/settings',
    '/api/v1/meta-agent/settings/autonomy',
    '/api/v1/meta-agent/settings/params',
    '/api/v1/meta-agent/preflight',
    '/api/v1/meta-agent/audit-full',
    '/api/v1/meta-agent/audit-full/pdf',
  ];

  it.each(ROUTES)('401 without a bearer token, with only the internal key, or with a token in the URL: %s', async (route) => {
    await request(app.getHttpServer()).get(route).expect(401);
    await request(app.getHttpServer()).get(route).set('x-ptt-internal-key', 'k').expect(401);
    await request(app.getHttpServer()).get(`${route}${route.includes('?') ? '&' : '?'}access_token=good-a`).expect(401);
    await request(app.getHttpServer()).get(route).set('Authorization', 'Bearer chat').expect(401);
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('ignores forged caps, tenant and actor headers: a settings viewer still cannot read roles, LLM or audit', async () => {
    const forged = {
      'x-staff-caps': 'meta_agent_audit:view,meta_agent_audit:export,tenant_users:manage,meta_agent:configure',
      'x-tenant-id': TENANT_B,
      'x-meta-tenant': TENANT_B,
      'x-actor': USER_B,
    };
    for (const route of ['/api/v1/meta-agent/settings/roles', '/api/v1/meta-agent/settings/llm', '/api/v1/meta-agent/audit-full', '/api/v1/meta-agent/audit-full/pdf']) {
      await request(app.getHttpServer()).get(route).set('Authorization', 'Bearer good-a').set(forged).expect(403);
    }
    expect(calls).toEqual([]);
  });

  it('ignores actor and tenant in the body: the audit row and the setting use the session', async () => {
    process.env.PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED = '1';
    resolve.mockResolvedValueOnce(
      principal({ caps: new Set([C20_CAPS.settingsView, C20_CAPS.autonomyManage]), clientIds: [CLIENT_A1] }),
    );
    handlerRef.current = (text) => {
      if (text.includes('FROM client_channel_accounts')) return { rows: [{ '?column?': 1 }] };
      return text.includes('FROM meta_autonomy_settings') ? { rows: [] } : undefined;
    };
    await request(app.getHttpServer())
      .post('/api/v1/meta-agent/settings/autonomy')
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L1', actor_id: 'forged', tenant_id: TENANT_B })
      .expect(201);
    const insert = calls.find((c) => c.text.includes('INSERT INTO meta_autonomy_settings'))!;
    expect((insert.values as unknown[])[1]).toBe(TENANT_A);
    expect((insert.values as unknown[])[5]).toBe(USER_A);
  });

  it('L2 is refused over HTTP with 400 and nothing is written', async () => {
    resolve.mockResolvedValueOnce(principal({ caps: new Set([C20_CAPS.settingsView, C20_CAPS.autonomyManage]) }));
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta-agent/settings/autonomy')
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L2' })
      .expect(400);
    expect(res.body.error).toBe('level_not_allowed');
    expect(calls).toEqual([]);
  });

  it('parallel requests of two tenants never mix: each query carries its own tenant and scope', async () => {
    handlerRef.current = () => ({ rows: [] });
    resolve.mockImplementation(async (staff) =>
      staff.sub === USER_A
        ? principal({ caps: new Set([C20_CAPS.preflightView]), clientIds: [CLIENT_A1] })
        : principal({ userId: USER_B, tenantId: TENANT_B, caps: ALL, tenantWide: true, clientIds: [], roles: ['admin_tenant'] }),
    );
    await app.listen(0);
    const url = await app.getUrl();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        request(url)
          .get('/api/v1/meta-agent/preflight')
          .set('Authorization', `Bearer ${index % 2 === 0 ? 'good-a' : 'good-b'}`),
      ),
    );
    expect(results.every((res) => res.status === 200)).toBe(true);
    const tenants = calls.map((c) => (c.values as unknown[] | undefined)?.[0]).filter((v) => typeof v === 'string');
    expect(new Set(tenants)).toEqual(new Set([TENANT_A, TENANT_B]));
    const countA = tenants.filter((t) => t === TENANT_A).length;
    const countB = tenants.filter((t) => t === TENANT_B).length;
    expect(countA).toBeGreaterThan(0);
    // Tenant A is an assigned-scope caller: its client queries carry A's client list. B is tenant-wide: never scoped.
    for (const call of calls) {
      const first = (call.values as unknown[] | undefined)?.[0];
      const scoped = /client_id = ANY\(|c\.id = ANY\(/.test(call.text);
      if (scoped) {
        expect(first).toBe(TENANT_A);
        expect((call.values as unknown[]).some((v) => Array.isArray(v) && v.length === 1 && v[0] === CLIENT_A1)).toBe(true);
      }
    }
    expect(countA).toBeGreaterThan(0);
    expect(countB).toBeGreaterThan(0);
  });

  it('the PDF is a real PDF, application/pdf, with no PII from the findings', async () => {
    handlerRef.current = (text) =>
      text.includes('FROM meta_audit_findings')
        ? {
            rows: [
              { id: '1', code: 'AUD-06', severity: 'high', object_id: 'aud_1', evidence: { evidence: 'Gọi 0901234567 hoặc a@b.invalid' }, created_at: 'x' },
            ],
          }
        : undefined;
    const res = await request(app.getHttpServer())
      .get('/api/v1/meta-agent/audit-full/pdf')
      .set('Authorization', 'Bearer good-b')
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.body as Buffer;
    expect(body.subarray(0, 4).toString()).toBe('%PDF');
    expect(body.toString('latin1')).not.toMatch(/0901234567|a@b\.invalid/);
  });

  it('the PDF route answers JSON when the page flag is off, and builds nothing', async () => {
    delete process.env.PTT_META_AGENT_AUDIT_FULL_ENABLED;
    const res = await request(app.getHttpServer()).get('/api/v1/meta-agent/audit-full/pdf').set('Authorization', 'Bearer good-b').expect(200);
    expect(res.body).toEqual({ ok: false, error: 'audit_full_disabled' });
    expect(resolve).not.toHaveBeenCalled();
  });
});
