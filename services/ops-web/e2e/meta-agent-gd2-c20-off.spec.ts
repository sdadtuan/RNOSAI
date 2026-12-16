import { expect, test } from '@playwright/test';
import { login, mockConsoleApi, shotBoth } from './meta-agent-gd2-c20.helpers';

/**
 * C20_FLAGS=off: cờ hub bật, cờ của ba trang đều tắt.
 * C20_FLAGS=partial: chỉ cờ Cài đặt bật; Pre-flight và Luật AUD đầy đủ tắt. Mỗi trang có cờ riêng.
 */
const partial = process.env.C20_FLAGS === 'partial';
const PAGES = [
  { route: '/meta/agent/settings', name: 'settings', off: !partial, flag: 'NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED', menu: 'Cài đặt agent' },
  { route: '/meta/agent/preflight', name: 'preflight', off: true, flag: 'NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED', menu: 'Pre-flight' },
];

for (const item of PAGES) {
  if (item.off) {
    test(`cờ tắt: ${item.route} báo "Tính năng đang tắt", không gọi API, không có mục menu`, async ({ page }) => {
      await login(page, 'admin_tenant');
      const calls = await mockConsoleApi(page);
      await page.goto(item.route);
      const box = page.getByTestId('maa-feature-off');
      await expect(box).toContainText('Tính năng đang tắt');
      await expect(box).toContainText(item.flag);
      expect(calls.requests).toHaveLength(0);
      await expect(page.getByRole('table')).toHaveCount(0);
      await expect(page.getByRole('tab')).toHaveCount(0);
      if (!partial) await shotBoth(page, `${item.name}-flag-off`);
      await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
      await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Trung tâm agent' })).toBeVisible();
      await expect(page.locator(`.ops-nav-drawer-link:has-text("${item.menu}")`)).toHaveCount(0);
    });
  } else {
    test(`cờ riêng: ${item.route} vẫn chạy khi trang kia tắt`, async ({ page }) => {
      await login(page, 'admin_tenant');
      await mockConsoleApi(page);
      await page.goto(item.route);
      await expect(page.getByRole('table', { name: 'Mức tự chủ' })).toBeVisible();
      await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
      await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Cài đặt agent' })).toBeVisible();
      await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Pre-flight' })).toHaveCount(0);
    });
  }
}

test('cờ Luật AUD đầy đủ tắt: trang Audit GĐ1 không có khối mới và không gọi audit-full', async ({ page }) => {
  await login(page, 'admin_tenant');
  const calls = await mockConsoleApi(page);
  await page.goto('/meta/agent/audit');
  await expect(page.getByRole('heading', { name: 'Audit chiến dịch' })).toBeVisible();
  await expect(page.getByTestId('maa-audit-full')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Tải PDF' })).toHaveCount(0);
  expect(calls.requests.filter((r) => r.path.startsWith('/audit-full'))).toHaveLength(0);
});
