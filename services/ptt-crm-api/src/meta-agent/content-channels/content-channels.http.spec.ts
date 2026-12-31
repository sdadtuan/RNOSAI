import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentChannelsController } from './content-channels.controller';
import { contentChannelsImports } from './content-channels.module';
import { ContentChannelsService } from './content-channels.service';

const FLAG = 'PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED';
const BASE = '/api/v1/meta-agent/content-channels';
const TARGET = 'a1c10000-0000-4000-8000-00000000e701';
const FAKE_TOKEN = 'fake-channel-token-not-real';

describe('content channels HTTP', () => {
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
      controllers: [ContentChannelsController],
      providers: [
        ContentChannelsService,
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
      text: async () => JSON.stringify({ ok: true, connections: [], targets: [], has_token: true }),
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
    await boot(['content_channel:manage']);
    const res = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_channel_connect_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('view cap can list and a buyer cannot', async () => {
    process.env[FLAG] = '1';
    await boot(['content_channel:view']);
    const ok = await request(app.getHttpServer()).get(`${BASE}?client_id=${CLIENT_A1}`).set('Authorization', 'Bearer good-a');
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-channels');
    await app.close();
    await boot(['meta_campaign_write:approve']);
    const denied = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer good-a');
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
  });

  it('manage routes refuse a view-only cap', async () => {
    process.env[FLAG] = '1';
    await boot(['content_channel:view']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/connections`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, login_type: 'unified', access_token: FAKE_TOKEN });
    expect([res.status, res.body.error]).toEqual([403, 'missing_cap']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[FLAG];
    expect(contentChannelsImports()).toHaveLength(1);
  });

  it('list without client_id still forwards the signed client scope', async () => {
    process.env[FLAG] = '1';
    await boot(['content_channel:view']);
    const res = await request(app.getHttpServer()).get(BASE).set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(200);
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;
    expect(JSON.stringify(headers)).toContain(CLIENT_A1);
  });

  it('client outside scope is refused before the forward', async () => {
    process.env[FLAG] = '1';
    await boot(['content_channel:view']);
    const res = await request(app.getHttpServer())
      .get(`${BASE}?client_id=${CLIENT_A2}`)
      .set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([403, 'client_scope_denied']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bad target id is refused before the forward', async () => {
    process.env[FLAG] = '1';
    await boot(['content_channel:view']);
    const res = await request(app.getHttpServer())
      .get(`${BASE}/targets/not-a-uuid?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('register strips tenant_id and does not echo the token', async () => {
    process.env[FLAG] = '1';
    await boot(['content_channel:manage']);
    fetchMock.mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ ok: true, connection: { id: TARGET, has_token: true } }),
    });
    const res = await request(app.getHttpServer())
      .post(`${BASE}/connections`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, login_type: 'unified', access_token: FAKE_TOKEN, tenant_id: 'should-not-forward' });
    expect(res.status).toBe(201);
    const forwarded = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(forwarded.tenant_id).toBeUndefined();
    expect(forwarded.access_token).toBe(FAKE_TOKEN);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_TOKEN);
  });
});
