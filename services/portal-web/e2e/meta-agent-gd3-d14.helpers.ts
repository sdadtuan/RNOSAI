import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';

/** Dữ liệu giả portal GĐ3 D14. Không có người thật, token thật. */
export const OUT = path.resolve(__dirname, '../../../docs/qa/gd3-d14');
const RESULTS = path.join(OUT, 'uiqa-portal-results.json');
export const ROUTE = '/client/meta/agent-summary';
const CLIENT_A1 = 'a1c10000-0000-4000-8000-0000000019c1';
const TOKEN = 'portal-test-token-d14';
const USER = { id: 'b1000000-0000-4000-8000-0000000021a1', email: 'khach-a1@example.test', client_id: CLIENT_A1, role: 'client_viewer' };

export type Mode = 'ready' | 'tenant_off';

/** Hàng thay đổi đúng các cột an toàn máy chủ trả cho khách (cr_api_views.PORTAL_COLUMNS). */
const CHANGES = [
  { id: 'c3d14000-0000-4000-8000-0000000000p1', status: 'MONITORING', source: 'human', action: 'increase_budget', object_level: 'campaign', old_value: 5000000, new_value: 5500000, currency: 'VND', executed_at: '2026-12-19T03:00:00Z', parent_cr_id: null },
  { id: 'c3d14000-0000-4000-8000-0000000000p2', status: 'ROLLED_BACK', source: 'rollback', action: 'pause_adset', object_level: 'adset', old_value: 'ACTIVE', new_value: 'PAUSED', currency: null, executed_at: '2026-12-18T03:00:00Z', parent_cr_id: 'c3d14000-0000-4000-8000-0000000000p0' },
];

export async function setup(page: Page, mode: Mode, options: { session?: boolean } = {}) {
  const calls: Array<{ path: string; query: string; forged: string[] }> = [];
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') errors.push(`${msg.type()}: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  if (options.session !== false) {
    await page.context().addCookies([{ name: 'ptt_portal_session', value: '1', url: 'http://127.0.0.1' }]);
    await page.addInitScript(
      ([token, user]) => {
        sessionStorage.setItem('ptt_portal_token', token as string);
        sessionStorage.setItem('ptt_portal_user', JSON.stringify(user));
      },
      [TOKEN, USER] as const,
    );
  }
  const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('http://127.0.0.1:3000/**', (route) => route.fulfill(json({ ok: true, items: [], rows: [] })));
  await page.route('**/api/v1/portal/auth/me', (route) => route.fulfill(json(USER)));
  await page.route(/\/api\/v1\/portal\/meta\/(agent-summary|changes)/, (route) => {
    const req = route.request();
    const url = new URL(req.url());
    calls.push({
      path: url.pathname,
      query: url.search,
      forged: Object.keys(req.headers()).filter((h) => ['x-tenant-id', 'x-caps', 'x-actor', 'x-client-id'].includes(h)),
    });
    if (mode === 'tenant_off') return route.fulfill(json({ ok: false, error: 'portal_summary_not_enabled' }));
    if (url.pathname.endsWith('/changes')) return route.fulfill(json({ ok: true, rows: CHANGES, next_cursor: null }));
    return route.fulfill(
      json({
        ok: true,
        period: 'month',
        sections: [
          { key: 'what_changed', text: '2 thay đổi đã được thực hiện trong kỳ.' },
          { key: 'why', text: null },
          { key: 'result', text: null },
          { key: 'next_step', text: '1 đề xuất đang được đội ngũ xem xét.' },
        ],
        counts: { accepted: 2, pending: 1 },
      }),
    );
  });
  return {
    calls,
    clean: (allow: number[] = []) =>
      errors.filter((line) => !allow.some((code) => line.includes('Failed to load resource') && line.includes(`status of ${code}`))),
  };
}

export function record(row: Record<string, string>) {
  fs.mkdirSync(OUT, { recursive: true });
  const all = fs.existsSync(RESULTS) ? (JSON.parse(fs.readFileSync(RESULTS, 'utf8')) as Array<Record<string, string>>) : [];
  fs.writeFileSync(RESULTS, `${JSON.stringify([...all.filter((r) => r.state !== row.state), row], null, 2)}\n`);
}

export async function shots(page: Page, name: string) {
  fs.mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, `${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), 'tràn ngang ở 390').toBeLessThanOrEqual(391);
  // Thanh tab dưới (fixed) che nội dung khi chụp cả trang: ẩn tạm lúc chụp.
  const hide = await page.addStyleTag({ content: '.portal-mobile-bottom-nav{display:none !important}' });
  await page.screenshot({ path: path.join(OUT, `${name}-390.png`), fullPage: true });
  await hide.evaluate((node) => (node as HTMLElement).remove());
  await page.setViewportSize({ width: 1440, height: 900 });
  return { s1440: `${name}-1440.png`, s390: `${name}-390.png` };
}

/** Khách không thấy người duyệt, rủi ro, policy, mức tự chủ, lỗi nội bộ hay chữ kỹ thuật. */
export async function expectSafe(page: Page) {
  const main = await page.locator('main').innerText();
  expect(main).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  expect(main).not.toMatch(/\bR[1-4]\b|\bL[0-3]\b|approver|người duyệt:|policy|trust|llm|ALLOW_AUTO|portal_summary|Internal Server Error|kill/i);
  expect(await page.getByRole('button').allInnerTexts()).not.toContainEqual(expect.stringMatching(/meta|áp dụng|duyệt|hoàn tác/i));
}
