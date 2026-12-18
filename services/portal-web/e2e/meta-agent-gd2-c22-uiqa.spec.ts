import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/** GĐ2 C22 UI-QA trang portal /client/meta/agent-summary ở 1440 và 390. API giả, không gọi mạng thật. */
const OUT = path.resolve(__dirname, '../../../docs/qa/gd2-c22');
const RESULTS = path.join(OUT, 'uiqa-portal-results.json');
const ROUTE = '/client/meta/agent-summary';
const CLIENT_A1 = 'a1c10000-0000-4000-8000-0000000019c1';
const CLIENT_B1 = 'b1d10000-0000-4000-8000-0000000019d1';
const TOKEN = 'portal-test-token-a1';
const USER = { id: 'b1000000-0000-4000-8000-0000000021a1', email: 'khach-a1@example.test', client_id: CLIENT_A1, role: 'client_viewer' };
const flagsOn = process.env.C21_FLAGS !== 'off';

type Mode = 'ready' | 'empty' | 'not_enabled' | 'server_off' | 'error' | 'unauthorized';

async function setup(page: Page, mode: Mode) {
  const calls: Array<{ query: string; forged: string[] }> = [];
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') errors.push(`${msg.type()}: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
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
  await page.route('**/api/v1/portal/meta/agent-summary**', (route) => {
    const req = route.request();
    calls.push({
      query: new URL(req.url()).search,
      forged: Object.keys(req.headers()).filter((h) => ['x-tenant-id', 'x-caps', 'x-actor', 'x-client-id'].includes(h)),
    });
    if (mode === 'unauthorized') return route.fulfill(json({ error: 'unauthorized' }, 401));
    if (mode === 'error') return route.fulfill(json({ error: 'internal' }, 500));
    if (mode === 'not_enabled') return route.fulfill(json({ ok: false, error: 'portal_summary_not_enabled' }));
    if (mode === 'server_off') return route.fulfill(json({ ok: false, error: 'portal_summary_disabled' }));
    const filled = mode === 'ready';
    return route.fulfill(
      json({
        ok: true,
        period: 'month',
        sections: [
          { key: 'what_changed', text: filled ? '2 đề xuất đã được đội ngũ duyệt và làm trong kỳ.' : null },
          { key: 'why', text: null },
          { key: 'result', text: null },
          { key: 'next_step', text: filled ? '1 đề xuất đang được đội ngũ xem xét.' : null },
        ],
        counts: { accepted: filled ? 2 : 0, pending: filled ? 1 : 0 },
      }),
    );
  });
  return {
    calls,
    clean: (allow: number[] = []) =>
      errors.filter((line) => !allow.some((code) => line.includes('Failed to load resource') && line.includes(`status of ${code}`))),
  };
}

function record(row: Record<string, string>) {
  fs.mkdirSync(OUT, { recursive: true });
  const all = fs.existsSync(RESULTS) ? (JSON.parse(fs.readFileSync(RESULTS, 'utf8')) as Array<Record<string, string>>) : [];
  fs.writeFileSync(RESULTS, `${JSON.stringify([...all.filter((r) => r.state !== row.state), row], null, 2)}\n`);
}

async function shots(page: Page, name: string) {
  fs.mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, `${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), 'tràn ngang ở 390').toBeLessThanOrEqual(391);
  await page.screenshot({ path: path.join(OUT, `${name}-390.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  return { s1440: `${name}-1440.png`, s390: `${name}-390.png` };
}

async function expectSafe(page: Page) {
  const main = await page.locator('main').innerText();
  expect(main).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  expect(main).not.toMatch(/(?:\+?84|0)[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{3}/);
  expect(main).not.toMatch(/trust|llm|chi phí|claude|mô hình|nội bộ|ALLOW_AUTO|portal_summary|Internal Server Error/i);
  expect(await page.getByRole('button').allInnerTexts()).not.toContainEqual(expect.stringMatching(/meta|áp dụng|duyệt/i));
}

test.describe('UI-QA portal tóm tắt agent', () => {
  test.skip(!flagsOn, 'lượt cờ bật');

  test('luồng chính 1440/390: chỉ khách đang đăng nhập, không Trust/LLM, null là "Chưa đủ dữ liệu", console sạch', async ({ page }) => {
    const s = await setup(page, 'ready');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-counts')).toContainText('Đề xuất đã duyệt và làm: 2');
    await expect(page.getByTestId('portal-agent-summary-sections')).toContainText('Chưa đủ dữ liệu');
    await expectSafe(page);
    expect(s.calls.every((c) => c.query === '' && c.forged.length === 0)).toBe(true);
    record({ page: ROUTE, state: 'luồng chính', ...(await shots(page, 'uiqa-portal-agent-summary')), result: 'đạt' });
    expect(s.clean()).toEqual([]);
  });

  test('cách ly qua URL: client_id/tenant_id lạ trên URL không được gửi đi', async ({ page }) => {
    const s = await setup(page, 'ready');
    await page.goto(`${ROUTE}?client_id=${CLIENT_B1}&tenant_id=tenant-b`);
    await expect(page.getByTestId('portal-agent-summary-counts')).toBeVisible();
    expect(s.calls.length).toBeGreaterThan(0);
    expect(s.calls.every((c) => c.query === '' && c.forged.length === 0)).toBe(true);
    expect(s.clean()).toEqual([]);
  });

  for (const [mode, label, testId, allow] of [
    ['empty', 'rỗng', 'portal-agent-summary-sections', []],
    ['not_enabled', 'tenant chưa bật', 'portal-agent-summary-off', []],
    ['server_off', 'cờ máy chủ tắt', 'portal-agent-summary-off', []],
    ['error', 'lỗi', 'portal-agent-summary-error', [500]],
    ['unauthorized', 'phiên hết hạn (không quyền)', 'portal-agent-summary-error', [401]],
  ] as Array<[Mode, string, string, number[]]>) {
    test(`trạng thái ${label} 1440/390`, async ({ page }) => {
      const s = await setup(page, mode);
      await page.goto(ROUTE);
      await expect(page.getByTestId(testId)).toBeVisible();
      if (mode === 'empty') await expect(page.getByTestId('portal-agent-summary-counts')).toContainText('0');
      await expectSafe(page);
      record({ page: ROUTE, state: label, ...(await shots(page, `uiqa-portal-agent-summary-${mode.replace('_', '-')}`)), result: 'đạt' });
      expect(s.clean(allow)).toEqual([]);
    });
  }
});

test.describe('UI-QA portal, cờ trang tắt', () => {
  test.skip(flagsOn, 'lượt cờ tắt');

  test('cờ trang tắt 1440/390: "Tính năng đang tắt", không gọi API', async ({ page }) => {
    const s = await setup(page, 'ready');
    await page.goto(ROUTE);
    await expect(page.getByTestId('portal-agent-summary-flag-off')).toBeVisible();
    await page.waitForTimeout(500);
    expect(s.calls).toHaveLength(0);
    record({ page: ROUTE, state: 'cờ trang tắt', ...(await shots(page, 'uiqa-portal-agent-summary-flag-off')), result: 'đạt' });
    expect(s.clean()).toEqual([]);
  });
});
