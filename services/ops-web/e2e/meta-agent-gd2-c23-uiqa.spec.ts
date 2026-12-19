import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * C23 UI-QA: GĐ1 screens after removing the trusted headers. Four states per screen at 1440 and 390:
 * main flow, no permission (the browser claims caps, the server says no), not logged in, API error.
 * Run with playwright.uiqa.config.ts and GD1_MATCH=meta-agent-gd2-c23-uiqa.spec.ts.
 */
const shotDir = process.env.C23_SHOT_DIR ?? path.resolve(process.cwd(), '../../docs/qa/gd2-c23');
const FORGED = ['x-tenant-id', 'x-client-id', 'x-actor', 'x-caps', 'x-kind', 'x-empty', 'x-fail', 'x-staff-caps', 'x-meta-tenant'];
const SESSION_TEXT = 'Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.';
const FORBIDDEN_TEXT = 'Bạn chưa có quyền xem Meta Ads Agent.';

/** route, shot name, text that proves the seeded data is on screen. kb lives on brand, handoff on seasonality. */
const SCREENS = [
  ['/meta/agent/kpi', 'kpi', 'Khách A1'],
  ['/meta/agent/notifications', 'notifications', 'Zalo'],
  ['/meta/agent/digest', 'digest', 'chưa đủ dữ liệu'],
  ['/meta/agent/audit', 'audit', 'Không gắn pixel'],
  ['/meta/agent/health', 'health', 'OAuthException'],
  ['/meta/agent/seasonality', 'seasonality-handoff', 'Lỗi sync lặp'],
  ['/meta/agent/signal', 'signal', 'ds_noi_bo'],
  ['/meta/agent/baseline', 'baseline', 'act_a1'],
  ['/meta/agent/brand', 'brand-kb', 'Giá niêm yết'],
  ['/meta/agent/sac', 'sac', 'HOUSING'],
] as const;

function storedUser(withCaps: boolean) {
  return {
    id: 'staff-ops',
    email: '',
    display_name: 'Nhân viên vận hành',
    position_id: 1,
    position_code: 'am',
    tenant: 'tenant-a',
    client_ids: ['client-a1'],
    caps: withCaps
      ? [
          { section: 'crm_facebook_ads', action: 'view' },
          { section: 'meta_agent', action: 'approve' },
        ]
      : [],
  };
}

type Seen = { url: string; headers: Record<string, string> }[];

/**
 * Signs in the browser with a test token. For "no permission" and "expired" the stored user still claims
 * view and approve caps, so what the page shows can only come from the server's answer.
 */
async function signIn(page: Page, token: string): Promise<Seen> {
  await page.context().addCookies([{ name: 'ptt_ops_auth', value: '1', domain: '127.0.0.1', path: '/' }]);
  await page.addInitScript(
    ([user, value]) => {
      sessionStorage.setItem('ptt_ops_user', JSON.stringify(user));
      sessionStorage.setItem('ptt_ops_access_token', value);
    },
    [storedUser(true), token] as const,
  );
  const seen: Seen = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/meta-studio')) seen.push({ url: request.url(), headers: request.headers() });
  });
  return seen;
}

function expectNoForgedHeaders(seen: Seen, token: string) {
  expect(seen.length).toBeGreaterThan(0);
  for (const { url, headers } of seen) {
    expect(Object.keys(headers).filter((name) => FORGED.includes(name) || name.startsWith('x-studio-')), url).toEqual([]);
    expect(headers.authorization, url).toBe(`Bearer ${token}`);
  }
}

async function shots(page: Page, name: string) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, `${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= 390);
  await page.screenshot({ path: path.join(shotDir, `${name}-390.png`), fullPage: false });
  await page.setViewportSize({ width: 1440, height: 900 });
}


for (const [route, name, text] of SCREENS) {
  test.describe(name, () => {
    test('main flow', async ({ page }) => {
      const token = 'studio-staff:ops-a';
      const seen = await signIn(page, token);
      await page.goto(route);
      await expect(page.getByRole('cell', { name: text, exact: true }).first()).toBeVisible();
      await expect(page.locator('p.error')).toHaveCount(0);
      await shots(page, `${name}-main`);
      expectNoForgedHeaders(seen, token);
    });

    test('no permission: server refuses even when the browser claims caps', async ({ page }) => {
      const token = 'studio-staff:no-access';
      const seen = await signIn(page, token);
      const statuses: number[] = [];
      page.on('response', (response) => {
        if (response.url().includes('/api/v1/meta-studio')) statuses.push(response.status());
      });
      await page.goto(route);
      await expect(page.getByText(FORBIDDEN_TEXT).first()).toBeVisible();
      await expect(page.getByRole('cell', { name: text, exact: true })).toHaveCount(0);
      expect(statuses.length).toBeGreaterThan(0);
      expect(statuses.every((status) => status === 403)).toBe(true);
      await shots(page, `${name}-forbidden`);
      expectNoForgedHeaders(seen, token);
    });

    test('not logged in: unknown or expired session gets 401 and no data', async ({ page }) => {
      const token = 'studio-staff:expired';
      const seen = await signIn(page, token);
      await page.goto(route);
      await expect(page.getByText(SESSION_TEXT).first()).toBeVisible();
      await expect(page.getByRole('cell', { name: text, exact: true })).toHaveCount(0);
      await shots(page, `${name}-logged-out`);
      expectNoForgedHeaders(seen, token);
    });

    test('API error', async ({ page }) => {
      const token = 'studio-staff:ops-a';
      const seen = await signIn(page, token);
      await page.route('**/api/v1/meta-studio/**', (r) =>
        r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"api_error","message":"Lỗi API."}' }),
      );
      await page.goto(route);
      await expect(page.getByText('Lỗi API.').first()).toBeVisible();
      await expect(page.getByRole('cell', { name: text, exact: true })).toHaveCount(0);
      await shots(page, `${name}-api-error`);
      expectNoForgedHeaders(seen, token);
    });
  });
}

test.describe('hub /meta/agent', () => {
  test('main flow lists every GĐ1 screen and calls no studio API', async ({ page }) => {
    const seen = await signIn(page, 'studio-staff:ops-a');
    await page.goto('/meta/agent');
    for (const label of ['Mục tiêu KPI', 'Thông báo Zalo', 'Báo cáo', 'Audit', 'Sức khoẻ tài khoản', 'Mùa vụ và handoff', 'Chất lượng tín hiệu', 'Độ đầy đủ', 'Brand Kit', 'Quyết định SAC']) {
      await expect(page.getByRole('link', { name: label, exact: true })).toBeVisible();
    }
    await shots(page, 'hub-main');
    expect(seen).toEqual([]);
  });

  test('no permission in the session', async ({ page }) => {
    await page.context().addCookies([{ name: 'ptt_ops_auth', value: '1', domain: '127.0.0.1', path: '/' }]);
    await page.addInitScript((user) => {
      sessionStorage.setItem('ptt_ops_user', JSON.stringify(user));
      sessionStorage.setItem('ptt_ops_access_token', 'studio-staff:no-access');
    }, storedUser(false));
    await page.goto('/meta/agent');
    await expect(page.getByText('Thiếu quyền xem Meta Ads Agent.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Mục tiêu KPI' })).toHaveCount(0);
    await shots(page, 'hub-forbidden');
  });

  test('not logged in goes to the login page', async ({ page }) => {
    await page.goto('/meta/agent');
    await expect(page).toHaveURL(/\/login/);
    await shots(page, 'hub-logged-out');
    await page.goto('/meta/agent/kpi');
    await expect(page).toHaveURL(/\/login/);
  });
});
