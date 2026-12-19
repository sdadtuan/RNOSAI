const { randomUUID } = require('crypto');
const http = require('http');
const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { signStudioRequest, studioSigningKey } = require('./studio-signature');

const STUDIO_PASSWORD = 'studio-test';

/** Same ids as ptt_meta/studio_seed_test.py and meta-agent-testkit-spec.ts. */
const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';
const CLIENT_A1 = 'a1c10000-0000-4000-8000-0000000000a1';
const CLIENT_A2 = 'a2c20000-0000-4000-8000-0000000000a2';
const CLIENT_B1 = 'b1d10000-0000-4000-8000-0000000000b1';

const USERS = {
  'client-a1@example.test': { id: 'user-a1', email: 'client-a1@example.test', client_id: CLIENT_A1, tenant: TENANT_A, role: 'approver' },
  'client-a2@example.test': { id: 'user-a2', email: 'client-a2@example.test', client_id: CLIENT_A2, tenant: TENANT_A, role: 'approver' },
  'client-b1@example.test': { id: 'user-b1', email: 'client-b1@example.test', client_id: CLIENT_B1, tenant: TENANT_B, role: 'approver' },
  'viewer-a1@example.test': { id: 'user-v1', email: 'viewer-a1@example.test', client_id: CLIENT_A1, tenant: TENANT_A, role: 'viewer' },
};
const sessions = new Map();

/**
 * Test-only staff sessions, resolved on the server like MetaPrincipalService + StaffAuthService.me on the
 * main Nest app. The browser only sends the opaque token; X-Tenant-Id / X-Caps / X-Actor are ignored.
 * clientScope '*' is a tenant-wide role (admin_tenant); a list is the clients a staff member is assigned to.
 */
const VIEW = 'crm_facebook_ads:view';
const APPROVE = 'meta_agent:approve';
const STAFF_SESSIONS = {
  'studio-staff:ops-a': { tenant: TENANT_A, actor: 'staff-ops', clientScope: '*', caps: [VIEW, APPROVE] },
  'studio-staff:ops-a-view': { tenant: TENANT_A, actor: 'staff-ops', clientScope: '*', caps: [VIEW] },
  'studio-staff:ops-b': { tenant: TENANT_B, actor: 'staff-ops', clientScope: '*', caps: [VIEW, APPROVE] },
  'studio-staff:maker-ui': { tenant: TENANT_A, actor: 'maker-ui', clientScope: '*', caps: [VIEW] },
  'studio-staff:checker-ui': { tenant: TENANT_A, actor: 'checker-ui', clientScope: '*', caps: [VIEW, APPROVE] },
  'studio-staff:am-a': { tenant: TENANT_A, actor: 'am-a', clientScope: '*', caps: [VIEW, APPROVE] },
  'studio-staff:checker-sac': { tenant: TENANT_A, actor: 'checker-sac', clientScope: '*', caps: [VIEW, APPROVE] },
  'studio-staff:am-a1': { tenant: TENANT_A, actor: 'am-a1', clientScope: [CLIENT_A1], caps: [VIEW, APPROVE] },
  'studio-staff:am-a1-a2': { tenant: TENANT_A, actor: 'am-a1-a2', clientScope: [CLIENT_A2, CLIENT_A1], caps: [VIEW, APPROVE] },
  'studio-staff:am-none': { tenant: TENANT_A, actor: 'am-none', clientScope: [], caps: [VIEW, APPROVE] },
  'studio-staff:no-access': { tenant: TENANT_A, actor: 'staff-x', clientScope: '*', caps: [] },
  'studio-staff:no-tenant': { tenant: '', actor: 'staff-y', clientScope: [], caps: [VIEW] },
};
const SESSION_MESSAGE = 'Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.';
const DENIED = {
  meta_studio_forbidden: 'Bạn chưa có quyền xem Meta Ads Agent.',
  tenant_scope_denied: 'Tài khoản chưa được gán tenant nên không xem được dữ liệu này.',
  portal_only: 'Trang này chỉ dành cho tài khoản khách trên portal.',
  viewer_read_only: 'Tài khoản Chỉ xem không được thay đổi dữ liệu.',
};

function bearer(header) {
  return String(header || '').replace(/^Bearer\s+/i, '').trim();
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function userFromAuth(header) {
  return sessions.get(bearer(header)) || null;
}

/** Who is calling, decided here from the session only. Returns { who } or { status, error }. */
function studioIdentity(path, method, authorization) {
  const token = bearer(authorization);
  if (path === '/api/v1/meta-studio/portal-kb' || path.startsWith('/api/v1/meta-studio/portal-kb/')) {
    const user = sessions.get(token);
    if (!user) return { status: 401, error: 'unauthorized' };
    if (user.role === 'viewer' && method !== 'GET') return { status: 403, error: 'viewer_read_only' };
    const approver = user.role === 'approver';
    return {
      who: {
        tenant: user.tenant,
        client: user.client_id,
        clientScope: [user.client_id],
        actor: user.id,
        caps: approver ? ['kb_source:approve', APPROVE] : [],
        kind: 'client',
      },
    };
  }
  if (sessions.has(token)) return { status: 403, error: 'portal_only' };
  const staff = STAFF_SESSIONS[token];
  if (!staff) return { status: 401, error: 'unauthorized' };
  if (!staff.tenant) return { status: 403, error: 'tenant_scope_denied' };
  if (!staff.caps.includes(VIEW)) return { status: 403, error: 'meta_studio_forbidden' };
  return { who: { tenant: staff.tenant, client: '', clientScope: staff.clientScope, actor: staff.actor, caps: staff.caps, kind: 'staff' } };
}

function proxyStudio(req, res, path, body, who) {
  const key = studioSigningKey(process.env.PTT_META_STUDIO_SIGNING_KEY);
  if (!key) {
    res.status(503).json({ error: 'studio_key_unset', message: 'Máy chủ chưa cấu hình khoá nội bộ cho Meta Ads Agent.' });
    return;
  }
  const signed = signStudioRequest(key, req.method, path, body.toString('utf8'), who);
  const headers = { ...signed, 'content-type': 'application/json' };
  const upstream = http.request({ hostname: '127.0.0.1', port: 5055, path, method: req.method, headers }, (up) => {
    if (up.statusCode === 401) {
      up.resume();
      res.status(502).json({ error: 'studio_rejected', message: 'Dịch vụ nội bộ từ chối yêu cầu. Vui lòng thử lại sau.' });
      return;
    }
    res.status(up.statusCode || 502);
    res.setHeader('content-type', up.headers['content-type'] || 'application/json');
    up.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.status(502).json({ error: 'studio_unavailable', message: 'Không kết nối được dịch vụ Meta Ads Agent.' });
  });
  if (body && body.length) upstream.write(body);
  upstream.end();
}

class StudioHealthController {
  health() {
    return { ok: true, service: 'nest-studio' };
  }
}

Controller('health')(StudioHealthController);
Get()(
  StudioHealthController.prototype,
  'health',
  Object.getOwnPropertyDescriptor(StudioHealthController.prototype, 'health'),
);

class PublicBrandController {
  brand() {
    return {
      logo_url: 'http://127.0.0.1:3200/icons/icon.svg',
      hero_url: 'http://127.0.0.1:3200/icons/icon.svg',
      updated_at: '2026-12-15T00:00:00.000Z',
    };
  }
}

Controller('api/v1/public')(PublicBrandController);
Get('brand')(
  PublicBrandController.prototype,
  'brand',
  Object.getOwnPropertyDescriptor(PublicBrandController.prototype, 'brand'),
);

class StudioRootModule {}
Module({ controllers: [StudioHealthController, PublicBrandController] })(StudioRootModule);

NestFactory.create(StudioRootModule).then((app) => {
  app.enableCors({ origin: true, allowedHeaders: ['Authorization', 'Content-Type'] });
  const server = app.getHttpAdapter().getInstance();
  server.use(async (req, res, next) => {
    const path = (req.originalUrl || req.url || '').split('?')[0];
    if (path === '/api/v1/portal/auth/login' && req.method === 'POST') {
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString() || '{}');
      const user = USERS[String(body.email || '').trim()];
      if (!user || body.password !== STUDIO_PASSWORD) {
        res.status(401).json({ error: 'invalid_login' });
        return;
      }
      const token = `studio.${randomUUID()}`;
      sessions.set(token, user);
      res.json({
        access_token: token,
        refresh_token: `refresh.${token}`,
        token_type: 'bearer',
        expires_in: 3600,
        user: { id: user.id, email: user.email, client_id: user.client_id, role: user.role },
      });
      return;
    }
    if (path === '/api/v1/portal/auth/me' && req.method === 'GET') {
      const user = userFromAuth(req.headers.authorization);
      if (!user) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      res.json({ id: user.id, email: user.email, client_id: user.client_id, role: user.role });
      return;
    }
    if (path.startsWith('/api/v1/meta-studio')) {
      if (process.env.PTT_META_STUDIO_ROUTES !== '1') {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (req.method === 'OPTIONS') {
        next();
        return;
      }
      const raw = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req);
      const found = studioIdentity(path, req.method, req.headers.authorization);
      if (!found.who) {
        res.status(found.status).json({ error: found.error, message: found.status === 401 ? SESSION_MESSAGE : DENIED[found.error] });
        return;
      }
      proxyStudio(req, res, path, raw, found.who);
      return;
    }
    if (path.startsWith('/api/v1/portal') || path.startsWith('/api/portal/crm') || path.startsWith('/api/v1/creatives')) {
      res.json({
        ok: true,
        count: 0,
        channels: [],
        leads: [],
        messages: [],
        items: [],
        client_id: '',
        client_name: 'Khách thử',
      });
      return;
    }
    next();
  });
  return app.listen(process.env.STUDIO_NEST_PORT || 3000);
});
