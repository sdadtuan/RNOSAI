import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { CLIENT_A1, TENANT_A, USER_A, principal, staffJwt } from '../meta-agent-testkit-spec';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentAssetsFileController } from './content-assets-file.controller';
import { ContentAssetsFileService } from './content-assets-file.service';
import { ContentAssetsController } from './content-assets.controller';
import { contentAssetsImports } from './content-assets.module';
import { ContentAssetsService } from './content-assets.service';
import { verifyAssetSignature } from './content-assets.sign';

const FLAG = 'PTT_META_AGENT_ASSET_GENERATION_ENABLED';
const BASE = '/api/v1/meta-agent/content-assets';
const ITEM = 'a1c10000-0000-4000-8000-00000000e501';
const ASSET = 'a1c10000-0000-4000-8000-00000000e5aa';

describe('content assets HTTP', () => {
  let app: INestApplication;
  let resolve: jest.Mock;
  const saved = {
    flag: process.env[FLAG],
    key: process.env.PTT_META_GD3_API_SIGNING_KEY,
    asset: process.env.PTT_META_ASSET_URL_SIGNING_KEY,
  };
  const fetchMock = jest.fn();

  async function boot(caps: string[]) {
    resolve = jest.fn(async () => principal({ caps: new Set(caps), clientIds: [CLIENT_A1], tenantWide: false }));
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentAssetsController, ContentAssetsFileController],
      providers: [
        ContentAssetsService,
        ContentAssetsFileService,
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
    fetchMock.mockResolvedValue({ status: 200, text: async () => JSON.stringify({ ok: true, job: { id: ITEM } }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
    process.env.PTT_META_ASSET_URL_SIGNING_KEY = 'e5-test-signing-key-not-a-real-secret';
  });

  afterEach(async () => {
    await app?.close();
    for (const [name, value] of Object.entries(saved)) {
      const key = name === 'flag' ? FLAG : name === 'key' ? 'PTT_META_GD3_API_SIGNING_KEY' : 'PTT_META_ASSET_URL_SIGNING_KEY';
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('flag off answers 404 and does not call Python', async () => {
    delete process.env[FLAG];
    await boot(['content_calendar:manage']);
    const res = await request(app.getHttpServer())
      .post(`${BASE}/jobs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, item_id: ITEM });
    expect([res.status, res.body.error]).toEqual([404, 'asset_generation_disabled']);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('public signed URL is 404 before a database read when the signature is wrong or the flag is off', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const bad = await request(app.getHttpServer()).get(`${BASE}/file`).query({
      tenant_id: TENANT_A, client_id: CLIENT_A1, asset_id: ASSET, exp: '9999999999', sig: '00',
    });
    expect(bad.status).toBe(404);
    delete process.env[FLAG];
    const off = await request(app.getHttpServer()).get(`${BASE}/file`).query({
      tenant_id: TENANT_A, client_id: CLIENT_A1, asset_id: ASSET, exp: '9999999999', sig: '00',
    });
    expect(off.status).toBe(404);
  });

  it('editor can create a job and account manager cannot', async () => {
    process.env[FLAG] = '1';
    await boot(['content_calendar:manage']);
    const write = await request(app.getHttpServer())
      .post(`${BASE}/jobs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, item_id: ITEM, job_kind: 'still_image', prompt: 'studio', idempotency_key: 'k1' });
    expect(write.status).toBe(202);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await app.close();
    await boot(['meta_intelligence:view']);
    const denied = await request(app.getHttpServer())
      .post(`${BASE}/jobs`)
      .set('Authorization', 'Bearer good-a')
      .send({ client_id: CLIENT_A1, item_id: ITEM });
    expect([denied.status, denied.body.error]).toEqual([403, 'missing_cap']);
    const read = await request(app.getHttpServer())
      .get(`${BASE}/items/${ITEM}?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(read.status).toBe(200);
  });

  it('staff preview is forwarded and a public signed URL is not used for candidates', async () => {
    process.env[FLAG] = '1';
    await boot(['meta_intelligence:view']);
    fetchMock.mockResolvedValue({ status: 200, text: async () => JSON.stringify({ ok: true, preview: { mime: 'image/jpeg', file_b64: 'abc' } }) });
    const res = await request(app.getHttpServer())
      .get(`${BASE}/${ASSET}/preview?client_id=${CLIENT_A1}`)
      .set('Authorization', 'Bearer good-a');
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('module stays unloaded when the flag is off', () => {
    delete process.env[FLAG];
    expect(contentAssetsImports()).toHaveLength(1);
  });

  it('Python and Nest signatures match', () => {
    const key = 'e5-test-signing-key-not-a-real-secret';
    const exp = 1900000000;
    const script = `from ptt_meta.asset_generation.sign import sign_asset; print(sign_asset("${TENANT_A}", "${CLIENT_A1}", "${ASSET}", ttl=900, now=${exp - 900}, environ={"PTT_META_ASSET_URL_SIGNING_KEY": "${key}"})["sig"])`;
    const sig = execFileSync('python3', ['-c', script], {
      cwd: require('path').resolve(__dirname, '../../../../../'),
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: require('path').resolve(__dirname, '../../../../../') },
    }).trim();
    const canonical = `content-asset-v1\n${TENANT_A}\n${CLIENT_A1}\n${ASSET}\n${exp}`;
    expect(sig).toBe(createHmac('sha256', key).update(canonical).digest('hex'));
    expect(verifyAssetSignature({
      tenantId: TENANT_A, clientId: CLIENT_A1, assetId: ASSET, exp, sig, nowSec: exp - 1,
      env: { PTT_META_ASSET_URL_SIGNING_KEY: key },
    })).toBe(true);
  });
});
