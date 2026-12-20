import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ3 D14 UI-QA: tab CR + chi tiết CR, Policy & tự chủ, An toàn GĐ3 ở 1440 và 390.
 * GD3_FLAGS=off chạy lại với cờ trang GĐ3 tắt. API luôn giả bằng page.route, không có lời gọi mạng thật.
 */
const mode = process.env.GD3_FLAGS === 'off' ? 'off' : 'on';
const port = process.env.GD3_PORT ?? '3311';

export default defineConfig({
  testDir: './e2e',
  testMatch: mode === 'on' ? 'meta-agent-gd3-d14-uiqa.spec.ts' : 'meta-agent-gd3-d14-uiqa-off.spec.ts',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'off' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev',
    url: `http://127.0.0.1:${port}/login`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      ...process.env,
      OPS_PORT: port,
      NEXT_PUBLIC_PTT_API_URL: 'http://127.0.0.1:3000',
      NEXT_PUBLIC_PTT_META_AGENT_ENABLED: '1',
      NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED: '1',
      NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED: '1',
      NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED: mode === 'on' ? '1' : '0',
      NEXT_PUBLIC_PTT_META_ALERTS_ENABLED: '0',
      NEXT_PUBLIC_PTT_AI_COPILOT_ENABLED: '0',
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
