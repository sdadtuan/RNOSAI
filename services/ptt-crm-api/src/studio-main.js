const { randomUUID } = require('crypto');
const http = require('http');
const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');

const STUDIO_PASSWORD = 'studio-test';
const USERS = {
  'client-a1@example.test': { id: 'user-a1', email: 'client-a1@example.test', client_id: 'client-a1', tenant: 'tenant-a', role: 'approver' },
  'client-a2@example.test': { id: 'user-a2', email: 'client-a2@example.test', client_id: 'client-a2', tenant: 'tenant-a', role: 'approver' },
  'client-b1@example.test': { id: 'user-b1', email: 'client-b1@example.test', client_id: 'client-b1', tenant: 'tenant-b', role: 'approver' },
};
const sessions = new Map();

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function userFromAuth(header) {
  const token = String(header || '').replace(/^Bearer\s+/i, '').trim();
  return sessions.get(token) || null;
}

function proxyStudio(req, res, body, extraHeaders) {
  const target = new URL(req.originalUrl || req.url, 'http://127.0.0.1:5055');
  const headers = { ...extraHeaders, 'content-type': req.headers['content-type'] || 'application/json' };
  const upstream = http.request(
    { hostname: '127.0.0.1', port: 5055, path: target.pathname + target.search, method: req.method, headers },
    (up) => {
      res.status(up.statusCode || 502);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.status(502).json({ error: 'studio_down' });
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
  app.enableCors({ origin: true, allowedHeaders: '*' });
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
      const raw = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req);
      const portalUser = userFromAuth(req.headers.authorization);
      const headers = {
        'x-tenant-id': req.headers['x-tenant-id'] || '',
        'x-client-id': req.headers['x-client-id'] || '',
        'x-actor': req.headers['x-actor'] || '',
        'x-caps': req.headers['x-caps'] || '',
        'x-kind': req.headers['x-kind'] || 'staff',
        'x-empty': req.headers['x-empty'] || '',
        'x-fail': req.headers['x-fail'] || '',
      };
      if (portalUser) {
        headers['x-tenant-id'] = portalUser.tenant;
        headers['x-client-id'] = portalUser.client_id;
        headers['x-actor'] = portalUser.id;
        headers['x-kind'] = 'client';
        headers['x-caps'] = portalUser.role === 'approver' ? 'kb_source:approve,meta_agent:approve' : '';
      }
      proxyStudio(req, res, raw, headers);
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
