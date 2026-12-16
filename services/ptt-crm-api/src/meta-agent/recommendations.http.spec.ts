import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { AppConfigService } from '../config/app-config.service';
import { MetaPrincipalService } from './meta-principal.service';
import { RecommendationsController } from './recommendations.controller';
import { RecommendationsService } from './recommendations.service';
import { StaffOnlyGuard } from './staff-only.guard';
import { REC_ID, USER_A, USER_B, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';

/**
 * Real HTTP through the real guard and controller. Only the token check, the principal lookup and
 * the database are replaced. The point: nothing the browser puts in a header or body can grant access.
 */
describe('recommendations HTTP', () => {
  let app: INestApplication;
  let verify: jest.Mock;
  let resolve: jest.Mock;
  let handlerRef: { current: Handler };
  let calls: ReturnType<typeof fakePool>['calls'];
  const saved = process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED;

  beforeEach(async () => {
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    handlerRef = { current: () => undefined };
    const fake = fakePool((text, values) => handlerRef.current(text, values));
    calls = fake.calls;
    verify = jest.fn(async (token: string) => {
      if (token === 'good-a') return staffJwt(USER_A);
      if (token === 'good-b') return staffJwt(USER_B);
      if (token === 'chat') return staffJwt(USER_A, { scope: 'chat' });
      throw new UnauthorizedException({ error: 'Invalid or expired token' });
    });
    resolve = jest.fn(async (staff) => {
      // The principal is a function of the verified user only.
      return staff.sub === USER_A
        ? principal({ caps: new Set(['meta_agent_rec:view']) })
        : principal({ userId: USER_B, caps: new Set(['meta_agent_rec:view', 'meta_agent_rec:decide']) });
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [RecommendationsController],
      providers: [
        RecommendationsService,
        StaffOnlyGuard,
        { provide: StaffAuthService, useValue: { verifyAccessToken: verify } },
        { provide: MetaPrincipalService, useValue: { resolve } },
        // An internal key IS configured here, and auth is not disabled: it must still not open the route.
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(RecommendationsService) as unknown as { pool: unknown }).pool = fake.pool;
  });

  afterEach(async () => {
    await app.close();
    if (saved === undefined) delete process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED;
    else process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = saved;
  });

  it('401 without a bearer token', async () => {
    await request(app.getHttpServer()).get('/api/v1/meta-agent/recommendations').expect(401);
    expect(calls).toEqual([]);
  });

  it('401 with the internal key and no bearer token, even though a key is configured', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/meta-agent/recommendations')
      .set('x-ptt-internal-key', 'k')
      .expect(401);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('401 when the token is in the URL instead of the Authorization header', async () => {
    await request(app.getHttpServer()).get('/api/v1/meta-agent/recommendations?access_token=good-a').expect(401);
    expect(verify).not.toHaveBeenCalled();
  });

  it('401 for an invalid token and for a chat-scoped token', async () => {
    await request(app.getHttpServer()).get('/api/v1/meta-agent/recommendations').set('Authorization', 'Bearer nope').expect(401);
    await request(app.getHttpServer()).get('/api/v1/meta-agent/recommendations').set('Authorization', 'Bearer chat').expect(401);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('ignores a forged x-staff-caps header: a view-only user still cannot decide', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/meta-agent/recommendations/${REC_ID}/feedback`)
      .set('Authorization', 'Bearer good-a')
      .set('x-staff-caps', 'meta_agent_rec:view,meta_agent_rec:decide')
      .send({ decision: 'accept' })
      .expect(403);
    expect(res.body.error).toBe('missing_cap');
    expect(calls).toEqual([]);
  });

  it('ignores a forged x-staff-caps header on read: a user with no caps gets 403 even when the header claims view', async () => {
    resolve.mockResolvedValueOnce(principal({ caps: new Set() }));
    await request(app.getHttpServer())
      .get('/api/v1/meta-agent/recommendations')
      .set('Authorization', 'Bearer good-a')
      .set('x-staff-caps', 'meta_agent_rec:view')
      .expect(403);
  });

  it('ignores decided_by and tenant ids in the body and the query', async () => {
    handlerRef.current = (text) => {
      if (text.includes('FOR UPDATE')) return { rows: [{ status: 'chờ duyệt', expired: false }] };
      if (text.includes('to_regclass')) return { rows: [{ t: null }] };
      return { rows: [], rowCount: 1 };
    };
    await request(app.getHttpServer())
      .post(`/api/v1/meta-agent/recommendations/${REC_ID}/feedback?tenant_id=00000000-0000-4000-8000-0000000000ff`)
      .set('Authorization', 'Bearer good-b')
      .send({ decision: 'accept', decided_by: 'attacker', tenant_id: '00000000-0000-4000-8000-0000000000ff' })
      .expect(201);
    const insert = calls.find((call) => call.text.includes('INSERT INTO meta_recommendation_feedback'))!;
    expect(insert.values?.[6]).toBe(USER_B);
    expect(insert.values?.[1]).toBe(principal().tenantId);
    expect(JSON.stringify(calls.map((call) => call.values))).not.toContain('attacker');
    expect(JSON.stringify(calls.map((call) => call.values))).not.toContain('0000000000ff');
  });

  it('an out-of-scope client_id on the list is a 403 over HTTP', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/meta-agent/recommendations?client_id=a2c20000-0000-4000-8000-0000000000a2')
      .set('Authorization', 'Bearer good-a')
      .expect(403);
    expect(res.body.error).toBe('client_scope_denied');
  });
});
