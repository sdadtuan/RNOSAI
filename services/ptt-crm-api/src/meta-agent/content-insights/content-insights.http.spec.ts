import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentInsightsController } from './content-insights.controller';
import { contentInsightsImports } from './content-insights.module';
import { ContentInsightsService } from './content-insights.service';

const INSIGHTS = 'PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED';
const PUBLISH = 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED';
const BASE = '/api/v1/meta-agent/content-insights';
const PROPOSAL = 'a1c10000-0000-4000-8000-00000000e101';

describe('content insights HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = {
    insights: process.env[INSIGHTS],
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
      controllers: [ContentInsightsController],
      providers: [
        ContentInsightsService,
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
      text: async () => JSON.stringify({ ok: true, caps: ['content_insights:view'] }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
  });

  afterEach(async () => {
    await app?.close();
    if (saved.insights === undefined) delete process.env[INSIGHTS];
    else process.env[INSIGHTS] = saved.insights;
    if (saved.publish === undefined) delete process.env[PUBLISH];
    else process.env[PUBLISH] = saved.publish;
    if (saved.key === undefined) delete process.env.PTT_META_GD3_API_SIGNING_KEY;
    else process.env.PTT_META_GD3_API_SIGNING_KEY = saved.key;
  });

  it('flag off answers 404 and does not resolve the principal', async () => {
    delete process.env[INSIGHTS];
    process.env[PUBLISH] = '1';
    await boot(['content_insights:view']);
    const res = await request(app.getHttpServer()).get(`${BASE}/me`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_insights_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('publish flag off still answers 404 before the principal', async () => {
    process.env[INSIGHTS] = '1';
    delete process.env[PUBLISH];
    await boot(['content_insights:view']);
    const res = await request(app.getHttpServer()).get(`${BASE}/me`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_insights_disabled']);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('module stays unloaded when either flag is off', () => {
    delete process.env[INSIGHTS];
    process.env[PUBLISH] = '1';
    expect(contentInsightsImports()).toHaveLength(1);
  });

  it('view can list posts and a buyer cannot', async () => {
    process.env[INSIGHTS] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_insights:view']);
    const ok = await request(app.getHttpServer())
      .get(`${BASE}/posts?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-insights/posts');
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;
    expect(JSON.stringify(headers)).toContain(CLIENT_A1);
    await app.close();
    await boot(['meta_campaign_write:approve']);
    const denied = await request(app.getHttpServer()).get(`${BASE}/me`).set('Authorization', 'Bearer good-a');
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
  });

  it('confirm needs propose cap, strips tenant_id, and refuses a client outside scope', async () => {
    process.env[INSIGHTS] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_insights:view']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/boost-proposals/${PROPOSAL}/confirm`)
      .set('Authorization', 'Bearer good-a')
      .send({ ad_account_id: 'act_1', daily_budget: 10, duration_days: 2 });
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    await app.close();
    await boot(['content_boost:propose'], { tenantWide: true });
    const ok = await request(app.getHttpServer())
      .post(`${BASE}/boost-proposals/${PROPOSAL}/confirm`)
      .set('Authorization', 'Bearer good-a')
      .send({ ad_account_id: 'act_1', daily_budget: 10, duration_days: 2, tenant_id: 'nope' });
    expect(ok.status).toBe(201);
    const forwarded = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(forwarded.tenant_id).toBeUndefined();
    expect(JSON.stringify(ok.body)).not.toMatch(/token/i);
    await app.close();
    await boot(['content_insights:view']);
    fetchMock.mockClear();
    const scoped = await request(app.getHttpServer())
      .get(`${BASE}/ranking?client_id=${CLIENT_A2}`)
      .set('Authorization', 'Bearer good-a');
    expect([scoped.status, scoped.body.error]).toEqual([403, 'client_scope_denied']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancel needs propose cap and strips tenant_id', async () => {
    process.env[INSIGHTS] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_insights:view']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/boost-proposals/${PROPOSAL}/cancel`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'nham', manual_campaign_created: false });
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    await app.close();
    await boot(['content_boost:propose'], { tenantWide: true });
    const ok = await request(app.getHttpServer())
      .post(`${BASE}/boost-proposals/${PROPOSAL}/cancel`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'nham', manual_campaign_created: false, tenant_id: 'nope' });
    expect(ok.status).toBe(201);
    const forwarded = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(forwarded.tenant_id).toBeUndefined();
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/content-insights/boost-proposals/${PROPOSAL}/cancel`);
  });

  it('bad proposal id is refused before the forward', async () => {
    process.env[INSIGHTS] = '1';
    process.env[PUBLISH] = '1';
    await boot(['content_boost:propose']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/boost-proposals/not-a-uuid/confirm`)
      .set('Authorization', 'Bearer good-a')
      .send({});
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
