import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentPublishController } from './content-publish.controller';
import { contentPublishImports } from './content-publish.module';
import { ContentPublishService } from './content-publish.service';

const FLAG = 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED';
const BASE = '/api/v1/meta-agent/content-publish';
const JOB = 'a1c10000-0000-4000-8000-00000000e801';
const ITEM = 'a1c10000-0000-4000-8000-00000000e802';
const TARGET = 'a1c10000-0000-4000-8000-00000000e803';

describe('content publish HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = { flag: process.env[FLAG], key: process.env.PTT_META_GD3_API_SIGNING_KEY };
  const fetchMock = jest.fn();

  async function boot(caps: string[], extra: { tenantWide?: boolean; clientIds?: string[] } = {}) {
    resolve = jest.fn(async () =>
      principal({
        caps: new Set(caps),
        clientIds: extra.clientIds ?? [CLIENT_A1],
        tenantWide: extra.tenantWide ?? false,
      }),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentPublishController],
      providers: [
        ContentPublishService,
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
    fetchMock.mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ ok: true, jobs: [], caps: ['content_publish:view'] }),
    });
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

  it('flag off answers 404 and does not resolve the principal', async () => {
    delete process.env[FLAG];
    await boot(['content_publish:manage']);
    const res = await request(app.getHttpServer()).get(`${BASE}/jobs`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_publish_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('view cap can list and a buyer cannot', async () => {
    process.env[FLAG] = '1';
    await boot(['content_publish:view']);
    const ok = await request(app.getHttpServer()).get(`${BASE}/jobs?client_id=${CLIENT_A1}`).set('Authorization', 'Bearer good-a');
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-publish/jobs');
    await app.close();
    await boot(['meta_campaign_write:approve']);
    const denied = await request(app.getHttpServer()).get(`${BASE}/jobs`).set('Authorization', 'Bearer good-a');
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
  });

  it('manage routes refuse a view-only cap', async () => {
    process.env[FLAG] = '1';
    await boot(['content_publish:view']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/jobs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, content_item_id: ITEM, target_id: TARGET });
    expect([res.status, res.body.error]).toEqual([403, 'missing_cap']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[FLAG];
    expect(contentPublishImports()).toHaveLength(1);
  });

  it('list without client_id still forwards the signed client scope', async () => {
    process.env[FLAG] = '1';
    await boot(['content_publish:view']);
    const res = await request(app.getHttpServer()).get(`${BASE}/jobs`).set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(200);
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;
    expect(JSON.stringify(headers)).toContain(CLIENT_A1);
  });

  it('client outside scope is refused before the forward', async () => {
    process.env[FLAG] = '1';
    await boot(['content_publish:view']);
    const res = await request(app.getHttpServer())
      .get(`${BASE}/jobs?client_id=${CLIENT_A2}`)
      .set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([403, 'client_scope_denied']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bad job id is refused before the forward', async () => {
    process.env[FLAG] = '1';
    await boot(['content_publish:view']);
    const res = await request(app.getHttpServer())
      .get(`${BASE}/jobs/not-a-uuid?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('enqueue strips tenant_id and the response has no token', async () => {
    process.env[FLAG] = '1';
    await boot(['content_publish:manage']);
    fetchMock.mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ ok: true, job: { id: JOB, state: 'QUEUED' } }),
    });
    const res = await request(app.getHttpServer())
      .post(`${BASE}/jobs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, content_item_id: ITEM, target_id: TARGET, tenant_id: 'should-not-forward' });
    expect(res.status).toBe(201);
    const forwarded = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(forwarded.tenant_id).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);
  });
});
