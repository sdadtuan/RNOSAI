import { expect, test } from '@playwright/test';
import { ROUTE, expectSafe, record, setup, shots } from './meta-agent-gd3-d14.helpers';

/** GĐ3 D14 UI-QA portal, cờ GĐ3 tắt (cờ tóm tắt portal vẫn bật): mục thay đổi không dựng, không gọi /changes. */
test('cờ GĐ3 tắt 1440/390: tóm tắt vẫn hiện, không có mục thay đổi, không gọi API thay đổi', async ({ page }) => {
  const s = await setup(page, 'ready');
  await page.goto(ROUTE);
  await expect(page.getByTestId('portal-agent-summary-counts')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('portal-agent-changes')).toHaveCount(0);
  expect([...new Set(s.calls.map((c) => c.path))]).toEqual(['/api/v1/portal/meta/agent-summary']);
  await expectSafe(page);
  record({ page: ROUTE, state: 'cờ GĐ3 tắt', ...(await shots(page, 'd14-portal-flag-off')), result: 'đạt' });
  expect(s.clean()).toEqual([]);
});
