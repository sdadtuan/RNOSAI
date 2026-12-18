import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ2 C21, trang portal /client/meta/agent-summary. API giả bằng page.route, không gọi mạng thật.
 * C21_FLAGS=off chạy lại với cờ trang tắt.
 */
const mode = process.env.C21_FLAGS === 'off' ? 'off' : 'on';
const port = process.env.C21_PORTAL_PORT ?? '3294';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.C21_MATCH ?? 'meta-agent-summary-c21.spec.ts',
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
      NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: mode === 'on' ? '1' : '0',
      C21_FLAGS: mode,
      // Khung portal chung đăng ký /sw.js thiếu basePath /client (404 ở mọi trang); không sửa khung chung ở C22.
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
