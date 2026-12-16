import { defineConfig, devices } from '@playwright/test';

/**
 * GĐ2 C19. Ba lượt: C19_FLAGS=on (mặc định, cả hai trang bật), off (cả hai trang tắt) và partial (chỉ Đề xuất bật).
 * API luôn được giả bằng page.route, không có lời gọi mạng thật.
 */
const mode = process.env.C19_FLAGS === 'off' ? 'off' : process.env.C19_FLAGS === 'partial' ? 'partial' : 'on';
const port = process.env.C19_PORT ?? '3291';
const hub = '1';
const recFlag = mode === 'off' ? '0' : '1';
const apprFlag = mode === 'on' ? '1' : '0';

export default defineConfig({
  testDir: './e2e',
  testMatch: process.env.C19_MATCH ?? (mode === 'on' ? 'meta-agent-gd2-c19.spec.ts' : 'meta-agent-gd2-c19-off.spec.ts'),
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
      NEXT_PUBLIC_PTT_META_AGENT_ENABLED: hub,
      NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED: recFlag,
      NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED: apprFlag,
      NEXT_PUBLIC_PTT_META_ALERTS_ENABLED: '0',
      NEXT_PUBLIC_PTT_AI_COPILOT_ENABLED: '0',
      NEXT_PUBLIC_PWA_ENABLED: '0',
    },
  },
});
