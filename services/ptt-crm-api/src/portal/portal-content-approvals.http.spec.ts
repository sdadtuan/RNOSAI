import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppConfigService } from '../config/app-config.service';
import { PortalContentApprovalsController } from './portal-content-approvals.controller';
import { PortalContentApprovalsModule, portalContentApprovalImports } from './portal-content-approvals.module';
import { PortalJwtGuard } from './portal-jwt.guard';
import { PortalAuthService } from './portal-auth.service';
import { ClientOffboardService } from '../agency/client-offboard.service';

const FLAG = 'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED';
const BASE = '/api/v1/portal/meta/content-approvals';
const CLIENT = 'a1c10000-0000-4000-8000-0000000000c1';
const USER = 'a1c10000-0000-4000-8000-0000000000u1';

describe('portal content approval HTTP', () => {
  let app: INestApplication;
  const saved = { flag: process.env[FLAG], key: process.env.PTT_META_GD3_API_SIGNING_KEY };
  const fetchMock = jest.fn();

  async function boot(role: 'viewer' | 'approver' | 'staff') {
    const moduleRef = await Test.createTestingModule({
      controllers: [PortalContentApprovalsController],
      providers: [
        PortalJwtGuard,
        {
          provide: PortalAuthService,
          useValue: {
            verifyTokenAsync: async (token: string) => {
              if (token !== 'portal-good') throw new UnauthorizedException({ error: 'Invalid or expired token' });
              return { sub: USER, email: 'a@b.c', client_id: CLIENT, role, typ: 'access', iat: 1, exp: 9 };
            },
            liveUserRole: async () => role,
          },
        },
        { provide: ClientOffboardService, useValue: { assertPortalTenantActive: async () => undefined } },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://unused' } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ status: 200, text: async () => JSON.stringify({ ok: true, rows: [] }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
  });

  afterEach(async () => {
    await app?.close();
    if (saved.flag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved.flag;
    if (saved.key === undefined) delete process.env.PTT_META_GD3_API_SIGNING_KEY;
    else process.env.PTT_META_GD3_API_SIGNING_KEY = saved.key;
  });

  it('flag off answers 404 before the tenant lookup', async () => {
    delete process.env[FLAG];
    await boot('approver');
    const res = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer portal-good');
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('viewer is refused', async () => {
    process.env[FLAG] = '1';
    await boot('viewer');
    const res = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer portal-good');
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[FLAG];
    expect(portalContentApprovalImports()).toEqual([PortalContentApprovalsModule]);
  });

  it('asset route returns 404 when the Python gate refuses the file', async () => {
    process.env[FLAG] = '1';
    await boot('approver');
    fetchMock.mockResolvedValue({ status: 404, text: async () => JSON.stringify({ ok: false, error: 'not_found' }) });
    const res = await request(app.getHttpServer())
      .get(`${BASE}/${CLIENT}/assets/${USER}`)
      .set('Authorization', 'Bearer portal-good');
    expect(res.status).toBe(404);
  });

  it('asset route refuses a viewer and a bad id before any forward', async () => {
    process.env[FLAG] = '1';
    await boot('viewer');
    const viewer = await request(app.getHttpServer())
      .get(`${BASE}/${CLIENT}/assets/${USER}`)
      .set('Authorization', 'Bearer portal-good');
    expect(viewer.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    await app.close();
    await boot('approver');
    const bad = await request(app.getHttpServer())
      .get(`${BASE}/not-a-uuid/assets/${USER}`)
      .set('Authorization', 'Bearer portal-good');
    expect(bad.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
