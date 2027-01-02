import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentGenerationController } from './content-generation.controller';
import { contentGenerationImports } from './content-generation.module';
import { ContentGenerationService } from './content-generation.service';

const GEN = 'PTT_META_AGENT_CONTENT_GENERATION_ENABLED';
const LLM = 'PTT_META_AGENT_LLM_ENABLED';
const VER = 'PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED';
const BASE = '/api/v1/meta-agent/content-generation';
const ITEM = 'a1c10000-0000-4000-8000-00000000e301';

describe('content generation HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = { gen: process.env[GEN], llm: process.env[LLM], ver: process.env[VER], key: process.env.PTT_META_GD3_API_SIGNING_KEY };
  const fetchMock = jest.fn();

  async function boot(caps: string[]) {
    resolve = jest.fn(async () => principal({ caps: new Set(caps), clientIds: [CLIENT_A1], tenantWide: false }));
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentGenerationController],
      providers: [
        ContentGenerationService,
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
    fetchMock.mockResolvedValue({ status: 200, text: async () => JSON.stringify({ ok: true, item: { status: 'draft' } }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
  });

  afterEach(async () => {
    await app?.close();
    for (const [name, value] of [[GEN, saved.gen], [LLM, saved.llm], [VER, saved.ver], ['PTT_META_GD3_API_SIGNING_KEY', saved.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('generation flag off, or LLM flag off, answers 404 and does not call Python', async () => {
    process.env[GEN] = '1';
    delete process.env[LLM];
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/briefs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, calendar_id: ITEM, text: 'FAKE brief' });
    expect([res.status, res.body.error]).toEqual([404, 'content_generation_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('verifier flag off answers 404 and does not call Python', async () => {
    delete process.env[VER];
    process.env[GEN] = '1';
    process.env[LLM] = '1';
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/items/${ITEM}/verify`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1 });
    expect([res.status, res.body.error]).toEqual([404, 'content_claim_verifier_disabled']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('account manager can read and cannot generate', async () => {
    process.env[GEN] = '1';
    process.env[LLM] = '1';
    await boot(['meta_intelligence:view']);
    const write = await request(app.getHttpServer())
      .post(`${BASE}/briefs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, calendar_id: ITEM, text: 'FAKE' });
    expect([write.status, write.body.error]).toEqual([403, 'missing_cap']);
    const read = await request(app.getHttpServer())
      .get(`${BASE}/items?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(read.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('/api/v1/meta-gd3/content-generation/items');
  });

  it.each(['caption', 'reels', 'variants'])('forwards regenerate on %s only when it is exactly true', async (action) => {
    process.env[GEN] = '1';
    process.env[LLM] = '1';
    await boot(['content_calendar:manage']);
    for (const regenerate of [undefined, 'true', 1, true]) {
      await request(app.getHttpServer())
        .post(`${BASE}/items/${ITEM}/${action}`)
        .set('Authorization', 'Bearer good-a')
        .send({ client_id: CLIENT_A1, variant_variable: 'hook', regenerate });
    }
    const sent = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body).regenerate);
    expect(sent).toEqual([undefined, undefined, undefined, true]);
  });

  it('keeps generated_at on an already_generated conflict', async () => {
    process.env[GEN] = '1';
    process.env[LLM] = '1';
    const generated_at = '2027-01-02T10:00:00+00:00';
    fetchMock.mockResolvedValue({ status: 409, text: async () => JSON.stringify({ error: 'already_generated', generated_at }) });
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/items/${ITEM}/caption`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1 });
    expect([res.status, res.body]).toEqual([409, { ok: false, error: 'already_generated', generated_at }]);
  });

  it('module stays unloaded when both flags are off', () => {
    delete process.env[GEN];
    delete process.env[LLM];
    delete process.env[VER];
    expect(contentGenerationImports()).toHaveLength(1);
  });
});
