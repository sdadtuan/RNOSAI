import { expect, test } from '@playwright/test';
import { login, mockInsightsApi, shotBoth } from './meta-agent-gd2-c21.helpers';

const ROUTES: Array<[string, string]> = [
  ['trust', '/meta/agent/trust'],
  ['shadow', '/meta/agent/shadow'],
  ['backtest', '/meta/agent/backtest'],
  ['agent-health', '/meta/agent/agent-health'],
  ['chat', '/meta/agent/chat'],
  ['memory', '/meta/agent/memory'],
  ['report-client', '/meta/agent/reports/client'],
  ['dashboard', '/meta/agent/dashboard'],
];

/** Lượt C21_FLAGS=off: mọi cờ giao diện C21 tắt. Trang báo "Tính năng đang tắt", không gọi API, menu không có mục C21. */
test('cờ giao diện C21 tắt: không gọi API, không có mục menu, không có thẻ GĐ2', async ({ page }) => {
  await login(page, 'admin_tenant');
  const calls = await mockInsightsApi(page);
  for (const [name, route] of ROUTES) {
    await page.goto(route);
    await expect(page.getByTestId('maa-feature-off')).toBeVisible();
    if (name === 'trust' || name === 'chat') await shotBoth(page, `${name}-ui-flag-off`);
    if (name === 'dashboard') await shotBoth(page, 'dashboard-ui-flag-off', 'gd2-c22');
  }
  await page.goto('/meta/agent');
  await expect(page.getByTestId('maa-gd2-card')).toHaveCount(0);
  await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
  await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Trung tâm agent' })).toBeVisible();
  for (const label of ['Trust Score', 'Shadow', 'Backtest', 'Sức khoẻ agent', 'Chat với agent', 'Bộ nhớ khách', 'Báo cáo khách', 'Dashboard agent']) {
    await expect(page.locator('.ops-nav-drawer-link', { hasText: label })).toHaveCount(0);
  }
  expect(calls.requests).toEqual([]);
});
