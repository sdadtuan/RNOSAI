import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const shotDir = '/opt/cursor/artifacts/uiqa';
const flagsOn = process.env.OPS_UIQA_FLAGS !== '0';

function db(sql: string): string {
  return execFileSync('python3', ['-c', `import os,psycopg2\nc=psycopg2.connect(os.environ["PTT_META_TENANT_TEST_DATABASE_URL"])\nr=c.cursor(); r.execute("""${sql}""")\nprint(r.fetchone()[0])`], { encoding: 'utf8' }).trim();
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
    sessionStorage.setItem('ptt_ops_access_token', 'studio-staff');
  }, staff(tenant, approve, id));
}

async function shot(page: Page, name: string) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, `${name}-desktop.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= 390);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollWidth).toBeLessThanOrEqual(390);
  await page.screenshot({ path: path.join(shotDir, `${name}-mobile.png`), fullPage: false });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe('flags on', () => {
  test.skip(!flagsOn, 'off run');

  test('kpi edit, empty field, reload and database', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/agent/kpi');
    await page.getByRole('button', { name: 'Mở rộng menu' }).click();
    await page.getByRole('button', { name: 'Meta Ads Agent' }).click();
    await expect(page.getByRole('button', { name: 'Mục tiêu KPI' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Campaign' })).toBeVisible();
    await page.getByRole('row', { name: /CPL/ }).getByRole('button', { name: 'Sửa' }).first().click();
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByText('Cần nhập mục tiêu.')).toBeVisible();
    await page.getByLabel('Mục tiêu').fill('130000');
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByText('130.000 VND')).toBeVisible();
    await page.reload();
    await expect(page.getByText('130.000 VND')).toBeVisible();
    expect(db("SELECT payload->>'target' FROM meta_studio_items WHERE screen='kpi' AND tenant_id='tenant-a' AND payload->>'client'='Khách A1'")).toBe('130000');
    await shot(page, 'kpi-data');
  });

  test('zalo consent toggles', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/agent/notifications');
    await expect(page.getByRole('cell', { name: 'bật', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Bật hoặc tắt' }).click();
    await expect(page.getByRole('cell', { name: 'tắt', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('cell', { name: 'tắt', exact: true })).toBeVisible();
    expect(db("SELECT payload->>'zalo_consent' FROM meta_studio_items WHERE screen='notify' AND tenant_id='tenant-a'")).toBe('tắt');
    await shot(page, 'notify-data');
  });

  test('checklist confirm hides the button afterwards', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/agent/health');
    await expect(page.getByRole('cell', { name: '190' })).toBeVisible();
    await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Xác nhận', exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('đã xác nhận')).toBeVisible();
    expect(db("SELECT status FROM meta_studio_items WHERE screen='health' AND tenant_id='tenant-a'")).toBe('đã xác nhận');
    await shot(page, 'health-data');
  });

  test('season add and handoff open', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/agent/seasonality');
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByText('Cần nhập tên, ngày bắt đầu và ngày kết thúc.')).toBeVisible();
    await page.getByLabel('Tên đợt').fill('Đợt Tết');
    await page.getByLabel('Ngày bắt đầu').fill('2026-01-20');
    await page.getByLabel('Ngày kết thúc').fill('2026-02-10');
    await page.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('cell', { name: 'Đợt Tết' }).first()).toBeVisible();
    await page.reload();
    await expect(page.getByRole('cell', { name: 'Đợt Tết' }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Mở', exact: true }).click();
    await expect(page.getByText('đang mở')).toBeVisible();
    expect(Number(db("SELECT COUNT(*) FROM meta_studio_items WHERE screen='season' AND payload->>'name'='Đợt Tết'"))).toBeGreaterThan(0);
    expect(db("SELECT status FROM meta_studio_items WHERE screen='handoff' AND tenant_id='tenant-a'")).toBe('đang mở');
    await shot(page, 'season-data');
  });

  test('brand reject by another person and approved row has no button', async ({ browser }) => {
    const maker = await browser.newPage();
    await asStaff(maker, 'tenant-a', false, 'maker-ui');
    await maker.goto('/meta/agent/brand');
    await expect(maker.getByRole('button', { name: 'Duyệt' })).toHaveCount(0);
    await maker.getByLabel('Màu').fill('#17692f');
    await maker.getByLabel('Font').fill('system-ui');
    await maker.getByLabel('Giọng văn').fill('ngắn');
    await maker.getByLabel('Thuật ngữ').fill('CPL');
    await maker.getByRole('button', { name: 'Lưu' }).click();
    await expect(maker.getByRole('cell', { name: '#17692f' }).first()).toBeVisible();
    const checker = await browser.newPage();
    await asStaff(checker, 'tenant-a', true, 'checker-ui');
    await checker.goto('/meta/agent/brand');
    await checker.getByRole('button', { name: 'Từ chối' }).first().click();
    await expect(checker.locator('.maa-brand-table').getByText('từ chối', { exact: true }).first()).toBeVisible();
    await expect(checker.getByRole('row', { name: /từ chối/ }).getByRole('button', { name: 'Duyệt' })).toHaveCount(0);
    await checker.setViewportSize({ width: 390, height: 844 });
    await expect(checker.locator('.maa-brand-table')).toBeHidden();
    await expect(checker.locator('.maa-brand-card').first()).toBeVisible();
    const cards = await checker.locator('.maa-brand-card').count();
    const labels = await checker.locator('.maa-brand-card dt', { hasText: 'Giọng văn' }).count();
    expect(cards).toBeGreaterThan(0);
    expect(labels).toBe(cards);
    const visibleTableLabels = await checker.locator('.maa-brand-table th').evaluateAll((nodes) =>
      nodes.filter((node) => node.getClientRects().length > 0 && node.textContent?.trim() === 'Giọng văn').length,
    );
    expect(visibleTableLabels).toBe(0);
    await shot(checker, 'brand-data');
  });

  test('sac creator cannot approve and another person can', async ({ browser, request }) => {
    const maker = await browser.newPage();
    await asStaff(maker, 'tenant-a', true, 'am-a');
    await maker.goto('/meta/agent/sac');
    await expect(maker.getByRole('columnheader', { name: 'advertiser_country' })).toBeVisible();
    await expect(maker.getByRole('cell', { name: 'AUD-21' })).toBeVisible();
    await expect(maker.getByRole('button', { name: 'Duyệt', exact: true })).toHaveCount(0);
    const listed = await request.get('http://127.0.0.1:3000/api/v1/meta-studio/sac', { headers: { 'X-Tenant-Id': 'tenant-a', 'X-Actor': 'am-a', 'X-Kind': 'staff', 'X-Caps': 'meta_agent:approve' } });
    const itemId = (await listed.json()).rows[0].id as string;
    const denied = await request.post(`http://127.0.0.1:3000/api/v1/meta-studio/sac/${itemId}`, {
      headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': 'tenant-a', 'X-Actor': 'am-a', 'X-Caps': 'meta_agent:approve', 'X-Kind': 'staff' },
      data: { decision: 'approve' },
    });
    expect(denied.status()).toBe(403);
    const checker = await browser.newPage();
    await asStaff(checker, 'tenant-a', true, 'checker-sac');
    await checker.goto('/meta/agent/sac');
    await checker.getByRole('button', { name: 'Duyệt', exact: true }).click();
    await expect(checker.getByText('đã duyệt')).toBeVisible();
    await expect(checker.getByRole('button', { name: 'Duyệt', exact: true })).toHaveCount(0);
    await checker.reload();
    await expect(checker.getByText('đã duyệt')).toBeVisible();
    expect(db("SELECT status FROM meta_studio_items WHERE screen='sac' AND tenant_id='tenant-a'")).toBe('đã duyệt');
    await shot(checker, 'sac-data');
  });

  test('read only screens and a routed API error', async ({ page }) => {
    await asStaff(page, 'tenant-a', false);
    await page.goto('/meta/agent/digest');
    await expect(page.getByText('chưa đủ dữ liệu').first()).toBeVisible();
    await page.route('**/api/v1/meta-studio/digest', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"Lỗi API."}' }));
    await page.reload();
    await expect(page.getByText('Lỗi API.')).toBeVisible();
    await page.unroute('**/api/v1/meta-studio/digest');
    await shot(page, 'digest-data');
    await page.goto('/meta/agent/audit');
    await expect(page.getByText('Không gắn pixel')).toBeVisible();
    await shot(page, 'audit-data');
    await page.goto('/meta/agent/signal');
    await expect(page.getByRole('columnheader', { name: 'EMQ' })).toBeVisible();
    await expect(page.getByText('72%')).toBeVisible();
    await expect(page.getByText('không có dữ liệu').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'chỉ số nội bộ, không phải EMQ của Meta' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'chưa đặt ngưỡng' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Tải lỗi' })).toHaveCount(0);
    await shot(page, 'signal-data');
    await page.goto('/meta/agent/baseline');
    await expect(page.getByRole('columnheader', { name: 'Ngày thiếu' })).toBeVisible();
    await shot(page, 'baseline-data');
  });

  test('tenant isolation', async ({ page }) => {
    await asStaff(page, 'tenant-b', true);
    await page.goto('/meta/agent/kpi');
    await expect(page.getByText('Khách B1')).toBeVisible();
    await expect(page.getByText('Khách A1')).toHaveCount(0);
  });

  test('empty states', async ({ page }) => {
    test.setTimeout(180_000);
    await asStaff(page, 'tenant-a', true);
    await page.addInitScript(() => sessionStorage.setItem('studio-empty', '1'));
    for (const [route, name] of [
      ['/meta/agent/kpi', 'kpi-empty'],
      ['/meta/agent/notifications', 'notify-empty'],
      ['/meta/agent/health', 'health-empty'],
      ['/meta/agent/seasonality', 'season-empty'],
      ['/meta/agent/brand', 'brand-empty'],
      ['/meta/agent/sac', 'sac-empty'],
      ['/meta/agent/digest', 'digest-empty'],
      ['/meta/agent/audit', 'audit-empty'],
      ['/meta/agent/signal', 'signal-empty'],
      ['/meta/agent/baseline', 'baseline-empty'],
    ] as const) {
      await page.goto(route);
      await expect(page.getByText('không có dữ liệu').first()).toBeVisible();
      await shot(page, name);
    }
  });

  test('comparison after the CRM hub finishes loading', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.route('**/api/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/meta-studio') || url.includes('/public/brand')) {
        await route.continue();
        return;
      }
      if (url.includes('/staff/auth/me')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(staff('tenant-a', true)) });
        return;
      }
      if (url.includes('facebook-ads/hub')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ clients: [{ id: 'client-a1', name: 'Khách A1' }], summary: { spend: 1 }, date_from: '2026-12-01', date_to: '2026-12-14', attribution: null }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/meta/facebook-ads');
    await expect(page.getByRole('heading', { name: 'Meta Ads Hub' }).first()).toBeVisible();
    await expect(page.getByText('Closed-loop').first()).toBeVisible();
    await expect(page.getByText('Đang tải')).toHaveCount(0);
    const crm = await page.screenshot({ fullPage: true });
    await page.goto('/meta/agent/kpi');
    await expect(page.getByRole('cell', { name: 'Khách A1' })).toBeVisible();
    await expect(page.getByText('Đang tải')).toHaveCount(0);
    const kpi = await page.screenshot({ fullPage: true });
    await page.goto('/meta/agent/sac');
    await expect(page.getByRole('cell', { name: 'HOUSING' })).toBeVisible();
    await expect(page.getByText('Đang tải')).toHaveCount(0);
    const sac = await page.screenshot({ fullPage: true });
    await page.setViewportSize({ width: 1280, height: 2400 });
    await page.setContent(`<body style="margin:0;background:#ecefea"><img alt="CRM" src="data:image/png;base64,${crm.toString('base64')}" width="1200"/><img alt="KPI" src="data:image/png;base64,${kpi.toString('base64')}" width="1200"/><img alt="SAC" src="data:image/png;base64,${sac.toString('base64')}" width="1200"/></body>`);
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, 'compare-crm-and-kpi-desktop.png'), fullPage: true });
  });

  test('ops mobile drawer opens and closes', async ({ page }) => {
    await asStaff(page, 'tenant-a', true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/meta/agent/kpi');
    await expect(page.getByText('120.000').or(page.getByText('130.000'))).toBeVisible();
    await expect(page.locator('.ops-sidebar')).toHaveCount(0);
    await page.getByRole('button', { name: 'Menu' }).click();
    const open = await page.locator('.ops-sidebar').evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { left: box.left, visibility: getComputedStyle(node).visibility };
    });
    expect(open.left).toBeGreaterThanOrEqual(0);
    expect(open.visibility).toBe('visible');
    const group = page.getByRole('button', { name: 'Meta Ads Agent' });
    await expect(group).toBeVisible();
    if ((await group.getAttribute('aria-expanded')) !== 'true') await group.click();
    const item = page.getByRole('button', { name: 'Mục tiêu KPI' });
    await expect(item).toBeVisible();
    await page.waitForFunction(() => document.documentElement.scrollWidth <= 390);
    const openScroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(openScroll).toBeLessThanOrEqual(390);
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, 'ops-drawer-open-mobile.png') });
    await item.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ops-sidebar')).toHaveCount(0);
  });
});

test.describe('flags off', () => {
  test.skip(flagsOn, 'on run');
  test('menu and route stay off and nest has no studio route', async ({ page, request }) => {
    await asStaff(page, 'tenant-a', true);
    await page.goto('/meta/agent/kpi');
    await expect(page.getByText('Tính năng đang tắt.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Meta Ads Agent' })).toHaveCount(0);
    await shot(page, 'kpi-flag-off');
    const missing = await request.get('http://127.0.0.1:3000/api/v1/meta-studio/kpi', { headers: { 'X-Tenant-Id': 'tenant-a', 'X-Kind': 'staff', 'X-Actor': 'staff-ops' } });
    expect(missing.status()).toBe(404);
  });
});
