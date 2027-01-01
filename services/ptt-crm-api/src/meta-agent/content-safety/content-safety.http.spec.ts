import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentSafetyController } from './content-safety.controller';
import { contentSafetyImports } from './content-safety.module';
import { ContentSafetyService } from './content-safety.service';

const K6 = 'PTT_META_AGENT_CONTENT_KILL_K6_ENABLED';
const PUBLISH = 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED';
const BASE = '/api/v1/meta-agent/content-safety';
const TARGET = 'a1c10000-0000-4000-8000-00000000e903';
const JOB = 'a1c10000-0000-4000-8000-00000000e901';
const REQ = 'a1c10000-0000-4000-8000-00000000e902';

describe('content safety HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = {
    k6: process.env[K6],
    publish: process.env[PUBLISH],
    key: process.env.PTT_META_GD3_API_SIGNING_KEY,
  };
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
      controllers: [ContentSafetyController],
      providers: [
        ContentSafetyService,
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
      text: async () => JSON.stringify({ ok: true, switches: [], caps: ['content_kill:view'] }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
  });

  afterEach(async () => {
    await app?.close();
    if (saved.k6 === undefined) delete process.env[K6];
    else process.env[K6] = saved.k6;
    if (saved.publish === undefined) delete process.env[PUBLISH];
    else process.env[PUBLISH] = saved.publish;
    if (saved.key === undefined) delete process.env.PTT_META_GD3_API_SIGNING_KEY;
    else process.env.PTT_META_GD3_API_SIGNING_KEY = saved.key;
  });

  it('flag off answers 404 and does not resolve the principal', async () => {
    delete process.env[K6];
    process.env[PUBLISH] = '1';
    await boot(['content_kill:activate']);
    const res = await request(app.getHttpServer()).get(`${BASE}/kill-switches`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_safety_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('publish flag off still answers 404 before the principal', async () => {
    process.env[K6] = '1';
    delete process.env[PUBLISH];
    await boot(['content_kill:view']);
    const res = await request(app.getHttpServer()).get(`${BASE}/me`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_safety_disabled']);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('module stays unloaded when either flag is off', () => {
    delete process.env[K6];
    process.env[PUBLISH] = '1';
    expect(contentSafetyImports()).toHaveLength(1);
  });

  it('view can list kills and a buyer cannot', async () => {
    process.env[K6] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_kill:view']);
    const ok = await request(app.getHttpServer()).get(`${BASE}/kill-switches`).set('Authorization', 'Bearer good-a');
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-safety/kill-switches');
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;
    expect(JSON.stringify(headers)).toContain(CLIENT_A1);
    await app.close();
    await boot(['meta_campaign_write:approve']);
    const denied = await request(app.getHttpServer()).get(`${BASE}/kill-switches`).set('Authorization', 'Bearer good-a');
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
  });

  it('activate refuses a view-only cap and strips tenant_id', async () => {
    process.env[K6] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_kill:view']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/kill-switches/activate`)
      .set('Authorization', 'Bearer good-a')
      .send({ scope: 'tenant', reason: 'dung' });
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    await app.close();
    await boot(['content_kill:activate'], { tenantWide: true });
    const ok = await request(app.getHttpServer())
      .post(`${BASE}/kill-switches/activate`)
      .set('Authorization', 'Bearer good-a')
      .send({ scope: 'client', client_id: CLIENT_A1, reason: 'dung', tenant_id: 'nope' });
    expect(ok.status).toBe(201);
    const forwarded = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(forwarded.tenant_id).toBeUndefined();
    expect(JSON.stringify(ok.body)).not.toMatch(/token/i);
  });

  it('client outside scope is refused before the forward', async () => {
    process.env[K6] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_kill:activate']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/kill-switches/activate`)
      .set('Authorization', 'Bearer good-a')
      .send({ scope: 'client', client_id: CLIENT_A2, reason: 'dung' });
    expect([res.status, res.body.error]).toEqual([403, 'client_scope_denied']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bad request id is refused before the forward', async () => {
    process.env[K6] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content:takedown']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/post-requests/not-a-uuid/approve`)
      .set('Authorization', 'Bearer good-a')
      .send({});
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R3 approve needs takedown and execute needs execute cap', async () => {
    process.env[K6] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_post:request']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/post-requests/${REQ}/approve`)
      .set('Authorization', 'Bearer good-a')
      .send({});
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    await app.close();
    await boot(['content_post:execute']);
    const executed = await request(app.getHttpServer())
      .post(`${BASE}/post-requests/${REQ}/execute`)
      .set('Authorization', 'Bearer good-a')
      .send({});
    expect(executed.status).toBe(201);
    await app.close();
    await boot(['content_breaker:reset']);
    const reset = await request(app.getHttpServer())
      .post(`${BASE}/breakers/reset`)
      .set('Authorization', 'Bearer good-a')
      .send({ target_id: TARGET, reason: 'reset' });
    expect(reset.status).toBe(201);
    await app.close();
    await boot(['content_post:request']);
    const created = await request(app.getHttpServer())
      .post(`${BASE}/post-requests`)
      .set('Authorization', 'Bearer good-a')
      .send({ job_id: JOB, action: 'post_delete', reason: 'go' });
    expect(created.status).toBe(201);
  });
});
