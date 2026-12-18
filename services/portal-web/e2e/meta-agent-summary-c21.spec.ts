import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const flagsOn = process.env.C21_FLAGS !== 'off';
const shotDir = path.resolve(__dirname, '../../../docs/qa/gd2-c21');
const ROUTE = '/client/meta/agent-summary';
const CLIENT_A1 = 'a1c10000-0000-4000-8000-0000000019c1';
const TOKEN = 'portal-test-token-a1';
const USER = { id: 'b1000000-0000-4000-8000-0000000021a1', email: 'khach-a1@example.test', client_id: CLIENT_A1, role: 'client_viewer' };

type Mode = 'ready' | 'not_enabled' | 'server_off' | 'error_once' | 'unauthorized';

async function setup(page: Page, mode: Mode) {
  const calls: Array<{ auth: string; query: string; forged: string[] }> = [];
  await page.context().addCookies([{ name: 'ptt_portal_session', value: '1', url: 'http://127.0.0.1' }]);
  await page.addInitScript(
    ([token, user]) => {
      sessionStorage.setItem('ptt_portal_token', token as string);
      sessionStorage.setItem('ptt_portal_user', JSON.stringify(user));
    },
    [TOKEN, USER] as const,
  );
  const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('http://127.0.0.1:3000/**', (route) => route.fulfill(json({ ok: true, items: [], rows: [] })));
  await page.route('**/api/v1/portal/auth/me', (route) => route.fulfill(json(USER)));
  const state = { failing: mode === 'error_once' };
  await page.route('**/api/v1/portal/meta/agent-summary**', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const headers = req.headers();
    calls.push({
      auth: headers.authorization ?? '',
      query: url.search,
      forged: Object.keys(headers).filter((h) => ['x-tenant-id', 'x-caps', 'x-actor', 'x-client-id'].includes(h)),
    });
    if (mode === 'unauthorized') return route.fulfill(json({ error: 'unauthorized' }, 401));
    if (state.failing) {
      return route.fulfill(json({ error: 'internal' }, 500));
    }
    if (mode === 'not_enabled') return route.fulfill(json({ ok: false, error: 'portal_summary_not_enabled' }));
    if (mode === 'server_off') return route.fulfill(json({ ok: false, error: 'portal_summary_disabled' }));
    return route.fulfill(
      json({
        ok: true,
        period: '2026-12',
        sections: [
          { key: 'what_changed', text: '2 đề xuất được duyệt và làm thủ công trong kỳ.' },
          { key: 'why', text: null },
          { key: 'result', text: null },
          { key: 'next_step', text: '1 đề xuất đang được xem xét.' },
        ],
        counts: { accepted: 2, pending: 1 },
      }),
    );
  });
  return Object.assign(calls, { heal: () => { state.failing = false; } });
}

async function shotBoth(page: Page, name: string) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shotDir, `${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  await page.screenshot({ path: path.join(shotDir, `${name}-390.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe('portal tóm tắt agent (C21)', () => {
  test.skip(!flagsOn, 'lượt cờ tắt');

  test('khách thấy tóm tắt của chính mình; không Trust Score, không LLM, không gửi client_id hay header giả', async ({ page }) => {
    const calls = await setup(page, 'ready');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-counts')).toContainText('Đề xuất đã duyệt và làm: 2');
    const sections = page.getByTestId('portal-agent-summary-sections');
    await expect(sections).toContainText('Đã đổi gì');
    await expect(sections).toContainText('Chưa đủ dữ liệu');
    const main = await page.locator('main').innerText();
    expect(main).not.toMatch(/trust|llm|chi phí|claude|mô hình|nội bộ/i);
    expect(main).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}` && c.query === '' && c.forged.length === 0)).toBe(true);
    await shotBoth(page, 'portal-agent-summary');
  });

  test('tenant chưa được bật: báo "Chưa mở"', async ({ page }) => {
    await setup(page, 'not_enabled');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-off')).toContainText('Chưa mở');
    await shotBoth(page, 'portal-agent-summary-not-enabled');
  });

  test('cờ máy chủ tắt: cũng báo "Chưa mở", không lộ mã lỗi', async ({ page }) => {
    await setup(page, 'server_off');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-off')).toBeVisible();
    expect(await page.locator('main').innerText()).not.toContain('portal_summary');
  });

  test('lỗi tải rồi thử lại được', async ({ page }) => {
    const calls = await setup(page, 'error_once');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-error')).toContainText('Không tải được tóm tắt');
    await shotBoth(page, 'portal-agent-summary-error');
    calls.heal();
    await page.getByRole('button', { name: 'Thử lại' }).click();
    await expect(page.getByTestId('portal-agent-summary-sections')).toBeVisible();
  });

  test('390: breadcrumb của trang mới so với trang portal có sẵn (/client/products), cùng khung chung', async ({ page }) => {
    await setup(page, 'ready');
    await page.route('http://127.0.0.1:3000/**', (route) => {
      if (/auth\/me|meta\/agent-summary/.test(route.request().url())) return route.fallback();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, items: [], rows: [], categories: [], products: [] }) });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const measure = async () => {
      const crumb = page.locator('nav[aria-label*="readcrumb" i], .breadcrumb, [class*="readcrumb"]').first();
      await expect(crumb).toBeVisible();
      return crumb.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const header = document.querySelector('header, [role="banner"]')?.getBoundingClientRect();
        return {
          cutSideways: node.scrollWidth > node.clientWidth + 1 || box.right > window.innerWidth,
          hiddenUnderHeader: header ? Math.max(0, Math.round(header.bottom - box.top)) : 0,
          top: Math.round(box.top),
        };
      });
    };
    await page.goto('/client/products');
    await page.waitForTimeout(600);
    const kb = await measure();
    await page.screenshot({ path: path.join(shotDir, 'portal-breadcrumb-products-390.png') });
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-counts')).toBeVisible();
    const mine = await measure();
    await page.screenshot({ path: path.join(shotDir, 'portal-breadcrumb-agent-summary-390.png') });
    console.log(`breadcrumb 390: products=${JSON.stringify(kb)} agent-summary=${JSON.stringify(mine)}`);
    expect(mine.cutSideways).toBe(false);
    // Khung chung (PortalPage + header dính) che breadcrumb như nhau ở mọi trang portal; không sửa khung chung ở C22.
    expect(mine.top).toBe(kb.top);
    expect(mine.hiddenUnderHeader).toBe(kb.hiddenUnderHeader);
  });

  test('phiên hết hạn (401): báo đăng nhập lại', async ({ page }) => {
    await setup(page, 'unauthorized');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-error')).toContainText('Đăng nhập lại');
  });
});

test.describe('portal tóm tắt agent, cờ trang tắt', () => {
  test.skip(flagsOn, 'lượt cờ bật');

  test('cờ tắt: "Tính năng đang tắt", không gọi API tóm tắt', async ({ page }) => {
    const calls = await setup(page, 'ready');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-flag-off')).toContainText('Tính năng đang tắt');
    await page.waitForTimeout(500);
    expect(calls).toHaveLength(0);
    await shotBoth(page, 'portal-agent-summary-flag-off');
  });
});
