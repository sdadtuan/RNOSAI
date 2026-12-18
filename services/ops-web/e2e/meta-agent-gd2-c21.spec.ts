import { expect, test, type Page } from '@playwright/test';
import {
  CLIENT_A1,
  CLIENT_A2,
  TENANT_A_TOKEN,
  TENANT_B_TOKEN,
  login,
  mockInsightsApi,
  param,
  shotBoth,
  shotPath,
  type C21Options,
  type Persona,
} from './meta-agent-gd2-c21.helpers';

type PageDef = { name: string; route: string; api: string; ready: string };
const PAGES: PageDef[] = [
  { name: 'trust', route: '/meta/agent/trust', api: '/trust', ready: 'Trust Score' },
  { name: 'shadow', route: '/meta/agent/shadow', api: '/shadow', ready: 'Đề xuất shadow' },
  { name: 'backtest', route: '/meta/agent/backtest', api: '/backtest', ready: 'Lần chạy backtest' },
  { name: 'agent-health', route: '/meta/agent/agent-health', api: '/agent-health', ready: 'Vòng chạy gần đây' },
  { name: 'chat', route: '/meta/agent/chat', api: '/chat', ready: 'Hạn mức chat của bạn' },
  { name: 'memory', route: '/meta/agent/memory', api: '/memory', ready: 'Bộ nhớ khách' },
  { name: 'report-client', route: '/meta/agent/reports/client', api: '/reports/client', ready: '' },
];

const bodyText = async (page: Page) => (await page.locator('body').innerText()) ?? '';
const alertBox = (page: Page) => page.locator('[role="alert"]:not(#__next-route-announcer__)');

async function expectNoPii(page: Page) {
  const text = await bodyText(page);
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  expect(text).not.toMatch(/(?:\+?84|0)[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{3}/);
  expect(text).not.toContain('ALLOW_AUTO');
  expect(await page.content()).not.toContain(TENANT_A_TOKEN);
}

async function expectNoOverflow(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(391);
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function open(page: Page, persona: Persona, route: string, options: C21Options = {}, token = TENANT_A_TOKEN) {
  await login(page, persona, token);
  const calls = await mockInsightsApi(page, options);
  await page.goto(route);
  return calls;
}

async function ready(page: Page, def: PageDef) {
  if (def.ready) await expect(page.getByRole('table', { name: def.ready })).toBeVisible();
  else await expect(page.getByLabel('Khách', { exact: true })).toBeVisible();
}

test.describe('Trust Score', () => {
  test('luồng chính: thành phần, cỡ mẫu, ngưỡng thiếu là "Chưa chốt", không tự nâng mức', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', '/meta/agent/trust');
    const table = page.getByRole('table', { name: 'Trust Score' });
    await expect(table).toBeVisible();
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table.getByText('Chưa chốt').first()).toBeVisible();
    await expect(table.getByText('62%')).toBeVisible();
    await expect(table.getByText('(n = 13)')).toBeVisible();
    const thresholds = page.getByTestId('maa-thresholds');
    await expect(thresholds).toContainText(`Số quyết định tối thiểu: ${param('trust_score.min_decisions')}`);
    await expect(thresholds).toContainText('Tỷ lệ chấp nhận tối thiểu: Chưa chốt');
    await expect(page.getByTestId('maa-not-executed')).toContainText('không tự nâng mức tự chủ');
    await expectNoPii(page);
    expect(calls.requests.every((r) => r.forged.length === 0 && r.method === 'GET')).toBe(true);
    await shotBoth(page, 'trust');
    await expectNoOverflow(page);
  });

  test('approver_a1 chỉ thấy A1; lọc khách đi qua tham số truy vấn, máy chủ lọc', async ({ page }) => {
    const calls = await open(page, 'approver_a1', '/meta/agent/trust');
    await expect(page.getByRole('table', { name: 'Trust Score' }).getByRole('row')).toHaveCount(2);
    await expect(page.getByText('Khách mẫu A2')).toHaveCount(0);
    await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A1);
    await expect.poll(() => calls.requests.some((r) => r.query.includes(`client_id=${CLIENT_A1}`))).toBe(true);
  });

  test('tenant B chỉ thấy tenant B', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/trust', {}, TENANT_B_TOKEN);
    await expect(page.getByRole('table', { name: 'Trust Score' })).toContainText('Khách mẫu B1');
    await expect(page.getByText('Khách mẫu A1')).toHaveCount(0);
  });
});

test.describe('Shadow, Backtest', () => {
  test('shadow: đồng thuận chỉ tính trên đề xuất đã có quyết định thật, kèm cỡ mẫu', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/shadow');
    await expect(page.getByRole('table', { name: 'Đề xuất shadow' }).getByRole('row')).toHaveCount(4);
    await expect(page.getByText('50% (n = 2)')).toBeVisible();
    await expect(page.getByText('Chưa có quyết định thật')).toBeVisible();
    await expect(page.getByTestId('maa-thresholds')).toContainText('Tỷ lệ đồng thuận tối thiểu: Chưa chốt');
    await expectNoPii(page);
    await shotBoth(page, 'shadow');
    await expectNoOverflow(page);
  });

  test('backtest: chỉ đọc, kết quả và bước chưa chốt hiện "Chưa chốt", không có nút chạy', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', '/meta/agent/backtest');
    const table = page.getByRole('table', { name: 'Lần chạy backtest' });
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table.getByText('Chưa chốt').first()).toBeVisible();
    await expect(page.getByTestId('maa-thresholds')).toContainText('Bước replay: Chưa chốt');
    await expect(page.getByTestId('maa-thresholds')).toContainText('Số bước tối đa: Chưa chốt');
    await expect(page.getByRole('button', { name: /chạy/i })).toHaveCount(0);
    expect(calls.requests.every((r) => r.method === 'GET')).toBe(true);
    await shotBoth(page, 'backtest');
    await expectNoOverflow(page);
  });
});

test.describe('Sức khoẻ agent', () => {
  test('admin: vòng chạy, vai trò, Verifier chặn, chi phí LLM theo vai trò; không tên mô hình, không id người', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/agent-health');
    await expect(page.getByRole('table', { name: 'Vòng chạy gần đây' })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Verifier' })).toContainText('digest');
    await expect(page.getByRole('table', { name: 'Chi phí LLM theo vai trò' })).toContainText('$1.25');
    await expect(page.getByText(`trần $${Number(param('llm.tenant_monthly_cap_usd')).toFixed(2)}`)).toBeVisible();
    expect(await bodyText(page)).not.toMatch(/claude|haiku|sonnet|opus|gpt|gemini/i);
    await expectNoPii(page);
    await shotBoth(page, 'agent-health');
    await expectNoOverflow(page);
  });

  test('approver không có meta_agent:configure: báo thiếu quyền', async ({ page }) => {
    await open(page, 'approver', '/meta/agent/agent-health');
    await expect(page.getByTestId('maa-forbidden')).toContainText('Thiếu quyền xem sức khoẻ agent');
  });
});

test.describe('Chat', () => {
  test('media_buyer: hạn mức 25 USD/tháng từ tham số, mô hình giả, không có chỗ chọn mô hình, không ghi gì', async ({ page }) => {
    const calls = await open(page, 'media_buyer', '/meta/agent/chat', { chatRatio: 0.75 });
    const quota = page.getByRole('table', { name: 'Hạn mức chat của bạn' });
    await expect(quota).toContainText(`$${Number((param('agents.role_monthly_cap_usd') as Record<string, string>).media_buyer).toFixed(2)}`);
    await expect(quota).toContainText('Cảnh báo');
    await expect(page.getByLabel(/mô hình/i)).toHaveCount(0);
    expect(await bodyText(page)).not.toMatch(/claude|haiku|sonnet|opus/i);
    await page.getByRole('button', { name: 'Hỏi' }).click();
    await expect(alertBox(page)).toContainText('Nhập câu hỏi.');
    await page.getByLabel('Câu hỏi').fill('Tổng quan khách tháng này?');
    await page.getByRole('button', { name: 'Hỏi' }).click();
    await expect(page.getByTestId('maa-chat-answer')).toContainText('mô hình giả');
    await expect(page.getByTestId('maa-chat-answer')).not.toContainText('Đề xuất đang chờ duyệt');
    const post = calls.requests.find((r) => r.method === 'POST')!;
    expect(Object.keys(post.body ?? {}).sort()).toEqual(['question']);
    expect(calls.requests.every((r) => r.forged.length === 0)).toBe(true);
    await shotBoth(page, 'chat');
    await expectNoOverflow(page);
  });

  test('hết hạn mức (100%): nút Hỏi tắt, trạng thái "Đã hết hạn mức"', async ({ page }) => {
    await open(page, 'approver', '/meta/agent/chat', { chatRatio: 1 });
    await expect(page.getByRole('table', { name: 'Hạn mức chat của bạn' })).toContainText('Đã hết hạn mức');
    await expect(page.getByRole('button', { name: 'Hỏi' })).toBeDisabled();
    await shotBoth(page, 'chat-quota-stopped');
  });
});

test.describe('Bộ nhớ khách', () => {
  test('admin: lọc khách ở máy chủ; media_buyer không thấy loại "Quyết định đã có"', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', '/meta/agent/memory');
    await expect(page.getByRole('table', { name: 'Bộ nhớ khách' }).getByRole('row')).toHaveCount(4);
    await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A2);
    await expect.poll(() => calls.requests.some((r) => r.query.includes(`client_id=${CLIENT_A2}`))).toBe(true);
    await expect(page.getByRole('table', { name: 'Bộ nhớ khách' }).getByRole('row')).toHaveCount(2);
    await expectNoPii(page);
    await page.getByLabel('Khách', { exact: true }).selectOption('');
    await shotBoth(page, 'memory');
    await expectNoOverflow(page);
  });

  test('media_buyer chỉ khách được phân công, không có quyết định', async ({ page }) => {
    await open(page, 'media_buyer', '/meta/agent/memory');
    const table = page.getByRole('table', { name: 'Bộ nhớ khách' });
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table).not.toContainText('Quyết định đã có');
    await expect(page.getByLabel('Loại').locator('option', { hasText: 'Quyết định đã có' })).toHaveCount(0);
    await expect(page.getByText('Khách mẫu A2')).toHaveCount(0);
  });
});

test.describe('Báo cáo khách', () => {
  test('theo mẫu report-client: A4 white-label, Tóm tắt, 4 phần, Verifier, hiệu quả agent; không bịa số', async ({ page }) => {
    const calls = await open(page, 'approver', '/meta/agent/reports/client');
    await expect(page.getByTestId('maa-empty')).toContainText('Chọn một khách');
    await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A1);
    const a4 = page.getByTestId('maa-report-a4');
    await expect(a4.getByRole('heading', { level: 1 })).toHaveText('Báo cáo tuần 07/12 – 13/12/2026');
    await expect(a4).toContainText('Agency Mẫu · gửi Khách mẫu A1');
    await expect(a4).toContainText('Verifier: chưa kiểm báo cáo này');
    await expect(a4).not.toContainText('số khớp');
    const summary = a4.getByRole('table', { name: 'Tóm tắt chỉ số' });
    await expect(summary.getByRole('row', { name: /Chi tiêu/ })).toContainText('452.300.000 ₫');
    await expect(summary.getByRole('row', { name: /Chi tiêu/ })).toContainText('417.200.000 ₫');
    await expect(summary.getByRole('row', { name: /Lead \(CRM\)/ })).toContainText('1.197');
    await expect(summary.getByRole('row', { name: /^CPL/ })).toContainText('377.861 ₫');
    await expect(summary.getByRole('row', { name: /CPQL/ })).toContainText('Chưa chốt');
    await expect(summary.getByRole('row', { name: /Doanh thu/ })).toContainText('Chưa đủ dữ liệu');
    const changes = a4.getByRole('table', { name: 'Tuần này đã đổi gì' });
    for (const head of ['Đối tượng', 'Cũ → mới', 'Lý do', 'Ai làm']) await expect(changes.getByRole('columnheader', { name: head })).toBeVisible();
    await expect(changes).toContainText('5.000.000 ₫ → 4.600.000 ₫');
    await expect(changes).toContainText('Đang chạy → Tạm dừng');
    await expect(changes).toContainText('Chi tiền nhưng chưa có lead');
    await expect(changes).toContainText('làm thủ công');
    await expect(a4.getByRole('heading', { name: '2. Vì sao' })).toBeVisible();
    await expect(a4.getByText('Chỉ báo yếu · mức tin cậy thấp')).toBeVisible();
    await expect(page.getByTestId('maa-report-result')).toContainText('Chưa đủ dữ liệu');
    await expect(page.getByTestId('maa-report-result')).toContainText('không chứng minh nhân quả');
    await expect(page.getByTestId('maa-report-next')).toContainText('cmp_000203');
    await expect(page.getByTestId('maa-report-effect')).toContainText('66.7% (n = 3)');
    await expect(a4).not.toContainText('Trust Score');
    await expect(page.getByRole('button', { name: 'In / Lưu PDF (A4)' })).toBeVisible();
    expect(calls.requests.some((r) => r.query.includes(`client_id=${CLIENT_A1}`))).toBe(true);
    expect(calls.requests.every((r) => r.method === 'GET')).toBe(true);
    await expectNoPii(page);
    await shotBoth(page, 'report-client');
    await expectNoOverflow(page);
  });

  test('khách chưa có số liệu tuần: mọi ô là "Chưa đủ dữ liệu"/"Chưa chốt", không có dòng thay đổi', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/reports/client');
    await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A2);
    const a4 = page.getByTestId('maa-report-a4');
    await expect(a4.getByRole('table', { name: 'Tóm tắt chỉ số' })).not.toContainText('₫');
    await expect(page.getByTestId('maa-report-no-changes')).toBeVisible();
    await expect(page.getByTestId('maa-report-next-empty')).toBeVisible();
    await expect(page.getByTestId('maa-report-why')).toHaveText('Chưa đủ dữ liệu');
    await shotBoth(page, 'report-client-no-data');
  });

  test('bản in: ẩn nút in, bộ lọc, khối nội bộ, menu; chỉ còn trang A4', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/reports/client');
    await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A1);
    await expect(page.getByTestId('maa-report-a4')).toBeVisible();
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByRole('button', { name: 'In / Lưu PDF (A4)' })).toBeHidden();
    await expect(page.getByTestId('maa-report-internal')).toBeHidden();
    await expect(page.getByLabel('Khách', { exact: true })).toBeHidden();
    await expect(page.getByTestId('maa-report-a4')).toBeVisible();
    await page.screenshot({ path: shotPath('report-client-print-1440.png'), fullPage: true });
    await page.emulateMedia({ media: 'screen' });
  });
});

test.describe('Điểm review C21', () => {
  test('390: bảng rộng có dấu "Vuốt ngang để xem thêm" (Trust, Bộ nhớ, Chat, Backtest)', async ({ page }) => {
    for (const [route, table, name] of [
      ['/meta/agent/trust', 'Trust Score', 'trust'],
      ['/meta/agent/memory', 'Bộ nhớ khách', 'memory'],
      ['/meta/agent/chat', 'Hạn mức chat của bạn', 'chat'],
      ['/meta/agent/backtest', 'Lần chạy backtest', 'backtest'],
    ] as const) {
      await open(page, 'admin_tenant', route);
      await expect(page.getByRole('table', { name: table })).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      const frame = page.getByTestId('maa-scroll').filter({ has: page.getByRole('table', { name: table }) });
      await expect(frame).toHaveAttribute('data-more', '1');
      await expect(frame.getByText('Vuốt ngang để xem thêm →')).toBeVisible();
      await frame.evaluate((node) => node.scrollIntoView());
      await page.screenshot({ path: shotPath(`${name}-scroll-hint-390.png`) });
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(frame).toHaveAttribute('data-more', '0');
    }
  });

  test('cột ngày không xuống dòng ở 390', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/trust');
    await page.setViewportSize({ width: 390, height: 844 });
    const cell = page.getByRole('table', { name: 'Trust Score' }).locator('td.maa-nowrap').first();
    await expect(cell).toBeVisible();
    const lines = await cell.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set(Array.from(range.getClientRects()).map((rect) => Math.round(rect.top))).size;
    });
    expect(await cell.evaluate((node) => getComputedStyle(node).whiteSpace)).toBe('nowrap');
    expect(lines).toBe(1);
  });

  test('lỗi 500 không hiện "(Internal Server Error)"', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/trust', { failFirst: ['/trust'] });
    await expect(page.getByTestId('maa-load-error')).toBeVisible();
    expect(await bodyText(page)).not.toMatch(/Internal Server Error|\(\w+ \w+ Error\)/);
  });

  test('ghi chú Trust viết hoa chữ đầu', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/trust');
    const table = page.getByRole('table', { name: 'Trust Score' });
    await expect(table.getByText('Chưa đủ 30 quyết định')).toBeVisible();
    await expect(table.getByText('chưa đủ 30 quyết định', { exact: true })).toHaveCount(0);
  });

  test('Bộ nhớ khách: client_viewer bị chặn ở nhóm Meta Ads Agent', async ({ page }) => {
    const calls = await open(page, 'client_viewer', '/meta/agent/memory');
    await expect(page.getByText('Thiếu quyền xem Meta Ads Agent.')).toBeVisible();
    await expect(page.getByRole('table', { name: 'Bộ nhớ khách' })).toHaveCount(0);
    expect(calls.requests.filter((r) => r.path === '/memory')).toHaveLength(0);
    await shotBoth(page, 'memory-no-permission');
  });
});

test.describe('Dashboard GĐ2 ở trang riêng /meta/agent/dashboard', () => {
  test('/meta/agent không còn thẻ GĐ2; dashboard riêng có số đề xuất, tỷ lệ chấp nhận, Trust Score, chi phí LLM (admin)', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', '/meta/agent');
    await expect(page.getByRole('link', { name: 'Mục tiêu KPI' })).toBeVisible();
    await expect(page.getByTestId('maa-gd2-card')).toHaveCount(0);
    expect(calls.requests.filter((r) => r.path === '/dashboard-card')).toHaveLength(0);
    await shotBoth(page, 'hub-after', 'gd2-c22');
    await page.goto('/meta/agent/dashboard');
    const card = page.getByTestId('maa-gd2-card');
    await expect(card).toContainText('Đề xuất tháng này (2 chờ duyệt)');
    await expect(card).toContainText('66.7% (n = 3)');
    await expect(card).toContainText('Chi phí LLM tháng');
    await expect(page.getByTestId('maa-gd2-links')).toContainText('Trust Score');
    await expect(page.getByRole('button', { name: /duyệt|áp dụng|gửi|chạy/i })).toHaveCount(0);
    expect(calls.requests.every((r) => r.method === 'GET' && r.forged.length === 0)).toBe(true);
    await expectNoPii(page);
    await shotBoth(page, 'dashboard', 'gd2-c22');
    await expectNoOverflow(page);
  });

  test('dữ liệu rỗng: tỷ lệ và Trust Score là "Chưa chốt"', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/dashboard', { empty: true });
    const card = page.getByTestId('maa-gd2-card');
    await expect(card).toContainText('Chưa chốt (n = 0)');
    await expect(card).toContainText('Trust Score đã có điểm');
    await shotBoth(page, 'dashboard-empty', 'gd2-c22');
  });

  test('approver: không có chi phí LLM', async ({ page }) => {
    await open(page, 'approver', '/meta/agent/dashboard');
    await expect(page.getByTestId('maa-gd2-card')).toContainText('Tỷ lệ chấp nhận');
    await expect(page.getByTestId('maa-gd2-card')).not.toContainText('Chi phí LLM');
  });

  test('media_buyer: thiếu quyền, không lộ số đề xuất; lỗi, thử lại; cờ máy chủ tắt', async ({ page }) => {
    await open(page, 'media_buyer', '/meta/agent/dashboard');
    await expect(page.getByTestId('maa-forbidden')).toBeVisible();
    await expect(page.getByTestId('maa-gd2-card')).toHaveCount(0);
    await shotBoth(page, 'dashboard-no-permission', 'gd2-c22');
    const calls = await open(page, 'admin_tenant', '/meta/agent/dashboard', { failFirst: ['/dashboard-card'] });
    await expect(page.getByTestId('maa-load-error')).toBeVisible();
    await shotBoth(page, 'dashboard-error', 'gd2-c22');
    calls.heal();
    await page.getByRole('button', { name: 'Thử lại' }).click();
    await expect(page.getByTestId('maa-gd2-card')).toBeVisible();
    await open(page, 'admin_tenant', '/meta/agent/dashboard', { flagOff: ['/dashboard-card'] });
    await expect(page.getByTestId('maa-feature-off')).toBeVisible();
    await shotBoth(page, 'dashboard-flag-off', 'gd2-c22');
  });
});

test.describe('Trạng thái chung mọi trang', () => {
  for (const def of PAGES) {
    test(`${def.name}: rỗng, lỗi + thử lại, cờ máy chủ tắt`, async ({ page }) => {
      if (def.name !== 'report-client' && def.name !== 'chat') {
        await open(page, 'admin_tenant', def.route, { empty: true });
        if (def.name === 'agent-health') await expect(page.getByText('Chưa có vòng chạy nào.')).toBeVisible();
        else await expect(page.getByTestId('maa-empty')).toBeVisible();
        await shotBoth(page, `${def.name}-empty`);
      }
      const calls = await open(page, 'admin_tenant', def.route, { failFirst: [def.api] });
      await expect(page.getByTestId('maa-load-error')).toBeVisible();
      await shotBoth(page, `${def.name}-error`);
      calls.heal();
      await page.getByRole('button', { name: 'Thử lại' }).click();
      await ready(page, def);

      await open(page, 'admin_tenant', def.route, { flagOff: [def.api] });
      await expect(page.getByTestId('maa-feature-off')).toBeVisible();
      await shotBoth(page, `${def.name}-flag-off`);
    });
  }

  for (const def of PAGES.filter((p) => ['trust', 'shadow', 'backtest', 'agent-health', 'report-client'].includes(p.name))) {
    test(`${def.name}: media_buyer và account_manager thiếu quyền (không thấy đề xuất)`, async ({ page }) => {
      for (const persona of ['media_buyer', 'account_manager'] as Persona[]) {
        await open(page, persona, def.route);
        await expect(page.getByTestId('maa-forbidden')).toBeVisible();
        expect(await bodyText(page)).not.toContain('Khách mẫu A1');
      }
      await shotBoth(page, `${def.name}-no-permission`);
    });
  }

  test('client_viewer không vào được nhóm Meta Ads Agent', async ({ page }) => {
    await open(page, 'client_viewer', '/meta/agent/chat');
    await expect(page.getByText('Thiếu quyền xem Meta Ads Agent.')).toBeVisible();
    await shotBoth(page, 'chat-no-permission');
  });

  test('menu có các mục C21', async ({ page }) => {
    await open(page, 'admin_tenant', '/meta/agent/trust');
    await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
    for (const label of ['Trust Score', 'Shadow', 'Backtest', 'Sức khoẻ agent', 'Chat với agent', 'Bộ nhớ khách', 'Báo cáo khách', 'Dashboard agent']) {
      await expect(page.locator('.ops-nav-drawer-link', { hasText: label }).first()).toBeVisible();
    }
    await page.locator('.ops-nav-drawer-link', { hasText: 'Chat với agent' }).first().click();
    await expect(page).toHaveURL(/\/meta\/agent\/chat$/);
  });
});
