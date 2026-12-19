import { defineConfig, devices } from '@playwright/test';
import { gd1BackendServers, inheritEnv } from './e2e/gd1-servers';

/**
 * GĐ1 screens end to end: browser → studio-main.js (session, signature) → Flask. Only Bearer leaves the
 * browser. Needs PTT_META_TENANT_TEST_DATABASE_URL on a throwaway Postgres. OPS_UIQA_FLAGS=0 is the off run.
 */
const on = process.env.OPS_UIQA_FLAGS !== '0';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.GD1_MATCH ?? 'meta-agent-uiqa.spec.ts',
  timeout: 90_000,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:3200' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    ...gd1BackendServers(on),
    {
      command: 'npm run dev',
      url: 'http://127.0.0.1:3200/login',
      reuseExistingServer: false,
      timeout: 240_000,
      env: inheritEnv({
        OPS_PORT: '3200',
        NEXT_PUBLIC_PTT_API_URL: 'http://127.0.0.1:3000',
        NEXT_PUBLIC_PTT_META_AGENT_ENABLED: on ? '1' : '0',
        NEXT_PUBLIC_PTT_META_ALERTS_ENABLED: '0',
        NEXT_PUBLIC_PTT_AI_COPILOT_ENABLED: '0',
        NEXT_PUBLIC_PWA_ENABLED: '0',
      }),
    },
  ],
});
