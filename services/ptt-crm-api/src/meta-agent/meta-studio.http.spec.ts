import { createHmac } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ClientOffboardService } from '../agency/client-offboard.service';
import { AppConfigService } from '../config/app-config.service';
import { PortalAuthService } from '../portal/portal-auth.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, TENANT_B, USER_A, USER_B, fakePool, principal, staffJwt } from './meta-agent-testkit-spec';
import { MetaPrincipalService } from './meta-principal.service';
import { STUDIO_HEADERS, studioCanonical } from './meta-studio-signature';
import { MetaStudioController, PortalStudioController } from './meta-studio.controller';
import { MetaStudioService } from './meta-studio.service';
import { StaffOnlyGuard } from './staff-only.guard';

const KEY = 'test-only-signing-key';
const USER_NOVIEW = '33333333-0000-4000-8000-00000000000c';
const USER_MULTI = '55555555-0000-4000-8000-00000000000e';
const USER_NONE = '66666666-0000-4000-8000-00000000000f';
const ENV = ['PTT_META_STUDIO_SIGNING_KEY', 'PTT_META_STUDIO_INTERNAL_URL', 'PTT_META_AGENT_STUDIO_ROUTES_ENABLED'] as const;

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string; validSignature: boolean };

/** Stand-in for the studio Flask: checks the signature the same way and records who it was told the caller is. */
function fakeFlask(answer: (seen: Seen) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const h = (name: string) => String(req.headers[name] ?? '');
      const canonical = studioCanonical(
        String(req.method),
        String(req.url),
        body,
        {
          tenant: h(STUDIO_HEADERS.tenant),
          client: h(STUDIO_HEADERS.client),
          clientScope: h(STUDIO_HEADERS.clientScope) === '*' ? '*' : h(STUDIO_HEADERS.clientScope).split(','),
          actor: h(STUDIO_HEADERS.actor),
          caps: h(STUDIO_HEADERS.caps).split(','),
          kind: h(STUDIO_HEADERS.kind) as 'staff' | 'client',
        },
        h(STUDIO_HEADERS.timestamp),
        h(STUDIO_HEADERS.nonce),
      );
      const validSignature = createHmac('sha256', KEY).update(canonical).digest('hex') === h(STUDIO_HEADERS.signature);
      const entry = { method: String(req.method), path: String(req.url), headers: req.headers, body, validSignature };
      seen.push(entry);
      const out = validSignature ? answer(entry) : { status: 401, body: { error: 'signature_invalid' } };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  return { server, seen };
}

describe('/api/v1/meta-studio on the main Nest app', () => {
  let app: INestApplication;
  let flask: ReturnType<typeof fakeFlask>;
  let flaskAnswer: (seen: Seen) => { status: number; body: unknown };
  let resolve: jest.Mock;
  let me: jest.Mock;
  const saved: Record<string, string | undefined> = {};
  const fake = fakePool((text, values) => {
    if (/FROM clients/.test(text)) {
      const id = String(values?.[0]);
      return { rows: id === CLIENT_A1 || id === CLIENT_A2 ? [{ tenant_id: TENANT_A }] : id === CLIENT_B1 ? [{ tenant_id: TENANT_B }] : [] };
    }
    return { rows: [] };
  });

  beforeEach(async () => {
    for (const name of ENV) saved[name] = process.env[name];
    flaskAnswer = () => ({ status: 200, body: { title: 'Mục tiêu KPI', rows: [{ id: 'r1', status: 'nháp', created_by: 'seed' }] } });
    flask = fakeFlask((seen) => flaskAnswer(seen));
    await new Promise<void>((done) => flask.server.listen(0, '127.0.0.1', done));
    process.env.PTT_META_STUDIO_SIGNING_KEY = KEY;
    process.env.PTT_META_STUDIO_INTERNAL_URL = `http://127.0.0.1:${(flask.server.address() as AddressInfo).port}`;
    process.env.PTT_META_AGENT_STUDIO_ROUTES_ENABLED = '1';

    const verify = jest.fn(async (token: string) => {
      if (token === 'staff-a') return staffJwt(USER_A);
      if (token === 'staff-b') return staffJwt(USER_B);
      if (token === 'staff-noview') return staffJwt(USER_NOVIEW);
      if (token === 'staff-a-multi') return staffJwt(USER_MULTI);
      if (token === 'staff-a-none') return staffJwt(USER_NONE);
      if (token === 'staff-notenant') return staffJwt('44444444-0000-4000-8000-00000000000d');
      if (token === 'chat') return staffJwt(USER_A, { scope: 'chat' });
      throw new UnauthorizedException({ error: 'Invalid or expired token' });
    });
    me = jest.fn(async (staff: { sub: string }) => ({
      caps:
        staff.sub === USER_NOVIEW
          ? [{ section: 'crm_leads', action: 'view' }]
          : [
              { section: 'crm_facebook_ads', action: 'view' },
              ...(staff.sub === USER_A ? [{ section: 'meta_agent', action: 'approve' }] : []),
            ],
    }));
    resolve = jest.fn(async (staff: { sub: string }) => {
      if (staff.sub === USER_A) return principal({ userId: USER_A, tenantId: TENANT_A, roles: ['approver'], clientIds: [CLIENT_A1] });
      if (staff.sub === USER_B) return principal({ userId: USER_B, tenantId: TENANT_B, roles: ['admin_tenant'], tenantWide: true, clientIds: [] });
      if (staff.sub === USER_NOVIEW) return principal({ userId: USER_NOVIEW });
      if (staff.sub === USER_MULTI) return principal({ userId: USER_MULTI, tenantId: TENANT_A, roles: ['approver'], clientIds: [CLIENT_A2, CLIENT_A1] });
      if (staff.sub === USER_NONE) return principal({ userId: USER_NONE, tenantId: TENANT_A, roles: ['approver'], clientIds: [] });
      const { ForbiddenException } = await import('@nestjs/common');
      throw new ForbiddenException({ error: 'tenant_scope_denied' });
    });
    const portalUsers: Record<string, { sub: string; email: string; client_id: string; role: 'approver' | 'viewer'; iat: number; exp: number }> = {
      'portal-a1': { sub: 'portal-user-a1', email: '', client_id: CLIENT_A1, role: 'approver', iat: 1, exp: 9999999999 },
      'portal-a2-viewer': { sub: 'portal-user-a2', email: '', client_id: CLIENT_A2, role: 'viewer', iat: 1, exp: 9999999999 },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [PortalStudioController, MetaStudioController],
      providers: [
        MetaStudioService,
        StaffOnlyGuard,
        { provide: StaffAuthService, useValue: { verifyAccessToken: verify, me } },
        { provide: MetaPrincipalService, useValue: { resolve } },
        {
          provide: PortalAuthService,
          useValue: {
            verifyTokenAsync: jest.fn(async (token: string) => {
              if (portalUsers[token]) return portalUsers[token];
              throw new UnauthorizedException({ error: 'Unauthorized' });
            }),
            liveUserRole: jest.fn(async (sub: string) => Object.values(portalUsers).find((u) => u.sub === sub)?.role ?? null),
          },
        },
        { provide: ClientOffboardService, useValue: { assertPortalTenantActive: jest.fn(async () => undefined) } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(MetaStudioService) as unknown as { pool: unknown }).pool = fake.pool;
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((done) => flask.server.close(() => done()));
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const server = () => app.getHttpServer();
  const forged = {
    'X-Tenant-Id': TENANT_B,
    'X-Client-Id': CLIENT_B1,
    'X-Actor': USER_B,
    'X-Caps': 'meta_agent:approve,kb_source:approve',
    'X-Kind': 'client',
    'X-Empty': '1',
    'X-Fail': '1',
  };

  it('flag off returns 404 and does not call the studio', async () => {
    delete process.env.PTT_META_AGENT_STUDIO_ROUTES_ENABLED;
    const staff = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a');
    expect([staff.status, staff.body.error]).toEqual([404, 'meta_studio_disabled']);
    const portal = await request(server()).get('/api/v1/meta-studio/portal-kb').set('Authorization', 'Bearer portal-a1');
    expect([portal.status, portal.body.error]).toEqual([404, 'meta_studio_disabled']);
    expect(flask.seen).toEqual([]);
  });

  it('401 in Vietnamese without a Bearer, with a bad token, a URL token, a chat token or only forged headers; Flask is never called', async () => {
    for (const call of [
      () => request(server()).get('/api/v1/meta-studio/kpi'),
      () => request(server()).get('/api/v1/meta-studio/kpi').set(forged),
      () => request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer nope'),
      () => request(server()).get('/api/v1/meta-studio/kpi?access_token=staff-a'),
      () => request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer chat'),
      () => request(server()).post('/api/v1/meta-studio/sac/item-1').send({ decision: 'approve' }),
      () => request(server()).get('/api/v1/meta-studio/portal-kb'),
    ]) {
      const res = await call();
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.');
      expect(JSON.stringify(res.body)).not.toMatch(/rows|Mục tiêu/);
    }
    expect(flask.seen).toEqual([]);
  });

  it('forged X-Tenant-Id / X-Caps / X-Actor / X-Kind of another tenant change nothing: Flask gets the real tenant, actor, client and caps, signed', async () => {
    const res = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a').set(forged).expect(200);
    expect(res.body.rows).toHaveLength(1);
    expect(flask.seen).toHaveLength(1);
    const [call] = flask.seen;
    expect(call.validSignature).toBe(true);
    expect(call.path).toBe('/api/v1/meta-studio/kpi');
    expect(call.headers[STUDIO_HEADERS.tenant]).toBe(TENANT_A);
    expect(call.headers[STUDIO_HEADERS.actor]).toBe(USER_A);
    expect(call.headers[STUDIO_HEADERS.client]).toBe('');
    expect(call.headers[STUDIO_HEADERS.clientScope]).toBe(CLIENT_A1);
    expect(call.headers[STUDIO_HEADERS.kind]).toBe('staff');
    expect(call.headers[STUDIO_HEADERS.caps]).toBe('crm_facebook_ads:view,meta_agent:approve');
    for (const name of ['x-tenant-id', 'x-client-id', 'x-actor', 'x-caps', 'x-kind', 'x-empty', 'x-fail', 'authorization']) {
      expect(call.headers[name]).toBeUndefined();
    }
  });

  it('a staff member with several clients signs all of them, sorted, whatever order the database returns', async () => {
    await request(server()).get('/api/v1/meta-studio/audit').set('Authorization', 'Bearer staff-a-multi').set(forged).expect(200);
    const [call] = flask.seen;
    expect(call.validSignature).toBe(true);
    expect(call.headers[STUDIO_HEADERS.clientScope]).toBe([CLIENT_A1, CLIENT_A2].sort().join(','));
  });

  it('a staff member assigned to no client signs an empty scope, not the whole tenant', async () => {
    await request(server()).get('/api/v1/meta-studio/audit').set('Authorization', 'Bearer staff-a-none').expect(200);
    const [call] = flask.seen;
    expect(call.validSignature).toBe(true);
    expect(call.headers[STUDIO_HEADERS.clientScope]).toBe('');
  });

  it('a tenant-wide user of tenant B sends tenant B, scope "*" and no client; caps without approve stay without approve', async () => {
    await request(server()).post('/api/v1/meta-studio/sac/item-1').set('Authorization', 'Bearer staff-b').set(forged).send({ decision: 'approve' });
    const [call] = flask.seen;
    expect(call.headers[STUDIO_HEADERS.tenant]).toBe(TENANT_B);
    expect(call.headers[STUDIO_HEADERS.client]).toBe('');
    expect(call.headers[STUDIO_HEADERS.clientScope]).toBe('*');
    expect(call.headers[STUDIO_HEADERS.caps]).toBe('crm_facebook_ads:view');
    expect(JSON.parse(call.body)).toEqual({ decision: 'approve' });
    expect(call.path).toBe('/api/v1/meta-studio/sac/item-1');
  });

  it('403 in Vietnamese and no data for a user without the Meta Ads Agent cap, without a tenant, or naming a client out of scope', async () => {
    const noView = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-noview').expect(403);
    expect(noView.body).toEqual({ error: 'meta_studio_forbidden', message: 'Bạn chưa có quyền xem Meta Ads Agent.' });
    const noTenant = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-notenant').expect(403);
    expect(noTenant.body.error).toBe('tenant_scope_denied');
    expect(noTenant.body.message).toMatch(/chưa được gán vào tenant/);
    const outOfScope = await request(server())
      .post('/api/v1/meta-studio/season')
      .set('Authorization', 'Bearer staff-a')
      .send({ action: 'create', fields: { name: 'x', start: '2026-01-01', end: '2026-01-02', client_id: CLIENT_A2 } })
      .expect(403);
    expect(outOfScope.body.error).toBe('client_scope_denied');
    expect(flask.seen).toEqual([]);
  });

  it('Flask business errors pass through (creator cannot approve); an unknown screen or portal-kb on the staff route is 404', async () => {
    flaskAnswer = () => ({ status: 403, body: { error: 'creator_cannot_approve' } });
    const own = await request(server()).post('/api/v1/meta-studio/brand/item-1').set('Authorization', 'Bearer staff-a').send({ decision: 'approve' }).expect(403);
    expect(own.body.error).toBe('creator_cannot_approve');
    await request(server()).get('/api/v1/meta-studio/unknown').set('Authorization', 'Bearer staff-a').expect(404);
    expect(flask.seen).toHaveLength(1);
  });

  it('portal: the client comes from the portal token, the tenant from clients; URL or header client ids change nothing', async () => {
    await request(server())
      .get(`/api/v1/meta-studio/portal-kb?client_id=${CLIENT_B1}&tenant_id=${TENANT_B}`)
      .set('Authorization', 'Bearer portal-a1')
      .set(forged)
      .expect(200);
    const [call] = flask.seen;
    expect(call.validSignature).toBe(true);
    expect(call.path).toBe('/api/v1/meta-studio/portal-kb');
    expect(call.headers[STUDIO_HEADERS.tenant]).toBe(TENANT_A);
    expect(call.headers[STUDIO_HEADERS.client]).toBe(CLIENT_A1);
    expect(call.headers[STUDIO_HEADERS.clientScope]).toBe(CLIENT_A1);
    expect(call.headers[STUDIO_HEADERS.kind]).toBe('client');
    expect(call.headers[STUDIO_HEADERS.actor]).toBe('portal-user-a1');
    expect(call.headers[STUDIO_HEADERS.caps]).toBe('kb_source:approve,meta_agent:approve');
  });

  it('portal: a staff token is not a portal token, and a portal token is not a staff token', async () => {
    await request(server()).get('/api/v1/meta-studio/portal-kb').set('Authorization', 'Bearer staff-a').expect(401);
    await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer portal-a1').expect(401);
    expect(flask.seen).toEqual([]);
  });

  it('portal viewer: read only, no approve caps', async () => {
    await request(server()).get('/api/v1/meta-studio/portal-kb').set('Authorization', 'Bearer portal-a2-viewer').expect(200);
    expect(flask.seen[0].headers[STUDIO_HEADERS.caps]).toBe('');
    expect(flask.seen[0].headers[STUDIO_HEADERS.client]).toBe(CLIENT_A2);
    const write = await request(server()).post('/api/v1/meta-studio/portal-kb/item-1').set('Authorization', 'Bearer portal-a2-viewer').send({ decision: 'approve' });
    expect(write.status).toBe(403);
    expect(write.body.message).toBe('Tài khoản Chỉ xem không được thay đổi dữ liệu.');
    expect(flask.seen).toHaveLength(1);
  });

  it('no signing key: 503, nothing sent; Flask down: 502; Flask refusing the signature is not shown as an expired session', async () => {
    delete process.env.PTT_META_STUDIO_SIGNING_KEY;
    const unset = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a').expect(503);
    expect(unset.body.message).toMatch(/chưa được cấu hình/);
    expect(flask.seen).toEqual([]);

    process.env.PTT_META_STUDIO_SIGNING_KEY = 'a-different-key';
    const rejected = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a').expect(502);
    expect(rejected.body.error).toBe('studio_rejected');

    process.env.PTT_META_STUDIO_SIGNING_KEY = KEY;
    process.env.PTT_META_STUDIO_INTERNAL_URL = 'http://127.0.0.1:1';
    const down = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a').expect(502);
    expect(down.body.message).toMatch(/Không kết nối được/);
  });

  it('the response never carries a wildcard CORS header from this module', async () => {
    const res = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
