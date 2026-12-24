import express from 'express';
import request from 'supertest';
import { signStaffJwt } from '../staff-auth/staff-jwt.util';
import {
  CONTENT_ASSET_IMPORT_JSON_LIMIT,
  DEFAULT_JSON_LIMIT,
  MARKETING_PLAN_JSON_LIMIT,
  P13_CATALOG_IMPORT_JSON_LIMIT,
  P13_CATALOG_IMPORT_PATH,
  mountJsonBody,
} from './json-body';

describe('json body limits', () => {
  const app = express();
  mountJsonBody(app as unknown as Parameters<typeof mountJsonBody>[0]);
  app.post(P13_CATALOG_IMPORT_PATH, (req, res) => {
    res.json({ ok: true });
  });
  app.post('/api/other', (_req, res) => {
    res.json({ ok: true });
  });
  app.post('/api/v1/meta-agent/content-assets/import', (_req, res) => {
    res.json({ ok: true });
  });
  app.patch('/api/v1/leads/:id/presales/marketing-plan', (req, res) => {
    res.json({ ok: true, bytes: JSON.stringify(req.body).length });
  });

  it('keeps the default parser at 100kb and the import route at 5mb', () => {
    expect(DEFAULT_JSON_LIMIT).toBe('100kb');
    expect(P13_CATALOG_IMPORT_JSON_LIMIT).toBe('5mb');
    expect(MARKETING_PLAN_JSON_LIMIT).toBe('12mb');
    expect(CONTENT_ASSET_IMPORT_JSON_LIMIT).toBe('36mb');
  });

  it('accepts a body over 100kb on asset import and rejects it on another asset route', async () => {
    const previousFlag = process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED;
    const previousSecret = process.env.PTT_STAFF_JWT_SECRET;
    process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED = '1';
    process.env.PTT_STAFF_JWT_SECRET = 'json-body-test-secret-not-real';
    const token = signStaffJwt(
      { sub: 'staff-1', email: 'staff@example.invalid', display_name: 'Staff', position_id: 1, token_type: 'access' },
      'json-body-test-secret-not-real',
      600,
    );
    const body = { file_b64: 'x'.repeat(200_000) };
    try {
      await request(app).post('/api/v1/meta-agent/content-assets/import').set('Authorization', `Bearer ${token}`).send(body).expect(200);
      await request(app).post('/api/other').send(body).expect(413);
    } finally {
      if (previousFlag === undefined) delete process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED;
      else process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED = previousFlag;
      if (previousSecret === undefined) delete process.env.PTT_STAFF_JWT_SECRET;
      else process.env.PTT_STAFF_JWT_SECRET = previousSecret;
    }
  });

  it('does not parse a large asset import when the flag is off or the token is missing', async () => {
    const previousFlag = process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED;
    const body = { file_b64: 'x'.repeat(200_000) };
    let parsed = false;
    const probe = express();
    mountJsonBody(probe as unknown as Parameters<typeof mountJsonBody>[0]);
    probe.post('/api/v1/meta-agent/content-assets/import', (req, res) => {
      parsed = Boolean(req.body && Object.keys(req.body).length);
      res.json({ ok: true });
    });
    try {
      delete process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED;
      const off = await request(probe).post('/api/v1/meta-agent/content-assets/import').send(body);
      expect(off.status).toBe(404);
      expect(parsed).toBe(false);
      process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED = '1';
      const anon = await request(probe).post('/api/v1/meta-agent/content-assets/import').send(body);
      expect(anon.status).toBe(401);
      expect(parsed).toBe(false);
      const slashed = await request(probe).post('/api/v1/meta-agent/content-assets/import/').send(body);
      expect(slashed.status).toBe(401);
      expect(parsed).toBe(false);
    } finally {
      if (previousFlag === undefined) delete process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED;
      else process.env.PTT_META_AGENT_ASSET_GENERATION_ENABLED = previousFlag;
    }
  });

  it('accepts an 200kb catalog import and rejects the same size elsewhere', async () => {
    const body = { seed: 'x'.repeat(200_000) };
    await request(app).post(P13_CATALOG_IMPORT_PATH).send(body).expect(200);
    await request(app).post('/api/other').send(body).expect(413);
  });

  it('accepts a Solution file payload on the marketing-plan patch only', async () => {
    const body = { strategy_framework: { mkt_files: 'x'.repeat(200_000) } };
    await request(app).patch('/api/v1/leads/900000001/presales/marketing-plan').send(body).expect(200);
    await request(app).post('/api/other').send(body).expect(413);
  });
});
