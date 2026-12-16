import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ2 C20. Ba lượt: C20_FLAGS=on (mặc định, cả ba cờ trang bật), off (cả ba tắt), partial (chỉ Cài đặt bật).
 * API luôn được giả bằng page.route, không có lời gọi mạng thật.
 */
const mode = process.env.C20_FLAGS === 'off' ? 'off' : process.env.C20_FLAGS === 'partial' ? 'partial' : 'on';
const port = process.env.C20_PORT ?? '3292';
const settingsFlag = mode === 'off' ? '0' : '1';
const otherFlag = mode === 'on' ? '1' : '0';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.C20_MATCH ?? (mode === 'on' ? 'meta-agent-gd2-c20.spec.ts' : 'meta-agent-gd2-c20-off.spec.ts'),
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'off', acceptDownloads: true },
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
      NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED: settingsFlag,
      NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED: otherFlag,
      NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED: otherFlag,
      NEXT_PUBLIC_PTT_META_ALERTS_ENABLED: '0',
      NEXT_PUBLIC_PTT_AI_COPILOT_ENABLED: '0',
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
