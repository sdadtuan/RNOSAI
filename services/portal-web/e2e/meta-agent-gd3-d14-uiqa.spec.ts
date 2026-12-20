import { expect, test } from '@playwright/test';
import { ROUTE, expectSafe, record, setup, shots } from './meta-agent-gd3-d14.helpers';

/**
 * GĐ3 D14 UI-QA portal, cờ tóm tắt portal + cờ GĐ3 bật: mục "Thay đổi đã thực hiện" ở 1440 và 390.
 * Trạng thái: luồng chính, tenant tắt portal (200 ok:false portal_summary_not_enabled), chưa đăng nhập.
 */
test('luồng chính 1440/390: chỉ cột an toàn, chữ cho khách, không gửi danh tính, console sạch', async ({ page }) => {
  const s = await setup(page, 'ready');
  await page.goto(ROUTE);
  const changes = page.getByTestId('portal-agent-changes');
  await expect(changes).toContainText('Tăng ngân sách chiến dịch: 5.000.000 → 5.500.000 VND');
  await expect(changes).toContainText('Đang theo dõi kết quả');
  await expect(changes).toContainText('Tạm dừng nhóm quảng cáo');
  await expect(changes).toContainText('(hoàn tác thay đổi trước)');
  await expect(changes).toContainText('tự động trong phạm vi và mức tự chủ đã được duyệt trước');
  await expect(page.getByTestId('portal-agent-summary-note')).toContainText('tự động trong phạm vi và mức tự chủ đã được duyệt trước');
  await expect(page.locator('body')).not.toContainText('agent chỉ đề xuất');
  await expectSafe(page);
  expect([...new Set(s.calls.map((c) => c.path))].sort()).toEqual(['/api/v1/portal/meta/agent-summary', '/api/v1/portal/meta/changes']);
  expect(s.calls.every((c) => c.query === '' && c.forged.length === 0)).toBe(true);
  record({ page: ROUTE, state: 'luồng chính (GĐ3 bật)', ...(await shots(page, 'd14-portal-changes')), result: 'đạt' });
  expect(s.clean()).toEqual([]);
});

test('tenant tắt portal 1440/390: tóm tắt báo "Chưa mở", mục thay đổi ẩn hẳn (không lỗi đỏ)', async ({ page }) => {
  const s = await setup(page, 'tenant_off');
  await page.goto(ROUTE);
  await expect(page.getByTestId('portal-agent-summary-off')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('portal-agent-changes')).toHaveCount(0);
  await expect(page.locator('main .error')).toHaveCount(0);
  await expectSafe(page);
  record({ page: ROUTE, state: 'tenant tắt portal', ...(await shots(page, 'd14-portal-tenant-off')), result: 'đạt' });
  expect(s.clean()).toEqual([]);
});

test('chưa đăng nhập 1440/390: chuyển về trang đăng nhập, không gọi API tóm tắt/thay đổi', async ({ page }) => {
  const s = await setup(page, 'ready', { session: false });
  await page.goto(ROUTE);
  await expect(page).toHaveURL(/\/client\/login/);
  await page.waitForTimeout(500);
  expect(s.calls).toEqual([]);
  record({ page: ROUTE, state: 'chưa đăng nhập', ...(await shots(page, 'd14-portal-not-logged-in')), result: 'đạt' });
  expect(s.clean()).toEqual([]);
});
