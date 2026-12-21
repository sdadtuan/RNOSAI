import { expect, test } from '@playwright/test';
import { login } from './meta-agent-gd2-c19.helpers';
import { SCREENS, expectNoForgedIdentity, expectSafeScreen, mockGd3Api, openScreen, record, shots, watch } from './meta-agent-gd3-d14.helpers';

/**
 * GĐ3 D14 UI-QA Ops-Web, cờ GĐ3 bật: tab CR + chi tiết CR, Policy & tự chủ, An toàn GĐ3 ở 1440 và 390.
 * Trạng thái: luồng chính, không quyền (máy chủ trả 403), chưa đăng nhập. API giả bằng page.route.
 */
for (const screen of SCREENS) {
  test.describe(`GĐ3 D14 ${screen.key}`, () => {
    test('luồng chính 1440/390: dữ liệu hiện đủ, không lộ token, không header danh tính, console sạch', async ({ page }) => {
      const { mock, clean } = await openScreen(page, screen);
      await screen.open(page);
      await screen.ready(page);
      await page.waitForTimeout(400);
      await expectSafeScreen(page);
      if (screen.key === 'cr-detail') {
        await expect(page.getByTestId('gd3-signatures')).toContainText('approver');
        await expect(page.getByTestId('gd3-signatures')).toContainText('<script>window.__pwned=1</script>');
        expect(await page.locator('[data-testid="gd3-signatures"] script, [data-testid="gd3-signatures"] img').count(), 'injection thành phần tử').toBe(0);
        expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned), 'injection chạy được').toBeUndefined();
        await expect(page.getByTestId('gd3-missing')).toContainText('admin_tenant hoặc approver');
        await expect(page.getByTestId('gd3-cr-buttons').getByRole('button', { name: 'Duyệt', exact: true })).toBeVisible();
        await expect(page.getByTestId('gd3-cr-detail')).toContainText('5.000.000 → 6.100.000 VND');
        await expect(page.getByTestId('maa-not-executed')).toContainText('Đề xuất và CR quảng cáo');
        await expect(page.getByTestId('maa-not-executed')).not.toContainText('Agent chỉ đề xuất');
      }
      if (screen.key === 'autonomy') {
        await expect(page.getByTestId('gd3-gate').first()).toContainText('Chưa đủ');
        await expect(page.getByTestId('gd3-ledger')).toContainText('breaker:CB-05');
      }
      if (screen.key === 'safety') {
        await expect(page.getByTestId('gd3-k0')).toContainText('đang tắt');
        await expect(page.getByTestId('gd3-k0').getByRole('button')).toHaveCount(0);
        await expect(page.getByTestId('gd3-tokens')).toContainText('Không rõ — chặn ghi');
        await expect(page.getByTestId('gd3-decrypt')).toContainText('gateway.decrypt');
      }
      expectNoForgedIdentity(mock);
      const files = await shots(page, `d14-${screen.key}`);
      expect(clean(), 'console').toEqual([]);
      record({ screen: screen.key, state: 'luồng chính', ...files, result: 'đạt' });
    });

    test('không quyền 1440/390: máy chủ trả 403, trang báo thiếu quyền và không có dữ liệu GĐ3', async ({ page }) => {
      const { clean } = await openScreen(page, screen, 'view_only');
      if (screen.key === 'cr-detail') {
        await page.getByRole('tab', { name: 'CR ads R3/R4' }).click();
      } else {
        await screen.open(page);
      }
      await expect(page.getByTestId('maa-forbidden').first()).toBeVisible();
      await expect(page.getByTestId('maa-forbidden').first()).toContainText('Vai trò của bạn không được xem mục này.');
      const text = await page.locator('body').innerText();
      expect(text).not.toMatch(/cmp_1001|CB-05|Tài khoản mẫu A1/);
      await expectSafeScreen(page);
      const files = await shots(page, `d14-${screen.key}-no-permission`);
      expect(clean([403]), 'console').toEqual([]);
      record({ screen: screen.key, state: 'không quyền (403 role_forbidden)', ...files, result: 'đạt' });
    });

    test('chưa đăng nhập: chuyển về /login, không gọi API GĐ3', async ({ page }) => {
      const mock = await mockGd3Api(page);
      const clean = watch(page);
      await page.goto(screen.route);
      await expect(page).toHaveURL(/\/login\?next=/);
      await page.waitForTimeout(400);
      expect(mock.calls).toEqual([]);
      if (screen.key === 'approvals-cr') {
        const files = await shots(page, 'd14-not-logged-in');
        record({ screen: 'mọi màn GĐ3', state: 'chưa đăng nhập (về /login)', ...files, result: 'đạt' });
      }
      expect(clean(), 'console').toEqual([]);
    });
  });
}

test('chi tiết CR: đếm ngược trễ thực thi / hoàn tác nhanh, banner C6 và chỉ dẫn sau 24h (A5)', async ({ page }) => {
  const detail = SCREENS.find((s) => s.key === 'cr-detail')!;
  const { clean } = await openScreen(page, detail, 'approver');
  await page.getByRole('tab', { name: 'CR ads R3/R4' }).click();
  const rows = page.getByRole('table', { name: 'Danh sách CR' }).getByRole('button', { name: 'Xem' });
  await rows.nth(1).click();
  await expect(page.getByTestId('gd3-delay')).toContainText(/còn \d+ phút \d{2} giây/);
  await expect(page.getByTestId('gd3-undo')).toContainText(/còn \d+ giờ \d{2} phút/);
  await expect(page.getByTestId('gd3-cr-buttons').getByRole('button', { name: 'Hoàn tác nhanh' })).toBeVisible();
  await rows.nth(2).click();
  await expect(page.getByTestId('gd3-c6-hold')).toContainText('Chốt chặn C6');
  await expect(page.getByTestId('gd3-undo-expired')).toContainText('Dùng nút Hoàn tác (rollback thường');
  await expect(page.getByTestId('gd3-rollback')).toHaveClass(/maa-highlight/);
  await expect(page.getByTestId('gd3-cr-buttons').getByRole('button', { name: 'Hoàn tác nhanh' })).toHaveCount(0);
  expect(clean()).toEqual([]);
});

test('menu: mục GĐ3 có mặt khi cờ bật', async ({ page }) => {
  await openScreen(page, SCREENS[3]);
  await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
  for (const label of ['Policy & tự chủ', 'An toàn GĐ3']) {
    await expect(page.locator('.ops-nav-drawer-link', { hasText: label }).first()).toBeVisible();
  }
});

test('cờ trang bật nhưng máy chủ tắt nhóm route (404 *_disabled): mỗi khối báo "Tính năng đang tắt", không có lỗi đỏ', async ({ page }) => {
  for (const screen of SCREENS.filter((s) => s.key !== 'cr-detail')) {
    const { clean } = await openScreen(page, screen, 'admin_tenant', { flagOff: true });
    await screen.open(page);
    await expect(page.getByTestId('maa-feature-off').first()).toContainText('Máy chủ chưa bật');
    await expect(page.getByTestId('maa-load-error')).toHaveCount(0);
    expect(clean([404]), `console ${screen.key}`).toEqual([]);
  }
});

test('vai trò: nút theo vai trò máy chủ trả về; account_manager / media_buyer chưa vào được tab CR (cổng trang Hàng duyệt của GĐ2)', async ({ page }) => {
  const queue = SCREENS.find((s) => s.key === 'approvals-cr')!;
  const am = await openScreen(page, queue, 'account_manager');
  await expect(page.getByText('Thiếu quyền xem hàng duyệt của Meta Ads Agent.')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'CR ads R3/R4' })).toHaveCount(0);
  expect(am.clean([403])).toEqual([]);

  const safety = SCREENS.find((s) => s.key === 'safety')!;
  await openScreen(page, safety, 'account_manager');
  await expect(page.getByRole('table', { name: 'Kill switch K1–K5' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Bật K/ })).toHaveCount(0);

  await openScreen(page, safety, 'media_buyer');
  await expect(page.getByRole('table', { name: 'Kill switch K1–K5' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bật K1' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Bật K3' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tắt K3' })).toHaveCount(0);
  await expect(page.getByTestId('gd3-privileged-hidden')).toBeVisible();

  await openScreen(page, safety, 'admin_tenant');
  await expect(page.getByRole('button', { name: 'Tắt K3' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Đặt lại' })).toBeVisible();
});

test('kill switch hai bước: chỉ gửi level/reason/scope_id, không gửi danh tính', async ({ page }) => {
  const safety = SCREENS.find((s) => s.key === 'safety')!;
  const { mock } = await openScreen(page, safety, 'approver');
  await safety.ready(page);
  await page.getByRole('button', { name: 'Bật K5' }).click();
  const confirm = page.getByTestId('gd3-kill-confirm');
  await expect(confirm.getByRole('button', { name: 'Xác nhận' })).toBeDisabled();
  await page.locator('#gd3-kill-scope').fill('cmp_1001');
  await page.locator('#gd3-kill-reason').fill('ghim kiểm thử');
  await page.locator('#gd3-kill-typed').fill('k5');
  await confirm.getByRole('button', { name: 'Xác nhận' }).click();
  await expect.poll(() => mock.calls.filter((c) => c.method === 'POST').length).toBe(1);
  const post = mock.calls.find((c) => c.method === 'POST')!;
  expect(post.path).toBe('/kill-switches/activate');
  expect(post.body).toEqual({ level: 'K5', reason: 'ghim kiểm thử', scope_id: 'cmp_1001' });
  expectNoForgedIdentity(mock);
});
