import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * C23 UI-QA for portal /client/kb: main flow, no permission (viewer), not logged in, API error, at 1440
 * and 390. Only the portal Bearer leaves the browser. Run with playwright.uiqa.config.ts and
 * GD1_MATCH=meta-agent-gd2-c23-uiqa.spec.ts.
 */
const shotDir = process.env.C23_SHOT_DIR ?? path.resolve(process.cwd(), '../../docs/qa/gd2-c23');
const STUDIO = 'http://127.0.0.1:3000/api/v1/meta-studio';
const FORGED = ['x-tenant-id', 'x-client-id', 'x-actor', 'x-caps', 'x-kind', 'x-empty', 'x-fail'];

type Seen = Record<string, string>[];

function watch(page: Page): Seen {
  const seen: Seen = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/meta-studio')) seen.push(request.headers());
  });
  return seen;
}

function expectOnlyBearer(seen: Seen) {
  expect(seen.length).toBeGreaterThan(0);
  for (const headers of seen) {
    expect(Object.keys(headers).filter((name) => FORGED.includes(name) || name.startsWith('x-studio-'))).toEqual([]);
    expect(headers.authorization).toMatch(/^Bearer studio\./);
  }
}

async function login(page: Page, email: string) {
  await page.goto('/client/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu').fill('studio-test');
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await page.waitForURL(/\/client\/(dashboard|kb)/);
}

async function shots(page: Page, name: string) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, `portal-kb-${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= 390);
  await page.screenshot({ path: path.join(shotDir, `portal-kb-${name}-390.png`), fullPage: false });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test('main flow: the client sees only its own sources', async ({ page }) => {
  const seen = watch(page);
  await login(page, 'client-a1@example.test');
  await page.goto('/client/kb');
  await expect(page.getByRole('cell', { name: 'Bảng giá' })).toBeVisible();
  await expect(page.getByText('Nguồn A2')).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: 'Duyệt', exact: true })).toBeVisible();
  await shots(page, 'main');
  expectOnlyBearer(seen);
});

test('no permission: a viewer reads but cannot approve, the server refuses the write', async ({ page, request }) => {
  const seen = watch(page);
  await login(page, 'viewer-a1@example.test');
  await page.goto('/client/kb');
  await expect(page.getByRole('cell', { name: 'Bảng giá' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'Duyệt', exact: true })).toHaveCount(0);
  await shots(page, 'forbidden');
  expectOnlyBearer(seen);
  const token = await page.evaluate(() => {
    for (const store of [sessionStorage, localStorage]) {
      for (let i = 0; i < store.length; i += 1) {
        const value = store.getItem(store.key(i) ?? '') ?? '';
        if (value.startsWith('studio.')) return value;
      }
    }
    return '';
  });
  expect(token).toMatch(/^studio\./);
  const rows = (await (await request.get(`${STUDIO}/portal-kb`, { headers: { Authorization: `Bearer ${token}` } })).json()).rows as { id: string }[];
  const denied = await request.post(`${STUDIO}/portal-kb/${rows[0].id}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Caps': 'kb_source:approve' },
    data: { decision: 'approve' },
  });
  expect(denied.status()).toBe(403);
  expect((await denied.json()).message).toBe('Tài khoản Chỉ xem không được thay đổi dữ liệu.');
});

test('not logged in: kb sends you to the login page and the API answers 401', async ({ page, request }) => {
  await page.goto('/client/kb');
  await expect(page).toHaveURL(/\/client\/login/);
  await shots(page, 'logged-out');
  const anonymous = await request.get(`${STUDIO}/portal-kb`, { headers: { 'X-Client-Id': 'client-a1', 'X-Tenant-Id': 'tenant-a' } });
  expect(anonymous.status()).toBe(401);
  expect((await anonymous.json()).rows).toBeUndefined();
});

test('API error shows a Vietnamese message and no rows', async ({ page }) => {
  const seen = watch(page);
  await login(page, 'client-a1@example.test');
  await page.route('**/api/v1/meta-studio/**', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"api_error","message":"Lỗi API."}' }),
  );
  await page.goto('/client/kb');
  await expect(page.getByText('Lỗi API.')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Bảng giá' })).toHaveCount(0);
  await shots(page, 'api-error');
  expectOnlyBearer(seen);
});
