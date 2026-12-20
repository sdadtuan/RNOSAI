import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ3 D14 UI-QA portal /client/meta/agent-summary (mục "Thay đổi đã thực hiện"). API giả bằng page.route.
 * GD3_FLAGS=off: cờ tóm tắt portal vẫn bật, cờ trang GĐ3 tắt nên mục thay đổi không dựng và không gọi API.
 */
const mode = process.env.GD3_FLAGS === 'off' ? 'off' : 'on';
const port = process.env.GD3_PORTAL_PORT ?? '3312';

export default defineConfig({
  testDir: './e2e',
  testMatch: mode === 'on' ? 'meta-agent-gd3-d14-uiqa.spec.ts' : 'meta-agent-gd3-d14-uiqa-off.spec.ts',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'off' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev',
    url: `http://127.0.0.1:${port}/client/login`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      ...process.env,
      PORTAL_PORT: port,
      NEXT_PUBLIC_PTT_API_URL: 'http://127.0.0.1:3000',
      NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: '1',
      NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED: mode === 'on' ? '1' : '0',
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
