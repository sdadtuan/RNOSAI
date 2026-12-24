import { json, urlencoded, type NextFunction, type Request, type Response } from 'express';
import type { INestApplication } from '@nestjs/common';
import { verifyStaffJwt } from '../staff-auth/staff-jwt.util';
import { assetGenerationEnabled } from '../meta-agent/content-assets/content-assets.rules';

export const DEFAULT_JSON_LIMIT = '100kb';
export const P13_CATALOG_IMPORT_JSON_LIMIT = '5mb';
export const P13_CATALOG_IMPORT_PATH = '/api/crm/p13/catalog-import';
/** Solution desk stores up to 5 files, 15MB total, as data URLs (~20MB binary*4/3 + JSON). */
export const MARKETING_PLAN_JSON_LIMIT = '24mb';
/** Impl task log/submit with up to 10×10MB base64 attachments in JSON. */
export const IMPL_TASK_BODY_JSON_LIMIT = '15mb';
const MARKETING_PLAN_PATCH = /^\/api\/v1\/leads\/\d+\/presales\/marketing-plan\/?$/;
const IMPL_TASK_BODY_PATH = /^\/api\/v1\/impl\/tasks\/\d+\/(logs|submit)\/?$/;
/** 25 MB video as base64 plus JSON fields. Other routes stay at 100kb. */
export const CONTENT_ASSET_IMPORT_JSON_LIMIT = '36mb';
const CONTENT_ASSET_IMPORT_PATH = '/api/v1/meta-agent/content-assets/import';

function keepRawBody(req: Request, _res: unknown, buffer: Buffer): void {
  if (Buffer.isBuffer(buffer) && buffer.length) req.rawBody = buffer;
}

function isMarketingPlanPatch(req: Request): boolean {
  return req.method === 'PATCH' && MARKETING_PLAN_PATCH.test(req.path);
}

/** Default JSON stays 100kb. Catalog import and Solution file saves accept a larger body. */
export function mountJsonBody(app: INestApplication): void {
  const planJson = json({ limit: MARKETING_PLAN_JSON_LIMIT, verify: keepRawBody });
  const implTaskJson = json({ limit: IMPL_TASK_BODY_JSON_LIMIT, verify: keepRawBody });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!isMarketingPlanPatch(req)) return next();
    return planJson(req, res, next);
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !IMPL_TASK_BODY_PATH.test(req.path)) return next();
    return implTaskJson(req, res, next);
  });
  app.use(P13_CATALOG_IMPORT_PATH, json({ limit: P13_CATALOG_IMPORT_JSON_LIMIT, verify: keepRawBody }));
  const assetImportJson = json({ limit: CONTENT_ASSET_IMPORT_JSON_LIMIT, verify: keepRawBody });
  app.use((req: Request, res: Response, next: NextFunction) => {
    const importPath = req.path.replace(/\/+$/, '').toLowerCase();
    if (req.method !== 'POST' || importPath !== CONTENT_ASSET_IMPORT_PATH) return next();
    if (!assetGenerationEnabled()) {
      req.resume();
      res.status(404).json({ ok: false, error: 'asset_generation_disabled' });
      return;
    }
    const header = String(req.headers.authorization ?? '').trim();
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const secret = process.env.PTT_STAFF_JWT_SECRET ?? '';
    const payload = token && secret ? verifyStaffJwt(token, secret) : null;
    if (!payload || payload.token_type !== 'access' || payload.scope) {
      req.resume();
      res.status(401).json({ ok: false, error: 'unauthorized' });
      return;
    }
    return assetImportJson(req, res, next);
  });
  app.use(json({ limit: DEFAULT_JSON_LIMIT, verify: keepRawBody }));
  app.use(urlencoded({ extended: true, limit: DEFAULT_JSON_LIMIT }));
}
