import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppConfigService } from '../../config/app-config.service';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, CLIENT_A2, TENANT_A, USER_A, fakePool, principal, staffJwt, type Handler } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentPlanningController } from './content-planning.controller';
import { contentPlanningImports } from './content-planning.module';
import { ContentPlanningService } from './content-planning.service';

const FLAG = 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED';
const BASE = '/api/v1/meta-agent/content';
const PILLAR = 'a1c10000-0000-4000-8000-00000000f001';
const SLOT = 'a1c10000-0000-4000-8000-00000000f002';

const ROUTES: Array<['get' | 'post' | 'patch' | 'delete', string, Record<string, unknown>?]> = [
  ['get', `${BASE}/clients`],
  ['get', `${BASE}/pillars?client_id=${CLIENT_A1}`],
  ['post', `${BASE}/pillars`, { client_id: CLIENT_A1, name: 'FAKE', objective: 'lead' }],
  ['patch', `${BASE}/pillars/${PILLAR}`, { client_id: CLIENT_A1, weight_pct: 10 }],
  ['post', `${BASE}/pillars/${PILLAR}/archive`, { client_id: CLIENT_A1 }],
  ['get', `${BASE}/campaigns?client_id=${CLIENT_A1}`],
  ['get', `${BASE}/calendar?client_id=${CLIENT_A1}`],
  ['post', `${BASE}/calendar`, { client_id: CLIENT_A1, channel: 'instagram', planned_at: '2027-03-03T09:00:00+07:00' }],
  ['post', `${BASE}/calendar/propose`, { client_id: CLIENT_A1 }],
  ['post', `${BASE}/calendar/approve`, { client_id: CLIENT_A1, slot_ids: [SLOT] }],
  ['patch', `${BASE}/calendar/${SLOT}`, { client_id: CLIENT_A1 }],
  ['delete', `${BASE}/calendar/${SLOT}?client_id=${CLIENT_A1}`],
  ['get', `${BASE}/templates?client_id=${CLIENT_A1}`],
  ['post', `${BASE}/templates`, { client_id: CLIENT_A1 }],
  ['patch', `${BASE}/templates/${SLOT}`, { client_id: CLIENT_A1 }],
  ['post', `${BASE}/templates/${SLOT}/archive`, { client_id: CLIENT_A1 }],
];

/** Real HTTP through the real guard and controller; token check, principal and database are replaced. */
describe('content planning HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  let calls: ReturnType<typeof fakePool>['calls'];
  let handler: Handler;
  const saved = process.env[FLAG];

  async function boot(caps: string[], clientIds: string[] = [CLIENT_A1], tenantWide = false) {
    const fake = fakePool((text, values) => handler(text, values));
    calls = fake.calls;
    resolve = jest.fn(async () => principal({ caps: new Set(caps), clientIds, tenantWide }));
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentPlanningController],
      providers: [
        ContentPlanningService,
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
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1/unused', internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    (app.get(ContentPlanningService) as unknown as { pool: unknown }).pool = fake.pool;
  }

  beforeEach(() => {
    handler = (text) => {
      if (text.includes('FROM clients WHERE')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (text.includes('SUM(target_share)')) return { rows: [{ total: '0.5' }], rowCount: 1 };
      if (text.includes('INSERT INTO content_pillars')) return { rows: [], rowCount: 1 };
      if (text.includes('FROM content_pillars') && text.includes('id = $3::uuid')) {
        return { rows: [{ id: PILLAR, name: 'FAKE', objective: 'lead', target_share: '0.1000', status: 'active', examples: [] }], rowCount: 1 };
      }
      if (text.includes('FROM content_calendar c')) {
        return { rows: [{ id: SLOT, channel: 'ig', planned_at: new Date('2027-03-03T02:00:00Z'), timezone: 'Asia/Ho_Chi_Minh', status: 'proposed' }], rowCount: 1 };
      }
      if (text.includes('SELECT id::text AS id, status FROM content_calendar')) return { rows: [{ id: SLOT, status: 'proposed' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    };
  });

  afterEach(async () => {
    await app?.close();
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  it('flag off: the module is not loaded, and every route answers 404 without resolving anyone or touching the DB', async () => {
    delete process.env[FLAG];
    expect(contentPlanningImports()).toHaveLength(1);
    await boot(['content_calendar:manage']);
    for (const [method, path, body] of ROUTES) {
      const res = await request(app.getHttpServer())[method](path).set('Authorization', 'Bearer good-a').send(body);
      expect([path, res.status, res.body.error]).toEqual([path, 404, 'content_planning_disabled']);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    process.env[FLAG] = '1';
    expect(contentPlanningImports()).toHaveLength(1);
  });

  it('flag on: no token is 401; a role without the caps is 403 and nothing is queried', async () => {
    process.env[FLAG] = '1';
    await boot(['meta_intelligence:view']);
    expect((await request(app.getHttpServer()).get(`${BASE}/pillars?client_id=${CLIENT_A1}`)).status).toBe(401);
    for (const [method, path, body] of ROUTES.filter(([m]) => m !== 'get')) {
      const res = await request(app.getHttpServer())[method](path).set('Authorization', 'Bearer good-a').send(body);
      expect([path, res.status, res.body.error]).toEqual([path, 403, 'missing_cap']);
    }
    await app.close();
    await boot(['meta_report:send']);
    const read = await request(app.getHttpServer()).get(`${BASE}/calendar?client_id=${CLIENT_A1}`).set('Authorization', 'Bearer good-a');
    expect([read.status, read.body.error]).toEqual([403, 'missing_cap']);
    expect(calls).toHaveLength(0);
  });

  it('account manager reads, with every query inside a tenant transaction (alwaysTenant)', async () => {
    process.env[FLAG] = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    await boot(['meta_intelligence:view']);
    const res = await request(app.getHttpServer()).get(`${BASE}/pillars?client_id=${CLIENT_A1}`).set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(200);
    expect(res.body.access).toEqual({ can_manage: false, scope: 'assigned' });
    const texts = calls.map((c) => c.text);
    expect(texts[0]).toBe('BEGIN');
    expect(texts[1]).toBe("SELECT set_config('app.tenant_id', $1, true)");
    expect(calls[1].values).toEqual([TENANT_A]);
    expect(texts).toContain('COMMIT');
    expect(calls.every((c) => c.via !== 'pool')).toBe(true);
  });

  it('a client outside the assigned scope is 403 before any content query', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage'], [CLIENT_A1]);
    const res = await request(app.getHttpServer()).get(`${BASE}/pillars?client_id=${CLIENT_A2}`).set('Authorization', 'Bearer good-a');
    expect([res.status, res.body.error]).toEqual([403, 'client_scope_denied']);
    expect(calls).toHaveLength(0);
  });

  it('editor writes: weight over 100 % is 409, an unsupported channel is 400, approval records the signed-in user', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const auth = { Authorization: 'Bearer good-a' };
    const over = await request(app.getHttpServer()).post(`${BASE}/pillars`).set(auth)
      .send({ client_id: CLIENT_A1, name: 'FAKE B', objective: 'lead', weight_pct: 60 });
    expect([over.status, over.body.error]).toEqual([409, 'pillar_weight_sum_over_100']);
    expect(calls.some((c) => c.text.includes('INSERT INTO content_pillars'))).toBe(false);

    const bad = await request(app.getHttpServer()).post(`${BASE}/calendar`).set(auth)
      .send({ client_id: CLIENT_A1, channel: 'tiktok', planned_at: '2027-03-03T09:00:00+07:00' });
    expect([bad.status, bad.body.error]).toEqual([400, 'channel_not_supported']);

    const created = await request(app.getHttpServer()).post(`${BASE}/pillars`).set(auth)
      .send({ client_id: CLIENT_A1, name: 'FAKE B', objective: 'lead', weight_pct: 10 });
    expect(created.status).toBe(201);
    const insert = calls.find((c) => c.text.includes('INSERT INTO content_pillars'))!;
    expect(insert.values?.[5]).toBe(0.1);
    expect(insert.values?.[1]).toBe(TENANT_A);

    const approved = await request(app.getHttpServer()).post(`${BASE}/calendar/approve`).set(auth)
      .send({ client_id: CLIENT_A1, slot_ids: [SLOT], approved_by: 'someone-else' });
    expect(approved.status).toBe(201);
    const update = calls.find((c) => c.text.includes("SET status = 'approved'"))!;
    expect(update.values?.[3]).toBe(USER_A);
    expect(calls.some((c) => c.text.includes("set_config('app.meta_tenant_rls', 'on', true)"))).toBe(true);
  });

  it('renames a pillar whose stored weight is 8.2 without sending weight_pct', async () => {
    process.env[FLAG] = '1';
    handler = (text) => {
      if (text.includes('FROM clients WHERE')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (text.includes('SUM(target_share)')) return { rows: [{ total: '0.0820' }], rowCount: 1 };
      if (text.includes('FROM content_pillars') && text.includes('id = $3::uuid')) {
        return { rows: [{ id: PILLAR, name: 'FAKE', objective: 'lead', target_share: '0.0820', status: 'active', examples: [] }], rowCount: 1 };
      }
      if (text.includes('SELECT 1 FROM content_pillars')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    };
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer()).patch(`${BASE}/pillars/${PILLAR}`).set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, name: 'FAKE renamed' });
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.text.includes('UPDATE content_pillars'))).toBe(true);
  });

  it('refuses impossible dates on a new slot and on a proposal', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const auth = { Authorization: 'Bearer good-a' };
    for (const bad of ['2027-02-30', '2027-04-31', '2027-02-29']) {
      const slot = await request(app.getHttpServer()).post(`${BASE}/calendar`).set(auth)
        .send({ client_id: CLIENT_A1, channel: 'instagram', planned_at: `${bad}T09:00:00+07:00` });
      expect([bad, slot.status, slot.body.error]).toEqual([bad, 400, 'invalid_datetime']);
      const proposal = await request(app.getHttpServer()).post(`${BASE}/calendar/propose`).set(auth)
        .send({ client_id: CLIENT_A1, date_from: bad, date_to: '2027-03-14', channels: ['facebook_page'],
          posts_per_week: { facebook_page: 1 }, post_times: ['09:00'], weekdays: [1] });
      expect([bad, proposal.status, proposal.body.error]).toEqual([bad, 400, 'invalid_date']);
    }
    expect(calls.some((c) => c.text.includes('INSERT INTO content_calendar'))).toBe(false);
    const leap = await request(app.getHttpServer()).post(`${BASE}/calendar`).set(auth)
      .send({ client_id: CLIENT_A1, channel: 'instagram', planned_at: '2028-02-29T09:00:00+07:00' });
    expect(leap.status).toBe(201);
  });
});
