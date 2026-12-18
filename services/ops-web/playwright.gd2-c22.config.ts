import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ2 C22 UI-QA: mọi trang GĐ2 (C19, C20, C21, dashboard) trong một lượt. C22_FLAGS=off tắt mọi cờ trang GĐ2.
 * API luôn được giả bằng page.route, không có lời gọi mạng thật.
 */
const mode = process.env.C22_FLAGS === 'off' ? 'off' : 'on';
const port = process.env.C22_PORT ?? '3295';
const flag = mode === 'on' ? '1' : '0';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.C22_MATCH ?? (mode === 'on' ? 'meta-agent-gd2-c22-uiqa.spec.ts' : 'meta-agent-gd2-c22-uiqa-off.spec.ts'),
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
      NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_ALERTS_ENABLED: '0',
      NEXT_PUBLIC_PTT_AI_COPILOT_ENABLED: '0',
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
