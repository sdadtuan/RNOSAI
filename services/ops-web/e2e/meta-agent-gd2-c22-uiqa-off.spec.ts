import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { login, mockRecommendationApi } from './meta-agent-gd2-c19.helpers';

const OUT = path.resolve(__dirname, '../../../docs/qa/gd2-c22');
const ROUTES = [
  '/meta/agent/recommendations',
  '/meta/agent/approvals',
  '/meta/agent/settings',
  '/meta/agent/preflight',
  '/meta/agent/trust',
  '/meta/agent/shadow',
  '/meta/agent/backtest',
  '/meta/agent/agent-health',
  '/meta/agent/chat',
  '/meta/agent/memory',
  '/meta/agent/reports/client',
  '/meta/agent/dashboard',
];

/** Lượt C22_FLAGS=off: mọi cờ trang GĐ2 tắt (mặc định). Trang báo "Tính năng đang tắt", không gọi API GĐ2, menu không có mục GĐ2. */
test('mọi cờ trang GĐ2 tắt: "Tính năng đang tắt", không gọi API GĐ2, không mục menu, console sạch', async ({ page }) => {
  const errors: string[] = [];
  const gd2: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('request', (req) => {
    if (/\/api\/v1\/meta-agent\/(recommendations|settings|preflight|audit-full|trust|shadow|backtest|agent-health|chat|memory|reports|dashboard-card)/.test(req.url())) gd2.push(req.url());
  });
  await login(page, 'admin_tenant');
  await mockRecommendationApi(page);
  for (const route of ROUTES) {
    await page.goto(route);
    await expect(page.getByTestId('maa-feature-off')).toBeVisible();
  }
  fs.mkdirSync(OUT, { recursive: true });
  for (const [width, name] of [[1440, 'uiqa-all-flags-off-1440.png'], [390, 'uiqa-all-flags-off-390.png']] as const) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: path.join(OUT, name), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/meta/agent/audit');
  await expect(page.getByRole('heading', { name: 'Audit chiến dịch' })).toBeVisible();
  await expect(page.getByTestId('maa-audit-full')).toHaveCount(0);
  await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
  await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Trung tâm agent' })).toBeVisible();
  for (const label of ['Đề xuất & hành động', 'Hàng duyệt', 'Cài đặt agent', 'Pre-flight', 'Dashboard agent', 'Trust Score', 'Shadow', 'Backtest', 'Sức khoẻ agent', 'Chat với agent', 'Bộ nhớ khách', 'Báo cáo khách']) {
    await expect(page.locator('.ops-nav-drawer-link', { hasText: label })).toHaveCount(0);
  }
  expect(gd2).toEqual([]);
  expect(errors).toEqual([]);
});
