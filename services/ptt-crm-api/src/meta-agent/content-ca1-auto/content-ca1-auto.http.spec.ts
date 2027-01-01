import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentCa1AutoController } from './content-ca1-auto.controller';
import { contentCa1AutoImports } from './content-ca1-auto.module';
import { ContentCa1AutoService } from './content-ca1-auto.service';

const AUTO = 'PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED';
const APPROVAL = 'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED';
const BASE = '/api/v1/meta-agent/content-ca1-auto';
const JOB = 'a1c10000-0000-4000-8000-00000000e111';
const TRUST = 'a1c10000-0000-4000-8000-00000000e112';

describe('content ca1 auto HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = {
    auto: process.env[AUTO],
    approval: process.env[APPROVAL],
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
      controllers: [ContentCa1AutoController],
      providers: [
        ContentCa1AutoService,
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
      text: async () => JSON.stringify({ ok: true, caps: ['content_ca1_auto:view'] }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
  });

  afterEach(async () => {
    await app?.close();
    if (saved.auto === undefined) delete process.env[AUTO];
    else process.env[AUTO] = saved.auto;
    if (saved.approval === undefined) delete process.env[APPROVAL];
    else process.env[APPROVAL] = saved.approval;
    if (saved.key === undefined) delete process.env.PTT_META_GD3_API_SIGNING_KEY;
    else process.env.PTT_META_GD3_API_SIGNING_KEY = saved.key;
  });

  it('flag off answers 404 and does not resolve the principal', async () => {
    delete process.env[AUTO];
    process.env[APPROVAL] = '1';
    await boot(['content_ca1_auto:view']);
    const res = await request(app.getHttpServer()).get(`${BASE}/me`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([404, 'content_ca1_auto_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[AUTO];
    process.env[APPROVAL] = '1';
    expect(contentCa1AutoImports()).toHaveLength(1);
  });

  it('view can read the log and a buyer cannot', async () => {
    process.env[AUTO] = '1';
    process.env[APPROVAL] = '1';
    await boot(['content_ca1_auto:view']);
    const ok = await request(app.getHttpServer())
      .get(`${BASE}/log?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(ok.status).toBe(200);
    const jobs = await request(app.getHttpServer())
      .get(`${BASE}/jobs?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(jobs.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/meta-gd3/content-ca1-auto/log');
    expect(JSON.stringify(ok.body)).not.toMatch(/token/i);
    await app.close();
    await boot(['meta_campaign_write:approve']);
    const denied = await request(app.getHttpServer()).get(`${BASE}/me`).set('Authorization', 'Bearer good-a');
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
  });

  it('reenable needs manage, strips tenant_id, and refuses a client outside scope', async () => {
    process.env[AUTO] = '1';
    process.env[APPROVAL] = '1';
    await boot(['content_ca1_auto:view']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/trust-scores/${TRUST}/reenable`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'đã xem' });
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    await app.close();
    await boot(['content_ca1_auto:manage'], { tenantWide: true });
    const ok = await request(app.getHttpServer())
      .post(`${BASE}/trust-scores/${TRUST}/reenable`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'đã xem', tenant_id: 'nope' });
    expect(ok.status).toBe(201);
    const forwarded = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(forwarded.tenant_id).toBeUndefined();
    await app.close();
    await boot(['content_ca1_auto:view']);
    fetchMock.mockClear();
    const scoped = await request(app.getHttpServer())
      .get(`${BASE}/log?client_id=${CLIENT_A2}`)
      .set('Authorization', 'Bearer good-a');
    expect([scoped.status, scoped.body.error]).toEqual([403, 'client_scope_denied']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('quick takedown and cancel check caps and bad ids', async () => {
    process.env[AUTO] = '1';
    process.env[APPROVAL] = '1';
    await boot(['content_ca1_auto:view']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/jobs/${JOB}/quick-takedown`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'gỡ' });
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    await app.close();
    await boot(['content_ca1_auto:quick_takedown'], { tenantWide: true });
    const bad = await request(app.getHttpServer())
      .post(`${BASE}/jobs/not-a-uuid/quick-takedown`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'gỡ' });
    expect(bad.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    await app.close();
    await boot(['content_ca1_auto:manage'], { tenantWide: true });
    const cancel = await request(app.getHttpServer())
      .post(`${BASE}/jobs/${JOB}/cancel`)
      .set('Authorization', 'Bearer good-a')
      .send({ reason: 'huỷ', tenant_id: 'nope' });
    expect(cancel.status).toBe(201);
  });
});
