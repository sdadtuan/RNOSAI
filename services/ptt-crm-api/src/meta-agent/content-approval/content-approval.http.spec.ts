import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentApprovalController } from './content-approval.controller';
import { contentApprovalImports } from './content-approval.module';
import { ContentApprovalService } from './content-approval.service';

const FLAG = 'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED';
const COMPLIANCE = 'PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED';
const BASE = '/api/v1/meta-agent/content-approvals';
const CYCLE = 'a1c10000-0000-4000-8000-00000000e601';

describe('content approval HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = { flag: process.env[FLAG], compliance: process.env[COMPLIANCE], key: process.env.PTT_META_GD3_API_SIGNING_KEY };
  const fetchMock = jest.fn();

  async function boot(caps: string[]) {
    resolve = jest.fn(async () => principal({ caps: new Set(caps), clientIds: [CLIENT_A1], tenantWide: false }));
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentApprovalController],
      providers: [
        ContentApprovalService,
        StaffOnlyGuard,
        {
          provide: StaffAuthService,
          useValue: {
            verifyAccessToken: async (token: string) => {
              if (token === 'good-a') return staffJwt(USER_A);
              throw new UnauthorizedException({ error: 'Invalid or expired token' });
            },
          },
        },
        { provide: MetaPrincipalService, useValue: { resolve } },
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
    if (saved.compliance === undefined) delete process.env[COMPLIANCE];
    else process.env[COMPLIANCE] = saved.compliance;
    if (saved.key === undefined) delete process.env.PTT_META_GD3_API_SIGNING_KEY;
    else process.env.PTT_META_GD3_API_SIGNING_KEY = saved.key;
  });

  it('flag off answers 404 and does not resolve the principal', async () => {
    delete process.env[FLAG];
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_approval_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submit is refused when compliance is off', async () => {
    process.env[FLAG] = '1';
    delete process.env[COMPLIANCE];
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/submit`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, content_item_id: CYCLE });
    expect([res.status, res.body.error]).toEqual([409, 'content_compliance_disabled']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('editor can open the queue and a buyer cannot', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const ok = await request(app.getHttpServer()).get(`${BASE}?client_id=${CLIENT_A1}`).set('Authorization', 'Bearer good-a');
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-approvals');
    await app.close();
    await boot(['meta_campaign_write:approve']);
    const denied = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer good-a');
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
  });

  it('expedite confirm needs the admin cap', async () => {
    process.env[FLAG] = '1';
    process.env[COMPLIANCE] = '1';
    await boot(['content:approve_ca3']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/${CYCLE}/expedite-confirm`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, reason: 'khách cần đăng gấp hôm nay' });
    expect([res.status, res.body.error]).toEqual([403, 'missing_cap']);
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[FLAG];
    expect(contentApprovalImports()).toHaveLength(1);
  });

  it('queue without client_id still forwards the signed client scope', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;
    expect(JSON.stringify(headers)).toContain(CLIENT_A1);
  });

  it('export download points at the authenticated E6 asset route', async () => {
    process.env[FLAG] = '1';
    process.env[COMPLIANCE] = '1';
    await boot(['content_calendar:manage']);
    fetchMock.mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ ok: true, package: { assets: [{ id: CYCLE }] } }),
    });
    const res = await request(app.getHttpServer())
      .post(`${BASE}/${CYCLE}/export`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1 });
    expect(res.status).toBe(201);
    expect(res.body.package.assets[0].download).toBe(`${BASE}/${CYCLE}/assets/${CYCLE}?client_id=${CLIENT_A1}`);
  });

  it('bad approval id is refused before the forward', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .get(`${BASE}/not-a-uuid?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
