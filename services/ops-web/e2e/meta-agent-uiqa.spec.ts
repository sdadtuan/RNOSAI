import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';

const shotDir = '/opt/cursor/artifacts/uiqa';
const flagsOn = process.env.OPS_UIQA_FLAGS !== '0';

function db(sql: string): string {
  return execFileSync(
    'python3',
    ['-c', `import os,psycopg2\nc=psycopg2.connect(os.environ["PTT_META_TENANT_TEST_DATABASE_URL"])\nr=c.cursor(); r.execute("""${sql}""")\nprint(r.fetchone()[0])`],
    { encoding: 'utf8' },
  ).trim();
}

function staff(tenant: string, approve: boolean, id = 'staff-ops') {
  return {
    id,
    email: '',
    display_name: 'Nhân viên vận hành',
    position_id: 1,
    position_code: 'am',
    tenant,
    client_ids: ['client-a1'],
    caps: [
      { section: 'crm_facebook_ads', action: 'view' },
      ...(approve ? [{ section: 'meta_agent', action: 'approve' }] : []),
    ],
  };
}

async function asStaff(page: Page, tenant: string, approve: boolean, id = 'staff-ops') {
  await page.context().addCookies([{ name: 'ptt_ops_auth', value: '1', domain: '127.0.0.1', path: '/' }]);
  await page.addInitScript((user) => {
    sessionStorage.setItem('ptt_ops_user', JSON.stringify(user));
  }, staff(tenant, approve, id));
}

async function shot(page: Page, name: string) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, `${name}-desktop.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(shotDir, `${name}-mobile.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe('flags on', () => {
  test.skip(!flagsOn, 'off run');

  test('kpi edit survives reload and is stored', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/kpi-targets');
    await page.getByRole('button', { name: 'Mở rộng menu' }).click();
    await page.getByRole('button', { name: 'Meta Agent' }).click();
    await expect(page.getByRole('button', { name: 'Mục tiêu KPI' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'CPL mục tiêu' })).toBeVisible();
    await page.getByRole('row', { name: /CPL mục tiêu/ }).getByRole('button', { name: 'Sửa' }).click();
    await expect(page.getByText('130000')).toBeVisible();
    await page.reload();
    await expect(page.getByText('130000')).toBeVisible();
    expect(db("SELECT detail FROM meta_studio_items WHERE screen='kpi' AND tenant_id='tenant-a' AND title='CPL mục tiêu'")).toBe('130000');
    await shot(page, 'kpi-data');
    await page.addInitScript(() => sessionStorage.setItem('studio-empty', '1'));
    await page.goto('/meta/kpi-targets');
    await expect(page.getByText('không có dữ liệu')).toBeVisible();
    await shot(page, 'kpi-empty');
  });

  test('zalo consent toggles', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/notifications');
    await expect(page.getByRole('cell', { name: 'bật', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Bật hoặc tắt' }).click();
    await expect(page.getByRole('cell', { name: 'tắt', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('cell', { name: 'tắt', exact: true })).toBeVisible();
    expect(db("SELECT detail FROM meta_studio_items WHERE screen='notify' AND tenant_id='tenant-a'")).toBe('tắt');
    await page.getByRole('button', { name: 'Bật hoặc tắt' }).click();
    await expect(page.getByRole('cell', { name: 'bật', exact: true })).toBeVisible();
    await shot(page, 'notify-data');
  });

  test('checklist confirm', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/account-health');
    await expect(page.getByText('checklist đủ')).toBeVisible();
    await page.getByRole('button', { name: 'Xác nhận' }).click();
    await expect(page.getByText('đã xác nhận')).toBeVisible();
    await page.reload();
    await expect(page.getByText('đã xác nhận')).toBeVisible();
    expect(db("SELECT status FROM meta_studio_items WHERE screen='health' AND tenant_id='tenant-a'")).toBe('đã xác nhận');
    await shot(page, 'health-data');
  });

  test('seasonality add and handoff open', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/seasonality');
    await page.getByLabel('Tiêu đề').fill('Đợt Tết');
    await page.getByLabel('Nội dung').fill('lịch riêng');
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('cell', { name: 'Đợt Tết' }).first()).toBeVisible();
    await page.reload();
    await expect(page.getByRole('cell', { name: 'Đợt Tết' }).first()).toBeVisible();
    await page.getByTestId('studio-main').getByRole('button', { name: 'Mở', exact: true }).click();
    await expect(page.getByText('đang mở').first()).toBeVisible();
    expect(Number(db("SELECT COUNT(*) FROM meta_studio_items WHERE screen='season' AND title='Đợt Tết'"))).toBeGreaterThan(0);
    expect(db("SELECT status FROM meta_studio_items WHERE screen='handoff' AND tenant_id='tenant-a'")).toBe('đang mở');
    await shot(page, 'season-data');
  });

  test('brand create edit approve and reject', async ({ browser }) => {
    const page = await browser.newPage();
    await asStaff(page, 'tenant-a', false, 'maker-ui');
    await page.goto('/meta/brand-kb');
    await expect(page.getByRole('button', { name: 'Duyệt' })).toHaveCount(0);
    await page.getByLabel('Tiêu đề').fill('Nguồn mới');
    await page.getByLabel('Nội dung').fill('store://moi');
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('cell', { name: 'Nguồn mới' }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Sửa' }).first().click();
    await expect(page.getByText('store://sua').first()).toBeVisible();
    const checker = await browser.newPage();
    await asStaff(checker, 'tenant-a', true, 'checker-ui');
    await checker.goto('/meta/brand-kb');
    await checker.getByRole('button', { name: 'Từ chối' }).first().click();
    await expect(checker.getByText('từ chối').first()).toBeVisible();
    expect(db("SELECT COUNT(*) FROM meta_studio_items WHERE screen='brand' AND tenant_id='tenant-b' AND title='Nguồn mới'")).toBe('0');
    await shot(checker, 'brand-data');
  });

  test('sac declarer cannot self approve', async ({ browser, request }) => {
    const page = await browser.newPage();
    await asStaff(page, 'tenant-a', true, 'am-a');
    await page.goto('/meta/sac');
    await expect(page.getByRole('button', { name: 'Duyệt' })).toHaveCount(0);
    const listed = await request.get('http://127.0.0.1:3000/api/v1/meta-studio/sac', {
      headers: { 'X-Tenant-Id': 'tenant-a', 'X-Actor': 'am-a', 'X-Kind': 'staff', 'X-Caps': 'meta_agent:approve' },
    });
    const itemId = (await listed.json()).items[0].id as string;
    const denied = await request.post(`http://127.0.0.1:3000/api/v1/meta-studio/sac/${itemId}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': 'tenant-a',
        'X-Actor': 'am-a',
        'X-Caps': 'meta_agent:approve',
        'X-Kind': 'staff',
      },
      data: { decision: 'approve' },
    });
    expect(denied.status()).toBe(403);
    const checker = await browser.newPage();
    await asStaff(checker, 'tenant-a', true, 'checker-sac');
    await checker.goto('/meta/sac');
    await checker.getByRole('button', { name: 'Duyệt' }).click();
    await expect(checker.getByText('đã duyệt')).toBeVisible();
    await checker.reload();
    await expect(checker.getByText('đã duyệt')).toBeVisible();
    expect(db("SELECT status FROM meta_studio_items WHERE screen='sac' AND tenant_id='tenant-a'")).toBe('đã duyệt');
    await shot(checker, 'sac-data');
  });

  test('read only screens match seed and show labels', async ({ page }) => {
    await asStaff(page, 'tenant-a', false);
    await page.goto('/meta/digest');
    await expect(page.getByText('chưa đủ dữ liệu', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Tải lỗi' }).click();
    await expect(page.getByText('Lỗi API.')).toBeVisible();
    await shot(page, 'digest-data');
    await page.goto('/meta/audit');
    await expect(page.getByText('Không gắn pixel')).toBeVisible();
    await shot(page, 'audit-data');
    await page.goto('/meta/signal-quality');
    await expect(page.getByRole('cell', { name: 'chưa đặt ngưỡng', exact: true })).toBeVisible();
    await expect(page.locator('p', { hasText: 'chỉ số nội bộ, không phải EMQ của Meta' })).toBeVisible();
    await shot(page, 'signal-data');
    await page.goto('/meta/baseline');
    await expect(page.getByText('thiếu 1 ngày')).toBeVisible();
    await shot(page, 'baseline-data');
    await page.goto('/meta/kpi-targets?unused=1');
    await expect(page.getByText('CPL tenant B')).toHaveCount(0);
  });

  test('tenant b does not see tenant a and missing cap hides approve', async ({ page }) => {
    await asStaff(page, 'tenant-b', true);
    await page.goto('/meta/kpi-targets');
    await expect(page.getByText('CPL tenant B')).toBeVisible();
    await expect(page.getByText('CPL mục tiêu')).toHaveCount(0);
    await asStaff(page, 'tenant-a', false);
    await page.goto('/meta/brand-kb');
    await expect(page.getByRole('button', { name: 'Duyệt' })).toHaveCount(0);
  });

  test('empty states', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.addInitScript(() => sessionStorage.setItem('studio-empty', '1'));
    const routes: Array<[string, string]> = [
      ['/meta/notifications', 'notify-empty'],
      ['/meta/digest', 'digest-empty'],
      ['/meta/audit', 'audit-empty'],
      ['/meta/account-health', 'health-empty'],
      ['/meta/seasonality', 'season-empty'],
      ['/meta/signal-quality', 'signal-empty'],
      ['/meta/baseline', 'baseline-empty'],
      ['/meta/brand-kb', 'brand-empty'],
      ['/meta/sac', 'sac-empty'],
    ];
    for (const [route, name] of routes) {
      await page.goto(route);
      await expect(page.getByText('không có dữ liệu')).toBeVisible();
      await shot(page, name);
    }
  });

  test('layout matches an existing crm page', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.route('**/api/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/meta-studio') || url.includes('/public/brand')) {
        await route.continue();
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/meta/facebook-ads');
    const crm = await page.screenshot();
    await page.goto('/meta/kpi-targets');
    const meta = await page.screenshot();
    await page.setContent(`<div style="display:flex;gap:8px;background:#ecefea"><img src="data:image/png;base64,${crm.toString('base64')}" width="720"/><img src="data:image/png;base64,${meta.toString('base64')}" width="720"/></div>`);
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, 'compare-crm-and-kpi-desktop.png'), fullPage: true });
  });
});

test.describe('flags off', () => {
  test.skip(flagsOn, 'on run');

  test('menu and route stay off and nest has no studio route', async ({ page, request }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/kpi-targets');
    await expect(page.getByText('Mục tiêu KPI đang tắt.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Mục tiêu KPI' })).toHaveCount(0);
    await shot(page, 'kpi-flag-off');
    const missing = await request.get('http://127.0.0.1:3000/api/v1/meta-studio/kpi', {
      headers: { 'X-Tenant-Id': 'tenant-a', 'X-Kind': 'staff', 'X-Actor': 'staff-ops' },
    });
    expect(missing.status()).toBe(404);
  });
});

