import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const screens = [
  ['/meta/kpi-targets', 'CPL mục tiêu', 'Mục tiêu KPI đang tắt.'],
  ['/meta/notifications', 'Zalo đã đồng ý', 'Thông báo và đồng ý Zalo đang tắt.'],
  ['/meta/digest', 'chưa đủ dữ liệu', 'Báo cáo ngày và tuần đang tắt.'],
  ['/meta/audit', 'Không gắn pixel', 'Audit chiến dịch đang tắt.'],
  ['/meta/account-health', 'checklist đủ', 'Sức khoẻ tài khoản đang tắt.'],
  ['/meta/seasonality', 'không có ngày lễ sẵn', 'Lịch mùa vụ đang tắt.'],
  ['/meta/signal-quality', 'chưa đặt ngưỡng', 'Chất lượng tín hiệu đang tắt.'],
  ['/meta/baseline', 'thiếu 1 ngày', 'Độ đầy đủ dữ liệu nền đang tắt.'],
  ['/meta/brand-kb', 'Bảng giá', 'Brand Kit và Knowledge Base đang tắt.'],
  ['/meta/sac', 'HOUSING', 'Khai báo Special Ad Categories đang tắt.'],
] as const;

const shotDir = path.resolve(__dirname, '../../../../artifacts/uiqa');

test.beforeAll(() => {
  fs.mkdirSync(shotDir, { recursive: true });
});

test.beforeEach(async ({ context }) => {
  await context.addCookies([
    { name: 'ptt_ops_auth', value: '1', url: 'http://127.0.0.1:3200' },
    { name: 'ptt_ops_position_code', value: 'admin', url: 'http://127.0.0.1:3200' },
  ]);
});

function session(pagePath: string, extra = 'tenant=tenant-a&client=client-a1&actor=checker&caps=meta_agent:approve&kind=staff') {
  return `${pagePath}?${extra}`;
}

test.describe('meta agent screens', () => {
  for (const [route, text] of screens) {
    test(route, async ({ page }) => {
      const consoleErrors: string[] = [];
      const bad: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      page.on('response', (response) => {
        if (response.status() >= 400 && response.url().includes('meta-studio')) bad.push(`${response.status()} ${response.url()}`);
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(session(route));
      await expect(page.getByText(text).first()).toBeVisible();
      await expect(page.getByText('CPL tenant B')).toHaveCount(0);
      await expect(page.getByText('Nguồn B')).toHaveCount(0);
      const name = route.replaceAll('/', '-').replace(/^-/, '');
      await page.screenshot({ path: path.join(shotDir, `${name}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(shotDir, `${name}-mobile.png`), fullPage: true });
      const overflow = await page.locator('main').evaluate((node) => node.scrollWidth <= node.clientWidth + 2);
      expect(overflow).toBe(true);
      expect(consoleErrors).toEqual([]);
      expect(bad).toEqual([]);
    });
  }

  test('form validation and reload', async ({ page }) => {
    await page.goto(session('/meta/kpi-targets'));
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByText('Cần đủ tiêu đề và nội dung.')).toBeVisible();
    await page.getByLabel('Tiêu đề').fill('KPI mới');
    await page.getByLabel('Nội dung').fill('80000');
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('cell', { name: 'KPI mới' }).first()).toBeVisible();
    await page.reload();
    await expect(page.getByRole('cell', { name: 'KPI mới' }).first()).toBeVisible();
  });

  test('missing cap hides approve and creator cannot approve', async ({ page, request }) => {
    await page.goto(session('/meta/brand-kb', 'tenant=tenant-a&client=client-a1&actor=checker&caps=&kind=staff'));
    await expect(page.getByRole('button', { name: 'Duyệt' })).toHaveCount(0);
    const created = await request.post('http://127.0.0.1:5055/api/v1/meta-studio/brand', {
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': 'tenant-a',
        'X-Client-Id': 'client-a1',
        'X-Actor': 'maker-a',
        'X-Caps': 'meta_agent:approve',
        'X-Kind': 'staff',
      },
      data: { title: 'Nguồn của maker', detail: 'store://moi' },
    });
    const body = await created.json();
    const denied = await request.post(`http://127.0.0.1:5055/api/v1/meta-studio/brand/${body.id}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': 'tenant-a',
        'X-Client-Id': 'client-a1',
        'X-Actor': 'maker-a',
        'X-Caps': 'meta_agent:approve',
        'X-Kind': 'staff',
      },
      data: { decision: 'approve' },
    });
    expect(denied.status()).toBe(403);
  });
});
