import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ2 C21. Hai lượt: C21_FLAGS=on (mặc định, mọi cờ trang C21 bật) và off (mọi cờ C21 tắt).
 * API luôn được giả bằng page.route, không có lời gọi mạng thật, không gọi LLM.
 */
const mode = process.env.C21_FLAGS === 'off' ? 'off' : 'on';
const port = process.env.C21_PORT ?? '3293';
const flag = mode === 'on' ? '1' : '0';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.C21_MATCH ?? (mode === 'on' ? 'meta-agent-gd2-c21.spec.ts' : 'meta-agent-gd2-c21-off.spec.ts'),
  timeout: 90_000,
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
      NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED: '0',
      NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_AGENT_DASHBOARD_CARD_ENABLED: flag,
      NEXT_PUBLIC_PTT_META_ALERTS_ENABLED: '0',
      NEXT_PUBLIC_PTT_AI_COPILOT_ENABLED: '0',
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
