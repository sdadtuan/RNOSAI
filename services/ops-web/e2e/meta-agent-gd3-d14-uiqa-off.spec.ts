import { expect, test } from '@playwright/test';
import { SCREENS, expectSafeScreen, openScreen, record, shots } from './meta-agent-gd3-d14.helpers';

/**
 * GĐ3 D14 UI-QA Ops-Web, cờ trang GĐ3 tắt (NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED=0) và máy chủ trả 404 *_disabled.
 * Không màn nào gọi API GĐ3.
 */
for (const screen of SCREENS.filter((s) => s.key !== 'cr-detail')) {
  test(`cờ GĐ3 tắt ${screen.key} 1440/390: "Tính năng đang tắt", không gọi API GĐ3`, async ({ page }) => {
    const { mock, clean } = await openScreen(page, screen, 'admin_tenant', { flagOff: true });
    if (screen.key === 'approvals-cr') {
      await page.getByRole('tab', { name: 'CR ads R3/R4' }).click();
      await expect(page.getByTestId('maa-cr-empty')).toBeVisible();
      await expect(page.getByTestId('maa-not-executed')).toContainText('Đề xuất, chưa thực thi');
      await expect(page.getByTestId('maa-not-executed')).toContainText('Agent chỉ đề xuất.');
    } else {
      await expect(page.getByTestId('maa-feature-off')).toBeVisible();
      await expect(page.getByTestId('maa-feature-off')).toContainText('Tính năng đang tắt');
    }
    await page.waitForTimeout(500);
    expect(mock.calls, 'lời gọi API GĐ3').toEqual([]);
    await expectSafeScreen(page);
    const files = await shots(page, `d14-${screen.key}-flag-off`);
    expect(clean(), 'console').toEqual([]);
    record({ screen: screen.key, state: 'cờ GĐ3 tắt', ...files, result: 'đạt' });
  });
}

test('menu: mục GĐ3 ẩn khi cờ tắt', async ({ page }) => {
  await openScreen(page, SCREENS[0], 'admin_tenant', { flagOff: true });
  await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
  await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Hàng duyệt' }).first()).toBeVisible();
  for (const label of ['Policy & tự chủ', 'An toàn GĐ3']) {
    await expect(page.locator('.ops-nav-drawer-link', { hasText: label })).toHaveCount(0);
  }
});
