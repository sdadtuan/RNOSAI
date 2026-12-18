import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { CLIENT_A2, CLIENT_B1, TENANT_A_TOKEN, login, mockRecommendationApi, type Persona } from './meta-agent-gd2-c19.helpers';
import { mockConsoleApi } from './meta-agent-gd2-c20.helpers';
import { CLIENT_A1, mockCrmHub, mockInsightsApi } from './meta-agent-gd2-c21.helpers';

/**
 * GĐ2 C22 UI-QA: mọi trang GĐ2 (C19, C20, C21, dashboard) ở 1440 và 390. Mỗi trang dùng đúng bộ API giả của
 * đợt làm ra nó (máy chủ giả tính tenant, khách và quyền từ token). Không gọi mạng thật.
 */
type Group = 'c19' | 'c20' | 'c21';
type State = 'empty' | 'error' | 'flagOff';
type PageDef = {
  key: string;
  route: string;
  group: Group;
  ready: (page: Page) => Promise<void>;
  /** Vai trò được xem; vai trò khác phải thấy thông báo thiếu quyền. */
  allowed: Persona[];
  /** Tiền hiện trên trang (định dạng Việt Nam). */
  money?: RegExp;
  /** Trang có giá trị null phải hiện "Chưa chốt". */
  nullText?: boolean;
  /** Bước dựng dữ liệu riêng sau khi tải (chọn khách...). */
  prepare?: (page: Page) => Promise<void>;
};

const OUT = path.resolve(__dirname, '../../../docs/qa/gd2-c22');
const RESULTS = path.join(OUT, 'uiqa-results.json');
const table = (name: string) => async (page: Page) => {
  await expect(page.getByRole('table', { name }).first()).toBeVisible();
};

const PAGES: PageDef[] = [
  { key: 'recommendations', route: '/meta/agent/recommendations', group: 'c19', ready: table('Đề xuất của agent'), allowed: ['admin_tenant', 'approver'], money: /\d{1,3}(\.\d{3})+ → \d{1,3}(\.\d{3})+ ₫/, nullText: true },
  { key: 'approvals', route: '/meta/agent/approvals', group: 'c19', ready: table('Đề xuất chờ duyệt'), allowed: ['admin_tenant', 'approver'], money: /\d{1,3}(\.\d{3})+ → \d{1,3}(\.\d{3})+ ₫/ },
  { key: 'settings', route: '/meta/agent/settings', group: 'c20', ready: table('Mức tự chủ'), allowed: ['admin_tenant', 'approver', 'media_buyer'] },
  { key: 'preflight', route: '/meta/agent/preflight', group: 'c20', ready: table('Kết quả pre-flight'), allowed: ['admin_tenant', 'approver', 'account_manager'], nullText: true },
  {
    key: 'audit-full',
    route: '/meta/agent/audit',
    group: 'c20',
    ready: async (page) => {
      await expect(page.getByTestId('maa-audit-full').getByRole('table', { name: 'Phát hiện AUD đầy đủ' })).toBeVisible();
    },
    allowed: ['admin_tenant'],
    nullText: true,
  },
  { key: 'trust', route: '/meta/agent/trust', group: 'c21', ready: table('Trust Score'), allowed: ['admin_tenant', 'approver'], nullText: true },
  { key: 'shadow', route: '/meta/agent/shadow', group: 'c21', ready: table('Đề xuất shadow'), allowed: ['admin_tenant', 'approver'], nullText: true },
  { key: 'backtest', route: '/meta/agent/backtest', group: 'c21', ready: table('Lần chạy backtest'), allowed: ['admin_tenant', 'approver'], nullText: true },
  { key: 'agent-health', route: '/meta/agent/agent-health', group: 'c21', ready: table('Vòng chạy gần đây'), allowed: ['admin_tenant'] },
  { key: 'chat', route: '/meta/agent/chat', group: 'c21', ready: table('Hạn mức chat của bạn'), allowed: ['admin_tenant', 'approver', 'media_buyer', 'account_manager'] },
  { key: 'memory', route: '/meta/agent/memory', group: 'c21', ready: table('Bộ nhớ khách'), allowed: ['admin_tenant', 'approver', 'media_buyer', 'account_manager'], nullText: true },
  {
    key: 'report-client',
    route: '/meta/agent/reports/client',
    group: 'c21',
    ready: async (page) => {
      await expect(page.getByTestId('maa-report-a4')).toBeVisible();
    },
    prepare: async (page) => {
      await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A1);
    },
    allowed: ['admin_tenant', 'approver'],
    money: /\d{1,3}(\.\d{3})+ ₫/,
    nullText: true,
  },
  {
    key: 'dashboard',
    route: '/meta/agent/dashboard',
    group: 'c21',
    ready: async (page) => {
      await expect(page.getByTestId('maa-gd2-card')).toBeVisible();
    },
    allowed: ['admin_tenant', 'approver'],
  },
];

const PERSONAS: Persona[] = ['admin_tenant', 'approver', 'media_buyer', 'account_manager', 'client_viewer'];

/** Trạng thái đặc biệt theo từng bộ API giả. */
async function install(page: Page, def: PageDef, state?: State) {
  if (def.group === 'c19') {
    if (state === 'empty') return mockRecommendationApi(page, { rowsByToken: { [TENANT_A_TOKEN]: [] } });
    if (state === 'error') return mockRecommendationApi(page, { listStatus: 500, listBody: { message: 'Internal Server Error' } });
    if (state === 'flagOff') return mockRecommendationApi(page, { listBody: { ok: false, error: 'recommendations_disabled' } });
    return mockRecommendationApi(page);
  }
  if (def.group === 'c20') {
    const area = def.key === 'settings' ? 'settings' : def.key === 'preflight' ? 'preflight' : 'audit';
    const failPath = def.key === 'settings' ? '/settings/autonomy' : def.key === 'preflight' ? '/preflight' : '/audit-full';
    if (state === 'empty') return mockConsoleApi(page, { empty: true });
    if (state === 'error') return mockConsoleApi(page, { failFirst: [failPath] });
    if (state === 'flagOff') return mockConsoleApi(page, { flagOff: [area] });
    return mockConsoleApi(page);
  }
  const api = def.key === 'dashboard' ? '/dashboard-card' : def.key === 'report-client' ? '/reports/client' : `/${def.key}`;
  if (state === 'empty') return mockInsightsApi(page, { empty: true });
  if (state === 'error') return mockInsightsApi(page, { failFirst: [api] });
  if (state === 'flagOff') return mockInsightsApi(page, { flagOff: [api] });
  return mockInsightsApi(page);
}

type Requests = Array<{ url: string; headers: Record<string, string> }>;
/** API của GĐ2. Khung GĐ1 (trang Audit gốc) vẫn gửi header X-Tenant-Id/X-Caps; không xử lý ở C22 (giữ thiết kế C21 §6). */
const GD2_API = /\/api\/v1\/meta-agent\/(recommendations|settings|preflight|audit-full|trust|shadow|backtest|agent-health|chat|memory|reports\/client|dashboard-card)/;
const gd2 = (requests: Requests) => requests.filter((r) => GD2_API.test(r.url));

/** Ghi lỗi console, lỗi trang và mọi lời gọi /api để kiểm sau. `allowStatus` bỏ qua dòng "Failed to load resource" của mã đó. */
function watch(page: Page) {
  const errors: string[] = [];
  const requests: Requests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') errors.push(`${msg.type()}: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('request', (req) => {
    if (req.url().includes('/api/')) requests.push({ url: req.url(), headers: req.headers() });
  });
  return {
    errors,
    requests,
    clean(allowStatus: number[] = []) {
      return errors.filter((line) => {
        if (allowStatus.some((code) => line.includes('Failed to load resource') && line.includes(`status of ${code}`))) return false;
        // Cảnh báo có sẵn của khung Next dev, không thuộc trang GĐ2.
        if (/Download the React DevTools|\[Fast Refresh\]|webpack-hmr|HMR/.test(line)) return false;
        return true;
      });
    },
  };
}

async function open(page: Page, def: PageDef, persona: Persona = 'admin_tenant', state?: State, query = '') {
  await login(page, persona);
  const calls = await install(page, def, state);
  const seen = watch(page);
  await page.goto(`${def.route}${query}`);
  return { calls, seen };
}

const bodyText = async (page: Page) => (await page.locator('body').innerText()) ?? '';
const forbidden = (page: Page) =>
  page.locator('[data-testid="maa-forbidden"], [role="alert"]:not(#__next-route-announcer__), .error').filter({ hasText: /Thiếu quyền/ }).first();

async function expectSafeScreen(page: Page) {
  const text = await bodyText(page);
  expect(text, 'email').not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  expect(text, 'số điện thoại').not.toMatch(/(?:\+?84|0)[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{3}/);
  expect(text).not.toContain('ALLOW_AUTO');
  expect(text, 'chữ tiếng Anh của mã lỗi HTTP').not.toMatch(/Internal Server Error|Bad Request|Not Found\b/);
  expect(await page.content()).not.toContain(TENANT_A_TOKEN);
  const buttons = await page.getByRole('button').allInnerTexts();
  expect(buttons.filter((name) => /meta/i.test(name) && /(gửi|đẩy|áp dụng|ghi|cập nhật|đồng bộ|publish|sync|push)/i.test(name)), 'nút ghi lên Meta').toEqual([]);
  expect(buttons.filter((name) => /^(thực thi|execute|tự áp dụng|chạy ngay)/i.test(name.trim()))).toEqual([]);
}

async function expectNoOverflow(page: Page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width, 'tràn ngang ở 390').toBeLessThanOrEqual(391);
}

function record(row: Record<string, string>) {
  fs.mkdirSync(OUT, { recursive: true });
  const all = fs.existsSync(RESULTS) ? (JSON.parse(fs.readFileSync(RESULTS, 'utf8')) as Array<Record<string, string>>) : [];
  const next = all.filter((item) => !(item.page === row.page && item.state === row.state));
  next.push(row);
  fs.writeFileSync(RESULTS, `${JSON.stringify(next, null, 2)}\n`);
}

/** Chụp 1440 và 390 vào docs/qa/gd2-c22, kiểm tràn ngang ở 390. */
async function shots(page: Page, name: string, full = true) {
  fs.mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, `${name}-1440.png`), fullPage: full });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await expectNoOverflow(page);
  const hide = await page.addStyleTag({ content: '.rs-mobile-tabbar{display:none !important}' });
  await page.screenshot({ path: path.join(OUT, `${name}-390.png`), fullPage: full });
  await hide.evaluate((node) => node.remove());
  await page.setViewportSize({ width: 1440, height: 900 });
  return { s1440: `${name}-1440.png`, s390: `${name}-390.png` };
}

for (const def of PAGES) {
  test.describe(`UI-QA ${def.key}`, () => {
    test('luồng chính 1440/390: console sạch, không PII, tiền Việt Nam, "Chưa chốt", không ALLOW_AUTO, không nút ghi Meta', async ({ page }) => {
      const { seen } = await open(page, def);
      await def.prepare?.(page);
      await def.ready(page);
      await page.waitForTimeout(500);
      await expectSafeScreen(page);
      const text = await bodyText(page);
      if (def.money) expect(text, 'định dạng tiền').toMatch(def.money);
      expect(text, 'không có số kiểu 5,000,000').not.toMatch(/\b\d{1,3}(,\d{3}){2,}\b/);
      if (def.nullText) expect(text).toContain('Chưa chốt');
      for (const req of gd2(seen.requests)) {
        expect(Object.keys(req.headers).filter((h) => ['x-staff-caps', 'x-tenant-id', 'x-meta-tenant', 'x-actor', 'x-caps', 'x-client-id'].includes(h))).toEqual([]);
      }
      if (def.key !== 'dashboard') {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(300);
        const frames = page.locator('[data-testid="maa-scroll"][data-more="1"]');
        expect(await frames.count(), 'bảng rộng ở 390 có dấu vuốt ngang').toBeGreaterThan(0);
        await expect(frames.first().getByText('Vuốt ngang để xem thêm →')).toBeVisible();
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      const files = await shots(page, `uiqa-${def.key}`);
      expect(seen.clean(), 'console').toEqual([]);
      record({ page: def.route, state: 'luồng chính', ...files, result: 'đạt' });
    });

    test('vai trò: được xem thì thấy trang, không được xem thì thấy thông báo thiếu quyền và không có dữ liệu', async ({ page }) => {
      const blocked: string[] = [];
      for (const persona of PERSONAS) {
        const { seen } = await open(page, def, persona);
        if (def.allowed.includes(persona)) {
          await def.prepare?.(page);
          await def.ready(page);
        } else if (persona === 'client_viewer') {
          await expect(page.getByText('Thiếu quyền xem Meta Ads Agent.')).toBeVisible();
          expect(seen.requests.filter((r) => r.url.includes('/api/v1/meta-agent/'))).toEqual([]);
          blocked.push(persona);
        } else {
          await expect(forbidden(page)).toBeVisible();
          if (def.group !== 'c20') expect(await bodyText(page)).not.toContain('Khách mẫu A2');
          blocked.push(persona);
          if (blocked.length === 1) {
            const files = await shots(page, `uiqa-${def.key}-no-permission`, false);
            record({ page: def.route, state: `không quyền (${persona})`, ...files, result: 'đạt' });
          }
        }
        expect(seen.clean([403]), `console (${persona})`).toEqual([]);
      }
      if (!blocked.some((p) => p !== 'client_viewer')) {
        const { seen } = await open(page, def, 'client_viewer');
        await expect(page.getByText('Thiếu quyền xem Meta Ads Agent.')).toBeVisible();
        const files = await shots(page, `uiqa-${def.key}-no-permission`, false);
        record({ page: def.route, state: 'không quyền (client_viewer)', ...files, result: 'đạt' });
        expect(seen.clean()).toEqual([]);
      }
    });

    test('cách ly qua URL: tham số tenant/khách lạ trên URL không lộ dữ liệu tenant khác, không thành header', async ({ page }) => {
      const { seen } = await open(page, def, 'approver', undefined, `?tenant_id=tenant-b&client_id=${CLIENT_B1}`);
      if (def.allowed.includes('approver')) {
        await def.prepare?.(page);
        await def.ready(page);
      } else {
        await expect(forbidden(page)).toBeVisible();
      }
      const text = await bodyText(page);
      expect(text).not.toMatch(/Khách mẫu B1|tenant B|cmp_tenant_b|act_000099/);
      for (const req of gd2(seen.requests)) {
        expect(req.url).not.toContain('tenant_id=');
        expect(req.url).not.toContain(CLIENT_B1);
        expect(req.headers['x-tenant-id']).toBeUndefined();
      }
      if (def.allowed.includes('approver') && def.group !== 'c20') {
        const narrow = await open(page, def, 'approver_a1', undefined, `?client_id=${CLIENT_A2}`);
        await def.ready(page).catch(() => undefined);
        expect(await bodyText(page)).not.toContain('Khách mẫu A2');
        expect(narrow.seen.requests.every((r) => !r.url.includes(CLIENT_A2))).toBe(true);
      }
    });

    for (const state of ['empty', 'error', 'flagOff'] as State[]) {
      test(`trạng thái ${state} 1440/390: thông báo tiếng Việt, console sạch`, async ({ page }) => {
        const { seen } = await open(page, def, 'admin_tenant', state);
        if (state === 'empty') await def.prepare?.(page);
        if (state === 'error') {
          await expect(
            page.locator('[data-testid="maa-load-error"], [role="alert"]:not(#__next-route-announcer__)').filter({ hasText: /Không tải được/ }).first(),
          ).toBeVisible();
        } else if (state === 'flagOff') {
          await expect(page.getByTestId('maa-feature-off')).toBeVisible();
        } else if (def.key === 'agent-health') {
          await expect(page.getByText('Chưa có vòng chạy nào.')).toBeVisible();
        } else if (def.key === 'chat') {
          await expect(page.getByRole('table', { name: 'Hạn mức chat của bạn' })).toBeVisible();
        } else if (def.key === 'report-client') {
          await expect(page.getByTestId('maa-report-no-changes')).toBeVisible();
        } else if (def.key === 'dashboard') {
          await expect(page.getByTestId('maa-gd2-card')).toContainText('Chưa chốt');
        } else if (def.key === 'audit-full') {
          await expect(page.getByTestId('maa-audit-full').getByTestId('maa-empty')).toBeVisible();
        } else {
          await expect(page.locator('[data-testid^="maa-empty"]').first()).toBeVisible();
        }
        await page.waitForTimeout(300);
        await expectSafeScreen(page);
        const label = { empty: 'rỗng', error: 'lỗi', flagOff: 'cờ máy chủ tắt' }[state];
        const files = await shots(page, `uiqa-${def.key}-${state === 'flagOff' ? 'flag-off' : state}`, false);
        expect(seen.clean(state === 'error' ? [500] : []), 'console').toEqual([]);
        record({ page: def.route, state: label, ...files, result: 'đạt' });
      });
    }
  });
}

test('menu: mọi mục GĐ2 có mặt khi cờ bật', async ({ page }) => {
  await open(page, PAGES[0]);
  await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
  for (const label of ['Đề xuất & hành động', 'Hàng duyệt', 'Cài đặt agent', 'Pre-flight', 'Dashboard agent', 'Trust Score', 'Shadow', 'Backtest', 'Sức khoẻ agent', 'Chat với agent', 'Bộ nhớ khách', 'Báo cáo khách']) {
    await expect(page.locator('.ops-nav-drawer-link', { hasText: label }).first()).toBeVisible();
  }
});

async function crmShot(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await login(page, 'admin_tenant');
  await mockInsightsApi(page);
  await mockCrmHub(page);
  await page.goto('/meta/facebook-ads');
  await expect(page.getByRole('cell', { name: 'KH-A1' }).first()).toBeVisible();
  await page.waitForTimeout(500);
  const shot = await page.screenshot({ fullPage: false });
  await ctx.close();
  return shot;
}

test('ảnh đặt cạnh trang CRM đã tải đủ dữ liệu (/meta/facebook-ads)', async ({ browser }) => {
  const crm = await crmShot(browser);
  fs.writeFileSync(path.join(OUT, 'crm-facebook-ads-1440.png'), crm);
  for (const def of PAGES) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await open(page, def);
    await def.prepare?.(page);
    await def.ready(page);
    await page.waitForTimeout(500);
    const mine = await page.screenshot({ fullPage: false });
    await ctx.close();
    const compose = await browser.newContext({ viewport: { width: 2900, height: 960 } });
    const p = await compose.newPage();
    const src = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
    await p.setContent(`<body style="margin:0;background:#222;font:600 16px system-ui;color:#fff"><div style="display:flex;gap:12px;padding:8px">
      <figure style="margin:0"><figcaption style="padding:4px 0">CRM có sẵn: /meta/facebook-ads</figcaption><img style="width:1440px" src="${src(crm)}"></figure>
      <figure style="margin:0"><figcaption style="padding:4px 0">GĐ2: ${def.route}</figcaption><img style="width:1440px" src="${src(mine)}"></figure></div></body>`);
    await p.waitForTimeout(300);
    await p.screenshot({ path: path.join(OUT, `side-by-side-crm-${def.key}.png`) });
    await compose.close();
  }
});
