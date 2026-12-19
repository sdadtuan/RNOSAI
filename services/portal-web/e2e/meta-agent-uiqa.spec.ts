import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const shotDir = process.env.GD1_SHOT_DIR ?? path.resolve(process.cwd(), '../../docs/qa/gd2-c23/gd1');
const flagsOn = process.env.OPS_UIQA_FLAGS !== '0';
const STUDIO = 'http://127.0.0.1:3000/api/v1/meta-studio';
const FORGED = ['x-tenant-id', 'x-client-id', 'x-actor', 'x-caps', 'x-kind', 'x-empty', 'x-fail'];

async function apiLogin(request: import('@playwright/test').APIRequestContext, email: string): Promise<string> {
  const response = await request.post('http://127.0.0.1:3000/api/v1/portal/auth/login', { data: { email, password: 'studio-test' } });
  expect(response.status()).toBe(200);
  return (await response.json()).access_token as string;
}

function db(sql: string): string {
  return execFileSync(
    'python3',
    ['-c', `import os,psycopg2\nc=psycopg2.connect(os.environ["PTT_META_TENANT_TEST_DATABASE_URL"])\nr=c.cursor(); r.execute("""${sql}""")\nprint(r.fetchone()[0])`],
    { encoding: 'utf8' },
  ).trim();
}

async function login(page: import('@playwright/test').Page, email: string) {
  await page.goto('/client/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu').fill('studio-test');
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await page.waitForURL(/\/client\/(dashboard|kb)/);
}

test('portal kb stays behind login and uses the session client', async ({ page }) => {
  test.skip(!flagsOn, 'off run');
  const sw404: string[] = [];
  page.on('requestfailed', (request) => {
    if (request.url().includes('/sw.js')) sw404.push(request.url());
  });
  page.on('response', (response) => {
    if (response.url().includes('/sw.js') && response.status() === 404) sw404.push(response.url());
  });
  const studioHeaders: Record<string, string>[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/meta-studio')) studioHeaders.push(request.headers());
  });
  await page.goto('/client/kb');
  await expect(page).toHaveURL(/\/client\/login/);
  await page.goto('/client/login');
  const loginSw = sw404.length;
  await login(page, 'client-a1@example.test');
  await page.goto('/client/kb?client=client-b1');
  await expect(page.getByRole('heading', { name: 'Nguồn kiến thức' })).toBeVisible();
  const expand = page.getByRole('button', { name: 'Mở rộng menu' });
  if (await expand.count()) await expand.click();
  await expect(page.getByRole('button', { name: 'KB' })).toBeVisible();
  await expect(page.getByText('Bảng giá')).toBeVisible();
  await expect(page.getByText('Nguồn A2')).toHaveCount(0);
  await expect(page.getByText('Nguồn B')).toHaveCount(0);
  const collapse = page.getByRole('button', { name: 'Thu gọn menu' });
  if (await collapse.count()) await collapse.click();
  await page.getByRole('main').getByRole('button', { name: 'Duyệt', exact: true }).click();
  await page.reload();
  await expect(page.getByText('đã duyệt')).toBeVisible();
  expect(db("SELECT status FROM meta_studio_items WHERE screen='portal-kb' AND client_id='a1c10000-0000-4000-8000-0000000000a1' AND title='Bảng giá'")).toBe('đã duyệt');
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-data-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole('cell', { name: 'Bảng giá' })).toBeVisible();
  const drawer = await page.locator('.portal-sidebar').evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { right: box.right, width: box.width };
  });
  expect(drawer.right).toBeLessThanOrEqual(1);
  await page.waitForFunction(() => document.documentElement.scrollWidth <= 390);
  const closedScroll = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(closedScroll).toBeLessThanOrEqual(390);
  await expect(page.getByRole('cell', { name: 'Bảng giá' })).toBeVisible();
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-data-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: 'Mở rộng menu' }).click();
  await page.waitForFunction(() => {
    const node = document.querySelector('.portal-sidebar');
    if (!node) return false;
    const box = node.getBoundingClientRect();
    return box.left >= 0 && getComputedStyle(node).visibility === 'visible';
  });
  const open = await page.locator('.portal-sidebar').evaluate((node) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return { left: box.left, visibility: style.visibility };
  });
  expect(open.left).toBeGreaterThanOrEqual(0);
  expect(open.visibility).toBe('visible');
  await expect(page.getByRole('button', { name: 'KB' })).toBeVisible();
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-drawer-open-mobile.png'), fullPage: true });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const node = document.querySelector('.portal-sidebar');
    return !!node && node.getBoundingClientRect().right <= 1;
  });
  const closed = await page.locator('.portal-sidebar').evaluate((node) => node.getBoundingClientRect().right);
  expect(closed).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: 'Mở rộng menu' }).click();
  await page.getByRole('button', { name: 'KB' }).click();
  await expect(page.getByRole('heading', { name: 'Nguồn kiến thức' })).toBeVisible();
  if (sw404.length > loginSw) {
    expect(loginSw).toBeGreaterThan(0);
  }
  expect(studioHeaders.length).toBeGreaterThan(0);
  for (const headers of studioHeaders) {
    expect(Object.keys(headers).filter((name) => FORGED.includes(name))).toEqual([]);
    expect(headers.authorization).toMatch(/^Bearer studio\./);
  }
});

test('portal kb API follows the portal session, not forged headers', async ({ request }) => {
  test.skip(!flagsOn, 'off run');
  const anonymous = await request.get(`${STUDIO}/portal-kb`, { headers: { 'X-Tenant-Id': 'tenant-a', 'X-Client-Id': 'client-a2', 'X-Kind': 'client' } });
  expect(anonymous.status()).toBe(401);
  expect((await anonymous.json()).rows).toBeUndefined();
  const tokenB = await apiLogin(request, 'client-b1@example.test');
  const forged = await request.get(`${STUDIO}/portal-kb`, {
    headers: { Authorization: `Bearer ${tokenB}`, 'X-Tenant-Id': 'tenant-a', 'X-Client-Id': 'client-a1', 'X-Caps': 'kb_source:approve' },
  });
  expect(forged.status()).toBe(200);
  const sources = ((await forged.json()).rows as { source?: string }[]).map((row) => row.source);
  expect(sources).not.toContain('Bảng giá');
  expect(sources).not.toContain('Nguồn A2');
  const tokenA2 = await apiLogin(request, 'client-a2@example.test');
  const a2 = await request.get(`${STUDIO}/portal-kb`, { headers: { Authorization: `Bearer ${tokenA2}`, 'X-Client-Id': 'client-a1' } });
  const a2Sources = ((await a2.json()).rows as { source?: string }[]).map((row) => row.source);
  expect(a2Sources).toContain('Nguồn A2');
  expect(a2Sources).not.toContain('Bảng giá');
  const staffOnPortal = await request.get(`${STUDIO}/portal-kb`, { headers: { Authorization: 'Bearer studio-staff:ops-a' } });
  expect(staffOnPortal.status()).toBe(401);
  const portalOnStaff = await request.get(`${STUDIO}/kpi`, { headers: { Authorization: `Bearer ${tokenA2}` } });
  expect(portalOnStaff.status()).toBe(403);
});

test('portal flag off has no kb menu', async ({ page }) => {
  test.skip(flagsOn, 'on run');
  await login(page, 'client-a1@example.test');
  await page.goto('/client/kb');
  await expect(page.getByText('Nguồn kiến thức đang tắt.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'KB' })).toHaveCount(0);
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-flag-off-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-flag-off-mobile.png'), fullPage: true });
});
