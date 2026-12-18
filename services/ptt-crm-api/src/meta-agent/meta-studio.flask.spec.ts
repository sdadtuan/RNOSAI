import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import { ForbiddenException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ClientOffboardService } from '../agency/client-offboard.service';
import { AppConfigService } from '../config/app-config.service';
import { PortalAuthService } from '../portal/portal-auth.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, TENANT_A, TENANT_B, USER_A, USER_B, fakePool, principal, staffJwt } from './meta-agent-testkit-spec';
import { MetaPrincipalService } from './meta-principal.service';
import { MetaStudioController, PortalStudioController } from './meta-studio.controller';
import { MetaStudioService } from './meta-studio.service';
import { StaffOnlyGuard } from './staff-only.guard';

const DB = process.env.PTT_META_TENANT_TEST_DATABASE_URL ?? '';
const KEY = 'test-only-signing-key';
const PORT = 5600 + Math.floor(Math.random() * 300);
const ROOT = path.resolve(__dirname, '../../../..');
const USER_A2 = '55555555-0000-4000-8000-00000000000e';

const maybe = /test/.test(DB) ? describe : describe.skip;

/** Nest main app → real studio Flask (ptt_meta/studio_api.py) → temporary Postgres. Needs PTT_META_TENANT_TEST_DATABASE_URL. */
maybe('meta-studio: Nest and the real studio Flask', () => {
  let flask: ChildProcess;
  let app: INestApplication;
  const base = `http://127.0.0.1:${PORT}`;

  beforeAll(async () => {
    flask = spawn(
      'python3',
      ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(ROOT)}); from ptt_meta import studio_api as s; s.seed(); s.create_app().run(host="127.0.0.1", port=${PORT})`],
      { env: { ...process.env, PTT_META_STUDIO_SIGNING_KEY: KEY, PTT_META_TENANT_TEST_DATABASE_URL: DB }, stdio: 'ignore' },
    );
    for (let i = 0; i < 100; i += 1) {
      const ok = await fetch(`${base}/health`).then((res) => res.ok).catch(() => false);
      if (ok) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    process.env.PTT_META_STUDIO_SIGNING_KEY = KEY;
    process.env.PTT_META_STUDIO_INTERNAL_URL = base;
    const tokens: Record<string, string> = { 'staff-a': USER_A, 'staff-a2': USER_A2, 'staff-b': USER_B };
    const moduleRef = await Test.createTestingModule({
      controllers: [PortalStudioController, MetaStudioController],
      providers: [
        MetaStudioService,
        StaffOnlyGuard,
        {
          provide: StaffAuthService,
          useValue: {
            verifyAccessToken: jest.fn(async (token: string) => {
              if (tokens[token]) return staffJwt(tokens[token]);
              throw new UnauthorizedException({ error: 'Unauthorized' });
            }),
            me: jest.fn(async () => ({ caps: [{ section: 'crm_facebook_ads', action: 'view' }, { section: 'meta_agent', action: 'approve' }] })),
          },
        },
        {
          provide: MetaPrincipalService,
          useValue: {
            resolve: jest.fn(async (staff: { sub: string }) => {
              if (staff.sub === USER_A) return principal({ userId: USER_A, tenantId: TENANT_A, clientIds: [CLIENT_A1] });
              if (staff.sub === USER_A2) return principal({ userId: USER_A2, tenantId: TENANT_A, clientIds: [CLIENT_A1] });
              if (staff.sub === USER_B) return principal({ userId: USER_B, tenantId: TENANT_B, tenantWide: true, clientIds: [] });
              throw new ForbiddenException({ error: 'tenant_scope_denied' });
            }),
          },
        },
        {
          provide: PortalAuthService,
          useValue: {
            verifyTokenAsync: jest.fn(async (token: string) => {
              if (token === 'portal-a1') return { sub: 'portal-a1', email: '', client_id: CLIENT_A1, role: 'approver', iat: 1, exp: 9999999999 };
              if (token === 'portal-a2') return { sub: 'portal-a2', email: '', client_id: CLIENT_A2, role: 'approver', iat: 1, exp: 9999999999 };
              throw new UnauthorizedException({ error: 'Unauthorized' });
            }),
            liveUserRole: jest.fn(async () => 'approver'),
          },
        },
        { provide: ClientOffboardService, useValue: { assertPortalTenantActive: jest.fn(async () => undefined) } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    const fake = fakePool((text, values) => (/FROM clients/.test(text) ? { rows: [{ tenant_id: [CLIENT_A1, CLIENT_A2].includes(String(values?.[0])) ? TENANT_A : '' }] } : { rows: [] }));
    (app.get(MetaStudioService) as unknown as { pool: unknown }).pool = fake.pool;
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    flask?.kill();
    delete process.env.PTT_META_STUDIO_SIGNING_KEY;
    delete process.env.PTT_META_STUDIO_INTERNAL_URL;
  });

  const server = () => app.getHttpServer();
  const forgedA = { 'X-Tenant-Id': TENANT_A, 'X-Caps': 'meta_agent:approve', 'X-Actor': USER_A2, 'X-Kind': 'staff' };

  it('Flask refuses a direct call without a signature, with forged headers, or without CORS', async () => {
    const res = await fetch(`${base}/api/v1/meta-studio/kpi`, { headers: { ...forgedA, Origin: 'https://evil.example' } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'signature_required' });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('staff of tenant A creates a row; tenant B never sees it, even with forged tenant A headers', async () => {
    await request(server())
      .post('/api/v1/meta-studio/kpi')
      .set('Authorization', 'Bearer staff-a')
      .send({ action: 'create', fields: { metric: 'CPL', target: '125000', unit: 'VND', client: 'Khách C23', campaign: 'Chiến dịch C23' } })
      .expect(200);
    const own = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-a').expect(200);
    expect(own.body.rows.map((row: { client: string }) => row.client)).toContain('Khách C23');
    const other = await request(server()).get('/api/v1/meta-studio/kpi').set('Authorization', 'Bearer staff-b').set(forgedA).expect(200);
    expect(other.body.rows.map((row: { client: string }) => row.client)).not.toContain('Khách C23');
  });

  it('the creator cannot approve (actor is the real session, not X-Actor); another person of the same tenant can; tenant B gets 404', async () => {
    await request(server())
      .post('/api/v1/meta-studio/sac')
      .set('Authorization', 'Bearer staff-a')
      .send({ action: 'create', fields: { client: 'Khách C23', categories: 'HOUSING', advertiser_country: 'VN' } })
      .expect(200);
    const list = await request(server()).get('/api/v1/meta-studio/sac').set('Authorization', 'Bearer staff-a').expect(200);
    const row = list.body.rows.find((item: { client: string }) => item.client === 'Khách C23');
    const own = await request(server()).post(`/api/v1/meta-studio/sac/${row.id}`).set('Authorization', 'Bearer staff-a').set({ 'X-Actor': 'someone-else' }).send({ decision: 'approve' });
    expect(own.status).toBe(403);
    expect(own.body.error).toBe('creator_cannot_approve');
    const otherTenant = await request(server()).post(`/api/v1/meta-studio/sac/${row.id}`).set('Authorization', 'Bearer staff-b').set(forgedA).send({ decision: 'approve' });
    expect(otherTenant.status).toBe(404);
    const ok = await request(server()).post(`/api/v1/meta-studio/sac/${row.id}`).set('Authorization', 'Bearer staff-a2').send({ decision: 'approve' }).expect(200);
    expect(ok.body.status).toBe('đã duyệt');
  });

  it('portal: each client sees only its own KB rows; a client id in the URL or headers changes nothing', async () => {
    await request(server())
      .post('/api/v1/meta-studio/portal-kb')
      .set('Authorization', 'Bearer portal-a2')
      .send({ action: 'create', fields: { source: 'Nguồn riêng A2', valid_until: '2026-12-31', claim: 'Chỉ A2' } })
      .expect(200);
    const a1 = await request(server())
      .get(`/api/v1/meta-studio/portal-kb?client_id=${CLIENT_A2}`)
      .set('Authorization', 'Bearer portal-a1')
      .set({ 'X-Client-Id': CLIENT_A2, 'X-Kind': 'staff' })
      .expect(200);
    expect(a1.body.rows.map((row: { source: string }) => row.source)).not.toContain('Nguồn riêng A2');
    const a2 = await request(server()).get('/api/v1/meta-studio/portal-kb').set('Authorization', 'Bearer portal-a2').expect(200);
    expect(a2.body.rows.map((row: { source: string }) => row.source)).toContain('Nguồn riêng A2');
  });
});
