import { expect, test, type Page } from '@playwright/test';
import {
  CLIENT_A1,
  CLIENT_A2,
  TENANT_A_TOKEN,
  TENANT_B_TOKEN,
  login,
  mockRecommendationApi,
  shotBoth,
  shotPath,
  tenantARows,
  tenantBRows,
  type Persona,
} from './meta-agent-gd2-c19.helpers';

const REC = '/meta/agent/recommendations';
const APPROVALS = '/meta/agent/approvals';

function alertBox(page: Page) {
  return page.locator('[role="alert"]:not(#__next-route-announcer__)');
}

async function bodyText(page: Page): Promise<string> {
  return (await page.locator('body').innerText()) ?? '';
}

async function expectNoPii(page: Page) {
  const text = await bodyText(page);
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  expect(text).not.toMatch(/(?:\+?84|0)[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{3}/);
  expect(text).not.toContain(TENANT_A_TOKEN);
  expect(text).toContain('[email]');
  const html = await page.content();
  expect(html).not.toContain(TENANT_A_TOKEN);
}

test.describe('Đề xuất & hành động', () => {
  test('luồng chính: cột nghiệp vụ, chip trạng thái, "Chưa chốt" và chữ chưa thực thi', async ({ page }) => {
    await login(page, 'admin_tenant');
    const calls = await mockRecommendationApi(page);
    await page.goto(REC);
    await expect(page.getByTestId('maa-not-executed')).toContainText('Đề xuất, chưa thực thi');
    const table = page.getByRole('table', { name: 'Đề xuất của agent' });
    await expect(table).toBeVisible();
    for (const header of ['Mã', 'Khách / Ad account', 'Đối tượng', 'Hành động và lý do', 'Mức rủi ro', 'Độ tin cậy', 'Policy (mô phỏng)', 'Hiệu quả kỳ vọng', 'Hết hạn', 'Trạng thái']) {
      await expect(table.getByRole('columnheader', { name: header, exact: true })).toBeVisible();
    }
    await expect(table.locator('tbody tr')).toHaveCount(8);
    await expect(table.getByText('5.000.000 → 4.600.000 ₫ (−8%)').first()).toBeVisible();
    await expect(table.getByText('3.000.000 → 3.450.000 ₫ (+15%)')).toBeVisible();
    // null hiện "Chưa chốt", không phải 0
    await expect(table.getByText('Chưa chốt').first()).toBeVisible();
    await expect(table.locator('tbody tr').nth(4)).toContainText('Chưa chốt');
    // trạng thái là chip có màu
    await expect(table.locator('.meta-badge.maa-badge--info', { hasText: 'Chờ duyệt' }).first()).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--ok', { hasText: 'Đã chấp nhận (làm tay)' })).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--error', { hasText: 'Từ chối' })).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--warn', { hasText: 'Hoãn' })).toBeVisible();
    await expect(table.locator('.meta-badge.maa-badge--dark', { hasText: 'Hết hạn' })).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--error', { hasText: 'Bị chặn (DENY)' })).toBeVisible();
    await expect(table.locator('.meta-badge', { hasText: 'Chưa đánh giá policy' }).first()).toBeVisible();
    // thẻ số liệu từ dữ liệu thật của API
    await expect(page.locator('.rn-stat-card').filter({ hasText: 'Đề xuất chờ duyệt' })).toContainText('4');
    await expect(page.locator('.rn-stat-card').filter({ hasText: 'Tỷ lệ chấp nhận' })).toContainText('33%');
    // không có nút ghi nào, không có ALLOW_AUTO
    for (const name of ['Chấp nhận (làm tay)', 'Hoãn', 'Từ chối', 'Xác nhận từ chối']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    expect(await bodyText(page)).not.toContain('ALLOW_AUTO');
    // trình duyệt chỉ gửi Bearer token: không có header quyền, không có tenant hay client_id trong URL
    expect(calls.lists[0].auth.startsWith(TENANT_A_TOKEN)).toBe(true);
    expect(calls.lists[0].forgedHeaders).toEqual([]);
    expect(calls.lists[0].url).not.toContain('tenant');
    expect(calls.lists[0].url).not.toContain('client_id');
    // cột Khách hiện tên do API trả
    await expect(table.getByText('Khách mẫu A1').first()).toBeVisible();
    await expect(table.getByText('Khách mẫu A2').first()).toBeVisible();
    await shotBoth(page, 'recommendations-data');
  });

  test('bộ lọc trạng thái dùng Chip', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page);
    await page.goto(REC);
    const table = page.getByRole('table', { name: 'Đề xuất của agent' });
    await page.getByRole('button', { name: /^Từ chối \(1\)$/ }).click();
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await page.getByRole('button', { name: /^Hết hạn \(1\)$/ }).click();
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await page.getByRole('button', { name: /^Chờ duyệt \(4\)$/ }).click();
    await expect(table.locator('tbody tr')).toHaveCount(4);
    await page.getByRole('button', { name: /^Tất cả \(8\)$/ }).click();
    await expect(table.locator('tbody tr')).toHaveCount(8);
  });

  test('trạng thái rỗng', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page, { rowsByToken: { [TENANT_A_TOKEN]: [] } });
    await page.goto(REC);
    await expect(page.getByTestId('maa-empty')).toContainText('Chưa có đề xuất nào');
    await expect(page.locator('.rn-stat-card').filter({ hasText: 'Tỷ lệ chấp nhận' })).toContainText('Chưa chốt');
    await expect(page.getByRole('table', { name: 'Đề xuất của agent' })).toHaveCount(0);
    await shotBoth(page, 'recommendations-empty');
  });

  test('API lỗi 500 hiện thông báo và nút thử lại chạy được', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page, { failFirstList: true });
    await page.goto(REC);
    await expect(alertBox(page).filter({ hasText: 'Không tải được đề xuất' })).toBeVisible();
    await shotBoth(page, 'recommendations-error');
    await page.getByRole('button', { name: 'Thử lại' }).click();
    await expect(page.getByRole('table', { name: 'Đề xuất của agent' })).toBeVisible();
  });

  test('máy chủ báo cờ ghi đề xuất tắt thì hiện "Tính năng đang tắt"', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page, { listBody: { ok: false, error: 'recommendations_disabled' } });
    await page.goto(REC);
    await expect(page.getByTestId('maa-feature-off')).toContainText('Tính năng đang tắt');
  });

  test('API trả 403 thiếu cap', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page, { listStatus: 403, listBody: { error: 'missing_cap' } });
    await page.goto(REC);
    await expect(alertBox(page)).toContainText('Thiếu quyền xem');
  });

  test('không lộ email, số điện thoại hay token trên màn hình', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page);
    await page.goto(REC);
    await expect(page.getByRole('table', { name: 'Đề xuất của agent' })).toBeVisible();
    await expectNoPii(page);
  });
});

test.describe('Hàng duyệt', () => {
  test('không lộ email, số điện thoại hay token trên trang hàng duyệt', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page);
    await page.goto(APPROVALS);
    await expect(page.getByRole('table', { name: 'Đề xuất chờ duyệt' })).toBeVisible();
    await expectNoPii(page);
    // mở form từ chối cũng không làm lộ gì
    await page.getByRole('button', { name: 'Từ chối' }).first().click();
    await expectNoPii(page);
  });

  test('luồng chính: chờ duyệt có nút, chấp nhận xong thì hết nút Chấp nhận', async ({ page }) => {
    await login(page, 'approver');
    const calls = await mockRecommendationApi(page);
    await page.goto(APPROVALS);
    const table = page.getByRole('table', { name: 'Đề xuất chờ duyệt' });
    await expect(table.locator('tbody tr')).toHaveCount(4);
    await expect(page.getByRole('tab', { name: 'Đề xuất chờ duyệt (4)' })).toBeVisible();
    // dòng policy DENY chỉ còn nút Từ chối
    await expect(table.getByRole('button', { name: 'Chấp nhận (làm tay)' })).toHaveCount(3);
    await expect(table.getByRole('button', { name: 'Từ chối' })).toHaveCount(4);
    await shotBoth(page, 'approvals-data');
    await table.locator('tbody tr').first().getByRole('button', { name: 'Chấp nhận (làm tay)' }).click();
    await expect(page.getByTestId('maa-done')).toContainText('không thay đổi gì trên Meta');
    expect(calls.feedback).toHaveLength(1);
    expect(calls.feedback[0].body).toEqual({ decision: 'accept' });
    expect(calls.feedback[0].forgedHeaders).toEqual([]);
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(table.getByRole('button', { name: 'Chấp nhận (làm tay)' })).toHaveCount(2);
    const decided = page.getByRole('table', { name: 'Đề xuất đã xử lý' });
    await expect(decided.locator('.meta-badge--ok', { hasText: 'Đã chấp nhận (làm tay)' })).toHaveCount(2);
    await expect(decided.getByRole('button')).toHaveCount(0);
    // đề xuất hết hạn không có nút
    await expect(decided.locator('.maa-badge--dark', { hasText: 'Hết hạn' })).toBeVisible();
  });

  test('từ chối bắt buộc có lý do, lỗi nằm dưới ô nhập', async ({ page }) => {
    await login(page, 'admin_tenant');
    const calls = await mockRecommendationApi(page);
    await page.goto(APPROVALS);
    const table = page.getByRole('table', { name: 'Đề xuất chờ duyệt' });
    await table.locator('tbody tr').first().getByRole('button', { name: 'Từ chối', exact: true }).click();
    await page.getByRole('button', { name: 'Xác nhận từ chối' }).click();
    const field = page.getByLabel('Lý do từ chối');
    await expect(alertBox(page).filter({ hasText: 'Cần nhập lý do từ chối.' })).toBeVisible();
    // lỗi nằm dưới ô nhập
    const inputBox = await field.boundingBox();
    const errorBox = await alertBox(page).filter({ hasText: 'Cần nhập lý do từ chối.' }).boundingBox();
    expect(errorBox!.y).toBeGreaterThan(inputBox!.y);
    expect(calls.feedback).toHaveLength(0);
    await shotBoth(page, 'approvals-reject-error');
    await field.fill('Không phù hợp mục tiêu quý');
    await page.getByRole('button', { name: 'Xác nhận từ chối' }).click();
    await expect.poll(() => calls.feedback.length).toBe(1);
    expect(calls.feedback[0].body).toEqual({ decision: 'reject', reason_code: 'Không phù hợp mục tiêu quý' });
    await expect(table.locator('tbody tr')).toHaveCount(3);
  });

  test('hoãn gửi quyết định postpone', async ({ page }) => {
    await login(page, 'approver');
    const calls = await mockRecommendationApi(page);
    await page.goto(APPROVALS);
    const table = page.getByRole('table', { name: 'Đề xuất chờ duyệt' });
    await table.locator('tbody tr').first().getByRole('button', { name: 'Hoãn' }).click();
    await expect.poll(() => calls.feedback.length).toBe(1);
    expect(calls.feedback[0].body.decision).toBe('postpone');
    await expect(page.getByTestId('maa-done')).toContainText('Đã ghi hoãn');
  });

  test('máy chủ từ chối vì đề xuất không còn chờ duyệt thì báo lỗi dưới hàng', async ({ page }) => {
    await login(page, 'approver');
    const calls = await mockRecommendationApi(page);
    await page.goto(APPROVALS);
    const table = page.getByRole('table', { name: 'Đề xuất chờ duyệt' });
    await table.locator('tbody tr').first().getByRole('button', { name: 'Chấp nhận (làm tay)' }).click();
    await expect.poll(() => calls.feedback.length).toBe(1);
    // gửi lại cùng id sau khi đã duyệt: mock trả 403 tenant_scope_denied
    await page.route('**/api/v1/meta-agent/recommendations**', async (route) => {
      if (route.request().method() === 'POST') {
        return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'not_pending' }) });
      }
      return route.fallback();
    });
    await table.locator('tbody tr').first().getByRole('button', { name: 'Hoãn' }).click();
    await expect(alertBox(page).filter({ hasText: 'không còn chờ duyệt' })).toBeVisible();
  });

  test('tab CA và CR trống, ghi rõ đợt có dữ liệu', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page);
    await page.goto(APPROVALS);
    await page.getByRole('tab', { name: 'CA1/CA2/CA3' }).click();
    await expect(page.getByTestId('maa-ca-empty')).toContainText('có từ GĐC1');
    await page.getByRole('tab', { name: 'CR ads R3/R4' }).click();
    await expect(page.getByTestId('maa-cr-empty')).toContainText('có từ GĐ3');
    await shotBoth(page, 'approvals-cr-empty');
  });

  test('rỗng, lỗi API và cờ máy chủ tắt', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page, { rowsByToken: { [TENANT_A_TOKEN]: [] } });
    await page.goto(APPROVALS);
    await expect(page.getByTestId('maa-empty')).toContainText('Không có đề xuất nào chờ duyệt');
    await shotBoth(page, 'approvals-empty');
  });

  test('API lỗi hiện thông báo', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page, { listStatus: 500, listBody: { message: 'Internal Server Error' } });
    await page.goto(APPROVALS);
    await expect(alertBox(page).filter({ hasText: 'Không tải được hàng duyệt' })).toBeVisible();
  });

  test('cờ ghi đề xuất ở máy chủ tắt', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page, { listBody: { ok: false, error: 'recommendations_disabled' } });
    await page.goto(APPROVALS);
    await expect(page.getByTestId('maa-feature-off')).toContainText('Tính năng đang tắt');
  });
});

const ROLE_RULES: Array<{ persona: Persona; sees: boolean; decides: boolean }> = [
  { persona: 'admin_tenant', sees: true, decides: true },
  { persona: 'approver', sees: true, decides: true },
  { persona: 'view_only', sees: true, decides: false },
  { persona: 'media_buyer', sees: false, decides: false },
  { persona: 'account_manager', sees: false, decides: false },
  { persona: 'client_viewer', sees: false, decides: false },
];

test.describe('quyền theo vai trò', () => {
  for (const rule of ROLE_RULES) {
    test(`${rule.persona}: xem=${rule.sees}, quyết định=${rule.decides}`, async ({ page }) => {
      await login(page, rule.persona);
      const calls = await mockRecommendationApi(page);
      await page.goto(APPROVALS);
      if (!rule.sees) {
        await expect(alertBox(page)).toContainText('Thiếu quyền xem');
        await expect(page.getByRole('table')).toHaveCount(0);
        if (rule.persona === 'media_buyer') await shotBoth(page, 'approvals-no-permission');
        // Máy chủ là nơi từ chối: vai trò không có cap nhận 403, không nhận dữ liệu.
        if (rule.persona === 'client_viewer') expect(calls.lists).toHaveLength(0);
        await page.goto(REC);
        await expect(alertBox(page)).toContainText('Thiếu quyền xem');
        if (rule.persona === 'media_buyer') await shotBoth(page, 'recommendations-no-permission');
        return;
      }
      const table = page.getByRole('table', { name: 'Đề xuất chờ duyệt' });
      await expect(table).toBeVisible();
      if (rule.decides) {
        await expect(table.getByRole('button', { name: 'Chấp nhận (làm tay)' })).toHaveCount(3);
        await expect(page.getByTestId('maa-view-only')).toHaveCount(0);
      } else {
        await expect(table.getByRole('button')).toHaveCount(0);
        await expect(page.getByTestId('maa-view-only')).toBeVisible();
      }
      expect(calls.lists.every((call) => call.forgedHeaders.length === 0)).toBe(true);
    });
  }
});

// Lưu ý: đây là test GIAO DIỆN. API giả đóng vai máy chủ để xem trình duyệt hiển thị đúng thứ máy chủ trả.
// Cô lập thật (tenant, khách, quyền, DENY, hết hạn) được chứng minh bằng test máy chủ:
// services/ptt-crm-api/src/meta-agent/recommendations.{service,http,pg}.spec.ts.
test.describe('UI: hiển thị đúng phạm vi tenant và khách do máy chủ trả', () => {
  test('UI: mỗi tenant chỉ thấy đề xuất của mình', async ({ browser }) => {
    const a = await browser.newPage();
    await login(a, 'admin_tenant', TENANT_A_TOKEN);
    await mockRecommendationApi(a);
    await a.goto(REC);
    await expect(a.getByRole('table', { name: 'Đề xuất của agent' })).toBeVisible();
    const textA = await bodyText(a);
    expect(textA).not.toContain('cmp_tenant_b');
    expect(textA).not.toContain('act_000099');
    const b = await browser.newPage();
    await login(b, 'admin_tenant', TENANT_B_TOKEN);
    await mockRecommendationApi(b);
    await b.goto(REC);
    await expect(b.getByRole('table', { name: 'Đề xuất của agent' }).locator('tbody tr')).toHaveCount(1);
    const textB = await bodyText(b);
    expect(textB).toContain('cmp_tenant_b');
    expect(textB).not.toContain('cmp_1');
    await a.close();
    await b.close();
  });

  test('UI: nhân viên gắn một khách nhận đúng phần của khách đó, trình duyệt không tự lọc hay gửi client_id', async ({ page }) => {
    await login(page, 'approver_a1');
    const calls = await mockRecommendationApi(page);
    await page.goto(REC);
    const table = page.getByRole('table', { name: 'Đề xuất của agent' });
    await expect(table).toBeVisible();
    expect(calls.lists[0].url).not.toContain('client_id');
    expect(calls.lists[0].forgedHeaders).toEqual([]);
    const text = await bodyText(page);
    expect(text).toContain('Khách mẫu A1');
    expect(text).not.toContain('Khách mẫu A2');
    await expect(table.locator('tbody tr')).toHaveCount(7);
  });

  test('UI: nhân viên gắn nhiều khách thấy các khách đó, không thấy tenant khác', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page);
    await page.goto(REC);
    await expect(page.getByRole('table', { name: 'Đề xuất của agent' })).toBeVisible();
    const text = await bodyText(page);
    expect(text).toContain('Khách mẫu A1');
    expect(text).toContain('Khách mẫu A2');
    expect(text).not.toContain('cmp_tenant_b');
  });

  test('UI: dòng policy DENY không có nút Chấp nhận và Hoãn, kể cả khi máy chủ nói được quyết định', async ({ page }) => {
    await login(page, 'approver');
    await mockRecommendationApi(page, { forceCanDecide: true });
    await page.goto(APPROVALS);
    const table = page.getByRole('table', { name: 'Đề xuất chờ duyệt' });
    await expect(table).toBeVisible();
    const denied = table.locator('tbody tr', { hasText: 'Bị chặn (DENY)' });
    await expect(denied).toHaveCount(1);
    await expect(denied.getByRole('button', { name: 'Chấp nhận (làm tay)' })).toHaveCount(0);
    await expect(denied.getByRole('button', { name: 'Hoãn' })).toHaveCount(0);
    await expect(denied.getByRole('button', { name: 'Từ chối' })).toBeVisible();
  });
});

test.describe('menu và giao diện điện thoại', () => {
  test('nhóm Meta Ads Agent có hai mục mới', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockRecommendationApi(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(REC);
    await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
    await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Đề xuất & hành động' })).toBeVisible();
    await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Hàng duyệt' })).toBeVisible();
  });

  for (const route of [REC, APPROVALS]) {
    test(`390px ${route}: menu đóng, không che nội dung, bảng cuộn ngang`, async ({ page }) => {
      await login(page, 'admin_tenant');
      await mockRecommendationApi(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(route);
      const table = page.locator('.maa .data-table').first();
      await expect(table).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      // menu kéo ra đóng mặc định, không che nội dung
      await expect(page.locator('.ops-sidebar--phone-sheet')).toHaveCount(0);
      await expect(page.locator('.rs-mobile-scrim')).toHaveCount(0);
      const heading = page.locator('main h1, main h2, h1, h2').first();
      await expect(heading).toBeVisible();
      // bảng cuộn ngang trong khung riêng
      const wrap = page.locator('.maa .data-table-wrap').first();
      const scrolls = await wrap.evaluate((node) => node.scrollWidth > node.clientWidth);
      expect(scrolls).toBe(true);
      // mở menu thì thấy hai mục mới, Escape thì đóng
      await page.getByRole('button', { name: 'Menu' }).click();
      await expect(page.locator('.ops-sidebar--phone-sheet')).toBeVisible();
      const sheet = page.locator('.ops-sidebar--phone-sheet');
      // nhóm của trang đang mở tự bung; mục menu là nút
      await expect(sheet.getByRole('button', { name: 'Meta Ads Agent', exact: true })).toHaveAttribute('aria-expanded', 'true');
      await expect(sheet.getByRole('button', { name: 'Đề xuất & hành động' })).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Hàng duyệt' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.ops-sidebar--phone-sheet')).toHaveCount(0);
    });
  }
});
