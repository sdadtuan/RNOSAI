import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppConfigService } from '../config/app-config.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { MetaPrincipalService } from './meta-principal.service';
import { MetaTenantRbacController } from './meta-tenant-rbac.controller';
import { MetaTenantRbacService, TENANT_RBAC_MANAGE_CAP } from './meta-tenant-rbac.service';
import { StaffOnlyGuard } from './staff-only.guard';
import { TENANT_A, TENANT_B, USER_A, USER_B, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';

const TARGET = '33333333-0000-4000-8000-00000000000a';
const FLAGS = ['PTT_META_AGENT_TENANT_RBAC_ENABLED', 'PTT_META_AGENT_TENANT_RLS_ENABLED'] as const;

/** Real HTTP, real StaffOnlyGuard and service. Only the token check, the principal lookup and the database are replaced. */
describe('POST /api/v1/meta/tenant-roles', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  let inTenant: jest.Mock;
  let handlerRef: { current: Handler };
  let calls: ReturnType<typeof fakePool>['calls'];
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const name of FLAGS) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    handlerRef = { current: () => ({ rows: [{ caps: ['meta_campaign_write:approve'] }] }) };
    const fake = fakePool((text, values) => handlerRef.current(text, values));
    calls = fake.calls;
    const verify = jest.fn(async (token: string) => {
      if (token === 'admin-a') return staffJwt(USER_A);
      if (token === 'buyer-b') return staffJwt(USER_B);
      if (token === 'chat') return staffJwt(USER_A, { scope: 'chat' });
      throw new UnauthorizedException({ error: 'Invalid or expired token' });
    });
    resolve = jest.fn(async (staff) =>
      staff.sub === USER_A
        ? principal({ roles: ['admin_tenant'], caps: new Set([TENANT_RBAC_MANAGE_CAP]), tenantWide: true, clientIds: [] })
        : principal({ userId: USER_B, tenantId: TENANT_B, roles: ['media_buyer'], caps: new Set(['meta_agent_pin:write']) }),
    );
    inTenant = jest.fn(async (userRef: string, tenantId: string) => userRef === TARGET && tenantId === TENANT_A);
    const moduleRef = await Test.createTestingModule({
      controllers: [MetaTenantRbacController],
      providers: [
        MetaTenantRbacService,
        StaffOnlyGuard,
        { provide: StaffAuthService, useValue: { verifyAccessToken: verify } },
        { provide: MetaPrincipalService, useValue: { resolve, staffUserInTenant: inTenant } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(MetaTenantRbacService) as unknown as { pool: unknown }).pool = fake.pool;
  });

  afterEach(async () => {
    await app.close();
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const server = () => app.getHttpServer();

  it.each(['/api/v1/meta/tenant-roles/assignments', '/api/v1/meta/tenant-roles/check'])(
    '401 for the internal key from a browser, no token, a URL token or a chat token: %s',
    async (route) => {
      const body = { user_ref: TARGET, role_code: 'media_buyer', cap: 'meta_agent_pin:write' };
      await request(server()).post(route).send(body).expect(401);
      await request(server()).post(route).set('x-ptt-internal-key', 'k').set('Origin', 'https://crm.example.test').send(body).expect(401);
      await request(server()).post(`${route}?access_token=admin-a`).send(body).expect(401);
      await request(server()).post(route).set('Authorization', 'Bearer chat').send(body).expect(401);
      expect(resolve).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    },
  );

  it('ignores X-Tenant-Id, X-Caps and X-Actor: a media_buyer of tenant B cannot assign roles', async () => {
    await request(server())
      .post('/api/v1/meta/tenant-roles/assignments')
      .set('Authorization', 'Bearer buyer-b')
      .set({ 'X-Tenant-Id': TENANT_A, 'X-Caps': `${TENANT_RBAC_MANAGE_CAP},meta_agent:configure`, 'X-Actor': USER_A, 'X-Kind': 'staff' })
      .send({ user_ref: TARGET, role_code: 'admin_tenant', tenant_id: TENANT_A })
      .expect(403);
    expect(calls).toEqual([]);
  });

  it('admin assigns inside the session tenant only, whatever the headers or body say', async () => {
    const res = await request(server())
      .post('/api/v1/meta/tenant-roles/assignments')
      .set('Authorization', 'Bearer admin-a')
      .set({ 'X-Tenant-Id': TENANT_B })
      .send({ user_ref: TARGET, role_code: 'media_buyer', tenant_id: TENANT_B })
      .expect(201);
    expect(res.body).toEqual({ ok: true });
    const insert = calls.find((call) => call.text.includes('INSERT INTO tenant_role_assignments'))!;
    expect(insert.values).toContain(TENANT_A);
    expect(insert.values).not.toContain(TENANT_B);
    expect(inTenant).toHaveBeenCalledWith(TARGET, TENANT_A);
  });

  it('a user who is not staff of the session tenant cannot be given a role (403, nothing written)', async () => {
    const res = await request(server())
      .post('/api/v1/meta/tenant-roles/assignments')
      .set('Authorization', 'Bearer admin-a')
      .send({ user_ref: USER_B, role_code: 'media_buyer' })
      .expect(403);
    expect(res.body.error).toBe('user_scope_denied');
    expect(calls).toEqual([]);
  });

  it('unknown role is refused before any write', async () => {
    const res = await request(server())
      .post('/api/v1/meta/tenant-roles/assignments')
      .set('Authorization', 'Bearer admin-a')
      .send({ user_ref: TARGET, role_code: 'owner' })
      .expect(201);
    expect(res.body).toEqual({ ok: false, error: 'role_unknown' });
    expect(calls).toEqual([]);
  });

  it('flag off does not write or resolve anyone', async () => {
    process.env.PTT_META_AGENT_TENANT_RBAC_ENABLED = '0';
    const res = await request(server())
      .post('/api/v1/meta/tenant-roles/assignments')
      .set('Authorization', 'Bearer admin-a')
      .send({ user_ref: TARGET, role_code: 'media_buyer' })
      .expect(201);
    expect(res.body).toEqual({ ok: false, error: 'tenant_rbac_disabled' });
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('check reads only the session tenant; checking someone else needs tenant_users:manage', async () => {
    const checked = await request(server())
      .post('/api/v1/meta/tenant-roles/check')
      .set('Authorization', 'Bearer admin-a')
      .set({ 'X-Tenant-Id': TENANT_B })
      .send({ user_ref: TARGET, cap: 'meta_campaign_write:approve_high' })
      .expect(201);
    expect(checked.body).toEqual({ ok: true, allowed: false, error: 'role_denied' });
    const select = calls.find((call) => call.text.includes('FROM tenant_role_assignments'))!;
    expect(select.values).toEqual([TARGET, TENANT_A]);

    calls.length = 0;
    await request(server())
      .post('/api/v1/meta/tenant-roles/check')
      .set('Authorization', 'Bearer buyer-b')
      .set({ 'X-Caps': TENANT_RBAC_MANAGE_CAP })
      .send({ user_ref: TARGET, cap: 'meta_agent_pin:write' })
      .expect(403);
    expect(calls).toEqual([]);

    const own = await request(server())
      .post('/api/v1/meta/tenant-roles/check')
      .set('Authorization', 'Bearer buyer-b')
      .send({ cap: 'meta_campaign_write:approve' })
      .expect(201);
    expect(own.body.allowed).toBe(true);
    expect(calls.find((call) => call.text.includes('FROM tenant_role_assignments'))!.values).toEqual([USER_B, TENANT_B]);
  });
});
