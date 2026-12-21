import { createHmac } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { ForbiddenException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ClientOffboardService } from '../agency/client-offboard.service';
import { AppConfigService } from '../config/app-config.service';
import { PortalAuthService } from '../portal/portal-auth.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, TENANT_B, USER_A, USER_B, fakePool, principal, staffJwt } from './meta-agent-testkit-spec';
import { GD3_FLAGS, GD3_ROUTES, anyGd3RouteEnabled } from './meta-gd3-routes';
import { GD3_HEADERS, gd3Canonical, signGd3Request } from './meta-gd3-signature';
import { Gd3AutonomyController, Gd3CrController, Gd3DraftController, Gd3PortalController, Gd3RiskController } from './meta-gd3.controllers';
import { MetaGd3Service } from './meta-gd3.service';
import { MetaPrincipalService } from './meta-principal.service';
import { StaffOnlyGuard } from './staff-only.guard';

const KEY = 'test-only-gd3-key';
const USER_AM = '77777777-0000-4000-8000-000000000011';
const CR = 'c0000000-0000-4000-8000-0000000000c1';
const ENV = ['PTT_META_GD3_API_SIGNING_KEY', 'PTT_META_GD3_API_INTERNAL_URL', ...Object.values(GD3_FLAGS)] as const;
/** Same vector as tests/test_meta_agent_gd3_d13_api.py (VECTOR). */
const PY_VECTOR = '4306241a72c0ccfcbc33b3dfef98e25236f43ea4a0d7b843c2ac192d103e57b7';

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string; valid: boolean };

/** Stand-in for ptt_meta/cr_api.py: checks the GĐ3 signature and records who it was told the caller is. */
function fakeApi(answer: (seen: Seen) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const h = (name: string) => String(req.headers[name] ?? '');
      const scope = h(GD3_HEADERS.clientScope);
      const canonical = gd3Canonical(
        String(req.method),
        String(req.url),
        body,
        {
          tenant: h(GD3_HEADERS.tenant),
          client: h(GD3_HEADERS.client),
          clientScope: scope === '*' ? '*' : scope ? scope.split(',') : [],
          actor: h(GD3_HEADERS.actor),
          kind: h(GD3_HEADERS.kind) as 'staff' | 'client',
          requestId: h(GD3_HEADERS.requestId),
        },
        h(GD3_HEADERS.timestamp),
        h(GD3_HEADERS.nonce),
      );
      const valid = createHmac('sha256', KEY).update(canonical).digest('hex') === h(GD3_HEADERS.signature);
      const entry = { method: String(req.method), path: String(req.url), headers: req.headers, body, valid };
      seen.push(entry);
      const out = valid ? answer(entry) : { status: 401, body: { error: 'signature_invalid' } };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  return { server, seen };
}

describe('GĐ3 D13 routes on the main Nest app', () => {
  let app: INestApplication;
  let api: ReturnType<typeof fakeApi>;
  let answer: (seen: Seen) => { status: number; body: unknown };
  let resolve: jest.Mock;
  let portalEnabled = true;
  const saved: Record<string, string | undefined> = {};
  const fake = fakePool((text, values) => {
    if (/FROM clients/.test(text)) {
      const id = String(values?.[0]);
      return { rows: id === CLIENT_A1 || id === CLIENT_A2 ? [{ tenant_id: TENANT_A }] : id === CLIENT_B1 ? [{ tenant_id: TENANT_B }] : [] };
    }
    if (/meta_tenant_portal_settings/.test(text)) return { rows: portalEnabled ? [{ portal_summary_enabled: true }] : [] };
    return { rows: [] };
  });

  const allOn = () => {
    for (const flag of Object.values(GD3_FLAGS)) process.env[flag] = '1';
  };

  beforeEach(async () => {
    for (const name of ENV) saved[name] = process.env[name];
    for (const flag of Object.values(GD3_FLAGS)) delete process.env[flag];
    portalEnabled = true;
    answer = () => ({ status: 200, body: { ok: true, rows: [] } });
    api = fakeApi((seen) => answer(seen));
    await new Promise<void>((done) => api.server.listen(0, '127.0.0.1', done));
    process.env.PTT_META_GD3_API_SIGNING_KEY = KEY;
    process.env.PTT_META_GD3_API_INTERNAL_URL = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;

    const verify = jest.fn(async (token: string) => {
      if (token === 'staff-a') return staffJwt(USER_A);
      if (token === 'staff-b') return staffJwt(USER_B);
      if (token === 'staff-am') return staffJwt(USER_AM);
      if (token === 'chat') return staffJwt(USER_A, { scope: 'chat' });
      throw new UnauthorizedException({ error: 'Invalid or expired token' });
    });
    resolve = jest.fn(async (staff: { sub: string }) => {
      if (staff.sub === USER_A) return principal({ userId: USER_A, tenantId: TENANT_A, roles: ['approver'], clientIds: [CLIENT_A1] });
      if (staff.sub === USER_B) return principal({ userId: USER_B, tenantId: TENANT_B, roles: ['admin_tenant'], tenantWide: true, clientIds: [] });
      if (staff.sub === USER_AM) return principal({ userId: USER_AM, tenantId: TENANT_A, roles: ['account_manager'], clientIds: [CLIENT_A1] });
      throw new ForbiddenException({ error: 'tenant_scope_denied' });
    });
    const portalUsers: Record<string, { sub: string; email: string; client_id: string; role: 'approver' | 'viewer'; iat: number; exp: number }> = {
      'portal-a1': { sub: 'portal-user-a1', email: '', client_id: CLIENT_A1, role: 'viewer', iat: 1, exp: 9999999999 },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [Gd3CrController, Gd3AutonomyController, Gd3RiskController, Gd3DraftController, Gd3PortalController],
      providers: [
        MetaGd3Service,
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
            liveUserRole: jest.fn(async (sub: string) => Object.values(portalUsers).find((u) => u.sub === sub)?.role ?? null),
          },
        },
        { provide: ClientOffboardService, useValue: { assertPortalTenantActive: jest.fn(async () => undefined) } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(MetaGd3Service) as unknown as { pool: unknown }).pool = fake.pool;
    fake.calls.length = 0;
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((done) => api.server.close(() => done()));
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const server = () => app.getHttpServer();
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  it('module is not loaded while every GĐ3 flag is off; one flag (the portal flag too) loads it', () => {
    expect(anyGd3RouteEnabled({})).toBe(false);
    expect(anyGd3RouteEnabled({ PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: '0' })).toBe(false);
    expect(anyGd3RouteEnabled({ PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: '1' })).toBe(true);
    expect(anyGd3RouteEnabled({ PTT_META_AGENT_CR_CORE_ENABLED: '1' })).toBe(true);
  });

  it('only the portal flag on: staff routes stay 404 by their own flags, the portal route answers by its flags', async () => {
    process.env.PTT_META_AGENT_PORTAL_SUMMARY_ENABLED = '1';
    for (const path of ['/api/v1/meta-agent/change-requests', '/api/v1/meta-agent/kill-switches', '/api/v1/meta-agent/tokens']) {
      const res = await request(server()).get(path).set(bearer('staff-a'));
      expect([path, res.status, String(res.body.error)]).toEqual([path, 404, expect.stringMatching(/^gd3_\w+_disabled$/)]);
    }
    let res = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a1'));
    expect([res.status, res.body.error]).toEqual([404, 'gd3_cr_disabled']);
    expect(api.seen).toHaveLength(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    res = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a1'));
    expect(res.status).toBe(200);
    expect(api.seen).toHaveLength(1);
  });

  it('flag off: 404 *_disabled before the principal, the database or the internal API is touched', async () => {
    const cases: Array<[string, string, string]> = [
      ['get', '/api/v1/meta-agent/change-requests', 'gd3_cr_disabled'],
      ['post', `/api/v1/meta-agent/change-requests/${CR}/approve`, 'gd3_cr_disabled'],
      ['get', '/api/v1/meta-agent/policy/effective', 'gd3_policy_disabled'],
      ['get', '/api/v1/meta-agent/autonomy/accounts/act_1/l2-gate', 'gd3_l2_disabled'],
      ['post', '/api/v1/meta-agent/autonomy/accounts/act_1/facts', 'gd3_l2_disabled'],
      ['get', '/api/v1/meta-agent/kill-switches', 'gd3_kill_switch_disabled'],
      ['post', '/api/v1/meta-agent/breakers/reset', 'gd3_breakers_disabled'],
      ['get', '/api/v1/meta-agent/tokens', 'gd3_token_disabled'],
      ['get', '/api/v1/meta-agent/gd3-audit', 'gd3_cr_disabled'],
    ];
    for (const [method, path, code] of cases) {
      const res = await (request(server()) as unknown as Record<string, (p: string) => request.Test>)[method](path).set(bearer('staff-a')).send({});
      expect([path, res.status, res.body.error]).toEqual([path, 404, code]);
      expect(res.headers['x-request-id']).toBeTruthy();
    }
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const res = await request(server()).post(`/api/v1/meta-agent/change-requests/${CR}/approve`).set(bearer('staff-a')).send({});
    expect([res.status, res.body.error]).toEqual([404, 'gd3_approval_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(api.seen).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
  });

  it('401 without a staff session, with a chat token or a URL token; nothing forwarded', async () => {
    allOn();
    for (const call of [
      () => request(server()).get('/api/v1/meta-agent/change-requests'),
      () => request(server()).get('/api/v1/meta-agent/change-requests?access_token=staff-a'),
      () => request(server()).get('/api/v1/meta-agent/change-requests').set(bearer('chat')),
      () => request(server()).get('/api/v1/meta-agent/kill-switches').set({ 'X-Tenant-Id': TENANT_B, 'X-Actor': USER_B }),
      () => request(server()).get('/api/v1/portal/meta/changes').set(bearer('staff-a')),
    ]) {
      const res = await call();
      expect(res.status).toBe(401);
    }
    expect(api.seen).toHaveLength(0);
  });

  it('403 when the role does not fit the route; tenant without a principal is 403', async () => {
    allOn();
    let res = await request(server()).post(`/api/v1/meta-agent/change-requests/${CR}/approve`).set(bearer('staff-am')).send({});
    expect([res.status, res.body.error]).toEqual([403, 'role_forbidden']);
    expect(res.body.message).toBe('Vai trò của bạn không được làm thao tác này.');
    res = await request(server()).post('/api/v1/meta-agent/autonomy/accounts/act_1/facts').set(bearer('staff-a')).send({});
    expect([res.status, res.body.error]).toEqual([403, 'role_forbidden']);
    res = await request(server()).get('/api/v1/meta-agent/gd3-audit').set(bearer('staff-am'));
    expect(res.status).toBe(403);
    expect(api.seen).toHaveLength(0);
  });

  it('forged identity fields in the body or query are refused with 400 before forwarding', async () => {
    allOn();
    for (const field of ['actor', 'actor_id', 'tenant_id', 'role', 'autonomy_level', 'grant']) {
      const res = await request(server())
        .post(`/api/v1/meta-agent/change-requests/${CR}/approve`)
        .set(bearer('staff-a'))
        .send({ [field]: USER_B });
      expect([res.status, res.body.error, res.body.fields]).toEqual([400, 'unknown_fields', [field]]);
    }
    const res = await request(server()).get(`/api/v1/meta-agent/change-requests?tenant_id=${TENANT_B}`).set(bearer('staff-a'));
    expect([res.status, res.body.error]).toEqual([400, 'unknown_fields']);
    const arr = await request(server()).post(`/api/v1/meta-agent/change-requests/${CR}/reject`).set(bearer('staff-a')).send([1]);
    expect(arr.status).toBe(400);
    expect(api.seen).toHaveLength(0);
  });

  it('client outside the scope is 403 before forwarding', async () => {
    allOn();
    const res = await request(server()).get(`/api/v1/meta-agent/change-requests?client_id=${CLIENT_A2}`).set(bearer('staff-a'));
    expect([res.status, res.body.error]).toEqual([403, 'client_scope_denied']);
    const kill = await request(server())
      .post('/api/v1/meta-agent/kill-switches/activate')
      .set(bearer('staff-a'))
      .send({ level: 'K3', scope_id: 'act_9', client_id: CLIENT_B1, reason: 'x' });
    expect(kill.status).toBe(403);
    expect(api.seen).toHaveLength(0);
  });

  it('forwards the server-side identity and the request id, signed; forged headers are ignored', async () => {
    allOn();
    const res = await request(server())
      .post(`/api/v1/meta-agent/change-requests/${CR}/reject`)
      .set({ ...bearer('staff-a'), 'X-Request-Id': 'req-from-ui-0001', 'X-Tenant-Id': TENANT_B, 'X-Actor': USER_B, 'X-Kind': 'client' })
      .send({ reason: 'sai ngân sách' });
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-from-ui-0001');
    expect(api.seen).toHaveLength(1);
    const [seen] = api.seen;
    expect(seen.valid).toBe(true);
    expect(seen.path).toBe(`/api/v1/meta-gd3/change-requests/${CR}/reject`);
    expect(seen.headers[GD3_HEADERS.tenant]).toBe(TENANT_A);
    expect(seen.headers[GD3_HEADERS.actor]).toBe(USER_A);
    expect(seen.headers[GD3_HEADERS.kind]).toBe('staff');
    expect(seen.headers[GD3_HEADERS.clientScope]).toBe(CLIENT_A1);
    expect(seen.headers[GD3_HEADERS.requestId]).toBe('req-from-ui-0001');
    expect(JSON.parse(seen.body)).toEqual({ reason: 'sai ngân sách' });

    const admin = await request(server()).get('/api/v1/meta-agent/kill-switches').set({ ...bearer('staff-b'), 'X-Request-Id': 'bad id; drop' });
    expect(admin.status).toBe(200);
    expect(admin.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(api.seen[1].headers[GD3_HEADERS.clientScope]).toBe('*');
    expect(api.seen[1].headers[GD3_HEADERS.tenant]).toBe(TENANT_B);
  });

  it('passes the internal answer through: 400 reason_required, 404 other tenant; never a secret it was not given', async () => {
    allOn();
    answer = (seen) =>
      seen.path.endsWith('/reject') ? { status: 400, body: { error: 'reason_required' } } : { status: 404, body: { error: 'not_found' } };
    const reject = await request(server()).post(`/api/v1/meta-agent/change-requests/${CR}/reject`).set(bearer('staff-a')).send({});
    expect([reject.status, reject.body.error]).toEqual([400, 'reason_required']);
    const other = await request(server()).get(`/api/v1/meta-agent/change-requests/${CR}`).set(bearer('staff-a'));
    expect([other.status, other.body.error]).toEqual([404, 'not_found']);
    expect(JSON.stringify(other.body)).not.toMatch(/credential_ref|access_token|signature|test-only-gd3-key/);
  });

  it('key unset is 503, a rejected signature is 502, the internal API down is 502', async () => {
    allOn();
    process.env.PTT_META_GD3_API_SIGNING_KEY = '';
    let res = await request(server()).get('/api/v1/meta-agent/kill-switches').set(bearer('staff-a'));
    expect([res.status, res.body.error]).toEqual([503, 'gd3_api_key_unset']);
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'another-key';
    res = await request(server()).get('/api/v1/meta-agent/kill-switches').set(bearer('staff-a'));
    expect([res.status, res.body.error]).toEqual([502, 'gd3_rejected']);
    process.env.PTT_META_GD3_API_INTERNAL_URL = 'http://127.0.0.1:1';
    res = await request(server()).get('/api/v1/meta-agent/kill-switches').set(bearer('staff-a'));
    expect([res.status, res.body.error]).toEqual([502, 'gd3_unavailable']);
  });

  it('portal: client from the JWT, tenant from clients, tenant switch respected, flags first', async () => {
    let res = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a1'));
    expect([res.status, res.body.error]).toEqual([404, 'portal_summary_disabled']);
    process.env.PTT_META_AGENT_PORTAL_SUMMARY_ENABLED = '1';
    res = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a1'));
    expect([res.status, res.body.error]).toEqual([404, 'gd3_cr_disabled']);
    expect(fake.calls).toHaveLength(0);
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    portalEnabled = false;
    res = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a1'));
    expect(res.body).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    expect(api.seen).toHaveLength(0);
    portalEnabled = true;
    res = await request(server()).get('/api/v1/portal/meta/changes?client_id=' + CLIENT_B1).set(bearer('portal-a1'));
    expect([res.status, res.body.error]).toEqual([400, 'unknown_fields']);
    res = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a1'));
    expect(res.status).toBe(200);
    const [seen] = api.seen;
    expect(seen.headers[GD3_HEADERS.kind]).toBe('client');
    expect(seen.headers[GD3_HEADERS.client]).toBe(CLIENT_A1);
    expect(seen.headers[GD3_HEADERS.tenant]).toBe(TENANT_A);
  });

  it('D11 draft routes: draft flag first (404, nothing touched), the draft flag alone loads the module', async () => {
    expect(anyGd3RouteEnabled({ PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED: '1' })).toBe(true);
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const cases: Array<[string, string]> = [
      ['post', '/api/v1/meta-agent/draft-campaigns'],
      ['post', '/api/v1/meta-agent/draft-campaigns/preflight'],
      ['get', `/api/v1/meta-agent/draft-campaigns/${CR}`],
      ['post', '/api/v1/meta-agent/creatives/upload'],
    ];
    for (const [method, path] of cases) {
      const res = await (request(server()) as unknown as Record<string, (p: string) => request.Test>)[method](path).set(bearer('staff-a')).send({});
      expect([path, res.status, res.body.error]).toEqual([path, 404, 'gd3_draft_campaigns_disabled']);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(api.seen).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
  });

  it('D11 draft routes (D12 A1): account manager 403 for a draft, identity fields refused, the body is forwarded as is', async () => {
    allOn();
    const spec = { client_id: CLIENT_A1, external_account_id: 'act_1', status: 'PAUSED', idempotency_key: 'k1' };
    for (const path of ['/api/v1/meta-agent/draft-campaigns', '/api/v1/meta-agent/draft-campaigns/preflight']) {
      const am = await request(server()).post(path).set(bearer('staff-am')).send(spec);
      expect([path, am.status, am.body.error]).toEqual([path, 403, 'role_forbidden']);
    }
    for (const field of ['actor', 'tenant_id', 'role', 'caps']) {
      const res = await request(server()).post('/api/v1/meta-agent/draft-campaigns').set(bearer('staff-a')).send({ client_id: CLIENT_A1, [field]: 'x' });
      expect([field, res.status, res.body.error]).toEqual([field, 400, 'unknown_fields']);
    }
    let res = await request(server()).post('/api/v1/meta-agent/draft-campaigns').set(bearer('staff-a')).send({ client_id: CLIENT_A2 });
    expect([res.status, res.body.error]).toEqual([403, 'client_scope_denied']);
    expect(api.seen).toHaveLength(0);
    answer = () => ({ status: 200, body: { ok: true, cr_id: CR, status: 'PENDING_APPROVAL' } });
    res = await request(server()).post('/api/v1/meta-agent/draft-campaigns').set(bearer('staff-a')).send(spec);
    expect([res.status, res.body.cr_id]).toEqual([200, CR]);
    expect(res.headers['cache-control']).toBe('no-store');
    res = await request(server()).post('/api/v1/meta-agent/creatives/upload').set(bearer('staff-am'))
      .send({ client_id: CLIENT_A1, creative_submission_id: 'cs1' });
    expect(res.status).toBe(200);
    res = await request(server()).get(`/api/v1/meta-agent/draft-campaigns/${CR}`).set(bearer('staff-am'));
    expect(res.status).toBe(200);
    expect(api.seen.map((s) => [s.method, s.path, s.headers[GD3_HEADERS.actor], s.valid])).toEqual([
      ['POST', '/api/v1/meta-gd3/draft-campaigns', USER_A, true],
      ['POST', '/api/v1/meta-gd3/creatives/upload', USER_AM, true],
      ['GET', `/api/v1/meta-gd3/draft-campaigns/${CR}`, USER_AM, true],
    ]);
    expect(JSON.parse(api.seen[0].body)).toEqual(spec);
  });

  it('route table matches the Python one (names and flags) and the signature matches the Python vector', () => {
    expect(GD3_ROUTES.map((r) => r.name)).toEqual([
      'cr.list', 'cr.detail', 'cr.approve', 'cr.edit_approve', 'cr.reject', 'cr.cancel', 'cr.rollback', 'cr.undo',
      'policy.effective', 'autonomy.l2_gate', 'autonomy.l3_gate', 'autonomy.ledger', 'autonomy.request', 'autonomy.confirm',
      'autonomy.promote_l3', 'autonomy.fact', 'autonomy.demote', 'autonomy.lift_freeze', 'kill.list', 'kill.activate',
      'kill.deactivate', 'breakers.list', 'breakers.reset', 'audit.list', 'token.decrypt_log', 'token.metadata',
      'token.full_access', 'portal.changes', 'draft.create', 'draft.preflight', 'draft.detail', 'creative.upload',
      'experiment.create', 'experiment.start', 'experiment.stop', 'experiment.detail', 'experiment.list',
      'audience.consent', 'audience.create', 'audience.refresh', 'audience.detail', 'audience.list', 'bandit.run',
      'bandit.detail',
    ]);
    const headers = signGd3Request(
      'vector-key',
      'POST',
      '/api/v1/meta-gd3/change-requests/x/reject',
      '{"reason":"r"}',
      { tenant: 'd7000000-0000-4000-8000-00000000000a', client: '', clientScope: '*', actor: 'u1', kind: 'staff', requestId: 'req-vector-0001' },
      new Date(1700000000 * 1000),
      'n1',
    );
    expect(headers[GD3_HEADERS.signature]).toBe(PY_VECTOR);
  });
});
