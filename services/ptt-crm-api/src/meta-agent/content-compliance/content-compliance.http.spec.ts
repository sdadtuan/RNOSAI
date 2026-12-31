import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentComplianceController } from './content-compliance.controller';
import { contentComplianceImports } from './content-compliance.module';
import { ContentComplianceService } from './content-compliance.service';

const FLAG = 'PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED';
const BASE = '/api/v1/meta-agent/content-compliance';
const ITEM = 'a1c10000-0000-4000-8000-00000000e401';

describe('content compliance HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = { flag: process.env[FLAG], key: process.env.PTT_META_GD3_API_SIGNING_KEY };
  const fetchMock = jest.fn();

  async function boot(caps: string[]) {
    resolve = jest.fn(async () => principal({ caps: new Set(caps), clientIds: [CLIENT_A1], tenantWide: false }));
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentComplianceController],
      providers: [
        ContentComplianceService,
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
    fetchMock.mockResolvedValue({ status: 200, text: async () => JSON.stringify({ ok: true, item: { verdict: 'PASS' } }) });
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

  it('flag off answers 404 and does not call Python', async () => {
    delete process.env[FLAG];
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/items/${ITEM}/check`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1 });
    expect([res.status, res.body.error]).toEqual([404, 'content_compliance_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('editor can run the checker', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const write = await request(app.getHttpServer())
      .post(`${BASE}/items/${ITEM}/check`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1 });
    expect(write.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('account manager can read and cannot run the checker', async () => {
    process.env[FLAG] = '1';
    await boot(['meta_intelligence:view']);
    const write = await request(app.getHttpServer())
      .post(`${BASE}/items/${ITEM}/check`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1 });
    expect([write.status, write.body.error]).toEqual([403, 'missing_cap']);
    const read = await request(app.getHttpServer())
      .get(`${BASE}/items/${ITEM}?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(read.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-compliance/items/');
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[FLAG];
    expect(contentComplianceImports()).toHaveLength(1);
  });
});
