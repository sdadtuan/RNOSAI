import { defineConfig, devices } from '@playwright/test';
import { gd1BackendServers, inheritEnv } from '../ops-web/e2e/gd1-servers';

/** Portal /client/kb end to end with the portal session only. Same backends as the ops GĐ1 run. */
const on = process.env.OPS_UIQA_FLAGS !== '0';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.GD1_MATCH ?? 'meta-agent-uiqa.spec.ts',
  timeout: 90_000,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:3100' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    ...gd1BackendServers(on),
    {
      command: 'npm run dev',
      url: 'http://127.0.0.1:3100/client/login',
      reuseExistingServer: false,
      timeout: 240_000,
      env: inheritEnv({
        PORTAL_PORT: '3100',
        NEXT_PUBLIC_PTT_API_URL: 'http://127.0.0.1:3000',
        NEXT_PUBLIC_PTT_META_AGENT_ENABLED: on ? '1' : '0',
        NEXT_PUBLIC_PWA_ENABLED: '0',
      }),
    },
  ],
});
