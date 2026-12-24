import express from 'express';
import request from 'supertest';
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
    const body = { file_b64: 'x'.repeat(200_000) };
    await request(app).post('/api/v1/meta-agent/content-assets/import').send(body).expect(200);
    await request(app).post('/api/other').send(body).expect(413);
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
