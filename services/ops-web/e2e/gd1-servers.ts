import { randomBytes } from 'node:crypto';
import path from 'node:path';

/**
 * Backends for the GĐ1 e2e runs: the studio Flask on 127.0.0.1:5055 (signed requests only) and the
 * test-only studio-main.js on :3000 that resolves the session and signs. The signing key is generated
 * per run unless PTT_META_STUDIO_SIGNING_KEY is set; it only lives in these two server processes.
 * Before Flask starts, ptt_meta.studio_seed_test applies the migration and reseeds meta_studio_items as the
 * admin user (it refuses non-test databases); Flask itself never seeds and connects as the RLS-bound app role.
 */
export type WebServer = {
  command: string;
  cwd?: string;
  url: string;
  reuseExistingServer: boolean;
  timeout: number;
  env: Record<string, string>;
};

/** process.env without undefined values, as Playwright's webServer.env expects. */
export function inheritEnv(extra: Record<string, string>): Record<string, string> {
  const base = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return { ...base, ...extra };
}

/** Same as ptt_meta.studio_seed_test.app_database_url: the test database as the role without BYPASSRLS. */
export function studioAppDatabaseUrl(adminUrl: string): string {
  const url = new URL(adminUrl);
  url.username = 'meta_studio_app_test';
  url.password = '';
  return url.toString();
}

export function gd1BackendServers(routesOn: boolean): WebServer[] {
  const db = process.env.PTT_META_TENANT_TEST_DATABASE_URL ?? '';
  if (!/test/i.test(db) || /:(5432|5433)\//.test(db)) {
    throw new Error('PTT_META_TENANT_TEST_DATABASE_URL phải trỏ tới Postgres tạm (tên có "test", không dùng cổng 5432/5433).');
  }
  const key = process.env.PTT_META_STUDIO_SIGNING_KEY || randomBytes(32).toString('hex');
  const root = path.resolve(__dirname, '../../..');
  return [
    {
      command: 'python3 -m ptt_meta.studio_seed_test && PTT_META_TENANT_TEST_DATABASE_URL="$STUDIO_APP_DATABASE_URL" python3 -m ptt_meta.studio_api',
      cwd: root,
      url: 'http://127.0.0.1:5055/health',
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        PTT_META_TENANT_TEST_DATABASE_URL: db,
        STUDIO_APP_DATABASE_URL: studioAppDatabaseUrl(db),
        PTT_META_STUDIO_TEST_MODE: '1',
        PTT_META_STUDIO_SIGNING_KEY: key,
        STUDIO_PORT: '5055',
      },
    },
    {
      command: 'node src/studio-main.js',
      cwd: path.join(root, 'services/ptt-crm-api'),
      url: 'http://127.0.0.1:3000/health',
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        STUDIO_NEST_PORT: '3000',
        PTT_META_STUDIO_ROUTES: routesOn ? '1' : '0',
        PTT_META_STUDIO_SIGNING_KEY: key,
      },
    },
  ];
}
