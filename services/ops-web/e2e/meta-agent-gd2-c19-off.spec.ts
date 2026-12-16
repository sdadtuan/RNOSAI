import { expect, test } from '@playwright/test';
import { login, mockRecommendationApi, shotBoth } from './meta-agent-gd2-c19.helpers';

/**
 * C19_FLAGS=off: cờ hub bật, cờ của hai trang đều tắt.
 * C19_FLAGS=partial: chỉ cờ Đề xuất bật, cờ Hàng duyệt tắt. Mỗi trang có cờ riêng.
 */
const partial = process.env.C19_FLAGS === 'partial';
const PAGES = [
  { route: '/meta/agent/recommendations', name: 'recommendations', off: !partial, flag: 'NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED' },
  { route: '/meta/agent/approvals', name: 'approvals', off: true, flag: 'NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED' },
];

for (const page of PAGES) {
  if (page.off) {
    test(`cờ tắt: ${page.route} báo "Tính năng đang tắt", không gọi API, không có mục menu`, async ({ page: pw }) => {
      await login(pw, 'admin_tenant');
      const calls = await mockRecommendationApi(pw);
      await pw.goto(page.route);
      const box = pw.getByTestId('maa-feature-off');
      await expect(box).toContainText('Tính năng đang tắt');
      await expect(box).toContainText(page.flag);
      expect(calls.lists).toHaveLength(0);
      await expect(pw.getByRole('table')).toHaveCount(0);
      // Chụp trước khi mở menu: ảnh cờ tắt không có ngăn kéo.
      if (!partial) await shotBoth(pw, `${page.name}-flag-off`);
      await pw.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
      await expect(pw.locator('.ops-nav-drawer-link', { hasText: 'Trung tâm agent' })).toBeVisible();
      await expect(pw.locator(`.ops-nav-drawer-link:has-text("${page.name === 'approvals' ? 'Hàng duyệt' : 'Đề xuất & hành động'}")`)).toHaveCount(0);
    });
  } else {
    test(`cờ riêng: ${page.route} vẫn chạy khi trang kia tắt`, async ({ page: pw }) => {
      await login(pw, 'admin_tenant');
      await mockRecommendationApi(pw);
      await pw.goto(page.route);
      await expect(pw.getByRole('table', { name: 'Đề xuất của agent' })).toBeVisible();
      await pw.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
      await expect(pw.locator('.ops-nav-drawer-link', { hasText: 'Đề xuất & hành động' })).toBeVisible();
      await expect(pw.locator('.ops-nav-drawer-link', { hasText: 'Hàng duyệt' })).toHaveCount(0);
    });
  }
}
