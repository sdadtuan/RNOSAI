import { expect, test, type Page } from '@playwright/test';
import {
  CLIENT_A1,
  CLIENT_A2,
  PARAM_COUNT,
  PARAM_LLM_COUNT,
  TENANT_A_TOKEN,
  TENANT_B_TOKEN,
  login,
  mockConsoleApi,
  shotBoth,
  type C20Options,
  type Persona,
} from './meta-agent-gd2-c20.helpers';

const SETTINGS = '/meta/agent/settings';
const PREFLIGHT = '/meta/agent/preflight';
const AUDIT = '/meta/agent/audit';

function alertBox(page: Page) {
  return page.locator('[role="alert"]:not(#__next-route-announcer__)');
}
const bodyText = async (page: Page) => (await page.locator('body').innerText()) ?? '';

async function expectNoPii(page: Page) {
  const text = await bodyText(page);
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  expect(text).not.toMatch(/(?:\+?84|0)[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{3}/);
  expect(text).not.toContain(TENANT_A_TOKEN);
  expect(text).not.toContain('ALLOW_AUTO');
  expect(await page.content()).not.toContain(TENANT_A_TOKEN);
}

async function open(page: Page, persona: Persona, route: string, options: C20Options = {}, token = TENANT_A_TOKEN) {
  await login(page, persona, token);
  const calls = await mockConsoleApi(page, options);
  await page.goto(route);
  return calls;
}

const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });

/* ------------------------------------------------------------------ Cài đặt agent */

test.describe('Cài đặt agent', () => {
  test('luồng chính: 6 tab, mức tự chủ, nhãn trên ô và lỗi dưới ô, L2 không tồn tại', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', SETTINGS);
    await expect(page.getByTestId('maa-not-executed')).toContainText('không gửi gì lên Meta');
    for (const name of ['Mức tự chủ', 'Playbook', 'Ghim', 'Tham số', 'Vai trò', 'LLM']) await expect(tab(page, name)).toBeVisible();
    const table = page.getByRole('table', { name: 'Mức tự chủ' });
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(table.getByText('Khách mẫu A1')).toBeVisible();
    await expect(table.locator('.meta-badge', { hasText: 'L0 · chỉ đề xuất' })).toBeVisible();
    await expect(table.locator('.meta-badge', { hasText: 'L1 · cần người duyệt' })).toBeVisible();
    // trình duyệt chỉ gửi Bearer, không gửi quyền hay tenant
    for (const request of calls.requests) {
      expect(request.forged).toEqual([]);
      expect(request.query).not.toContain('tenant');
    }
    // chỉ có L0 và L1 trong ô chọn mức
    const levelOptions = await page.locator('#aut-level option').allTextContents();
    expect(levelOptions).toHaveLength(2);
    expect(levelOptions.join(' ')).not.toMatch(/L2|L3|tự động/i);
    expect(await bodyText(page)).not.toContain('ALLOW_AUTO');

    // gửi form trống: lỗi nằm ngay dưới ô, nhãn nằm trên ô, chưa có lời gọi ghi nào
    await page.getByRole('button', { name: 'Lưu mức', exact: true }).click();
    await expect(page.locator('#aut-client-error')).toHaveText('Cần chọn khách.');
    await expect(page.locator('#aut-ad-error')).toHaveText('Cần nhập Ad account.');
    expect(await page.locator('label[for="aut-ad"]').textContent()).toBe('Ad account');
    const order = await page.evaluate(() => {
      const label = document.querySelector('label[for="aut-ad"]')!.getBoundingClientRect().top;
      const input = document.querySelector('#aut-ad')!.getBoundingClientRect().top;
      const error = document.querySelector('#aut-ad-error')!.getBoundingClientRect().top;
      return label < input && input < error;
    });
    expect(order).toBe(true);
    expect(calls.writes).toHaveLength(0);

    // đổi mức một dòng bằng nút nhanh
    await table.locator('tbody tr').nth(0).getByRole('button', { name: 'Đặt L1' }).click();
    await expect(page.getByTestId('maa-done')).toContainText('Đã đặt mức L1');
    expect(calls.writes).toHaveLength(1);
    expect(Object.keys(calls.writes[0].body ?? {}).sort()).toEqual(['ad_account_id', 'client_id', 'level']);
    await expect(table.locator('tbody tr').nth(0)).toContainText('L1 · cần người duyệt');

    // thêm Ad account mới qua form
    await page.locator('#aut-client').selectOption(CLIENT_A2);
    await page.locator('#aut-ad').fill('act_000777');
    await page.getByRole('button', { name: 'Lưu mức', exact: true }).click();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(table.getByText('act_000777')).toBeVisible();
    await expectNoPii(page);
    await shotBoth(page, 'settings-autonomy');
  });

  test('ad account sai định dạng bị chặn ngay ở form, nhật ký audit tắt thì không có nút ghi', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', SETTINGS);
    await page.locator('#aut-client').selectOption(CLIENT_A1);
    await page.locator('#aut-ad').fill('act 1; DROP');
    await page.getByRole('button', { name: 'Lưu mức', exact: true }).click();
    await expect(page.locator('#aut-ad-error')).toContainText('chỉ gồm chữ, số và dấu gạch dưới');
    expect(calls.writes).toHaveLength(0);

    const off = await page.context().newPage();
    await login(off, 'admin_tenant');
    await mockConsoleApi(off, { auditLog: false });
    await off.goto(SETTINGS);
    await expect(off.getByTestId('maa-audit-off')).toContainText('Nhật ký audit đang tắt');
    await expect(off.getByRole('button', { name: /^Đặt L/ })).toHaveCount(0);
    await expect(off.getByRole('button', { name: 'Lưu mức' })).toHaveCount(0);
    await shotBoth(off, 'settings-audit-log-off');
  });

  test('playbook: bật/tắt, thêm mới, mã sai bị chặn', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'Playbook').click();
    const table = page.getByRole('table', { name: 'Playbook' });
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(table.locator('.meta-badge.meta-badge--ok', { hasText: 'Bật' })).toBeVisible();
    await page.locator('#pb-client').selectOption(CLIENT_A1);
    await page.locator('#pb-code').fill('PB7');
    await page.getByRole('button', { name: 'Lưu playbook' }).click();
    await expect(page.locator('#pb-code-error')).toContainText('PB-01');
    expect(calls.writes).toHaveLength(0);
    await page.locator('#pb-code').fill('pb-07');
    await page.getByRole('button', { name: 'Lưu playbook' }).click();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(table.getByText('PB-07')).toBeVisible();
    expect(calls.writes[0].body).toMatchObject({ playbook_code: 'PB-07', enabled: true, max_level: 'L0' });
    await table.locator('tbody tr').filter({ hasText: 'PB-01' }).getByRole('button', { name: 'Tắt' }).click();
    await expect(table.locator('tbody tr').filter({ hasText: 'PB-01' })).toContainText('Tắt');
    await shotBoth(page, 'settings-playbooks');
  });

  test('ghim: thêm, ngày quá khứ bị chặn, bỏ ghim', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'Ghim').click();
    const table = page.getByRole('table', { name: 'Đối tượng đang ghim' });
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(table.getByText('Không thời hạn')).toBeVisible();
    await page.locator('#pin-client').selectOption(CLIENT_A1);
    await page.locator('#pin-object').fill('cmp_moi');
    await page.locator('#pin-until').fill('2020-01-01T10:00');
    await page.getByRole('button', { name: 'Ghim', exact: true }).click();
    await expect(page.locator('#pin-until-error')).toContainText('tương lai');
    expect(calls.writes).toHaveLength(0);
    await page.locator('#pin-until').fill('2099-01-01T10:00');
    await page.getByRole('button', { name: 'Ghim', exact: true }).click();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    expect(typeof calls.writes[0].body?.until_at).toBe('string');
    await table.locator('tbody tr').filter({ hasText: 'cmp_ghim_1' }).getByRole('button', { name: 'Bỏ ghim' }).click();
    await expect(table.locator('tbody tr')).toHaveCount(2);
    expect(calls.writes[1].method).toBe('DELETE');
    await shotBoth(page, 'settings-pins');
  });

  test('tham số: 132 dòng từ policy_params, "Chưa chốt" cho null, lọc theo tên, chỉ đọc', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'Tham số').click();
    const table = page.getByTestId('maa-param-group');
    await expect(table.locator('tbody tr')).toHaveCount(PARAM_COUNT);
    await expect(table.locator('tbody tr').filter({ hasText: 'risk.budget.max_abs_change_per_day' })).toContainText('Chưa chốt');
    await expect(table.locator('tbody tr').filter({ hasText: 'autonomy.max_level' })).toContainText('L1');
    await expect(table.getByRole('textbox')).toHaveCount(0);
    await page.locator('#param-filter').fill('autonomy.');
    expect(await table.locator('tbody tr').count()).toBeLessThan(PARAM_COUNT);
    await page.locator('#param-filter').fill('khong-co-tham-so-nay');
    await expect(page.getByTestId('maa-empty')).toBeVisible();
    await page.locator('#param-filter').fill('');
    await shotBoth(page, 'settings-params');
  });

  test('vai trò: bảng quyền chỉ đọc, câu hỏi cho chủ sở hữu, không có id người dùng', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'Vai trò').click();
    await expect(page.getByTestId('maa-open-question')).toContainText('R2/R3/R4');
    const templates = page.getByRole('table', { name: 'Quyền theo vai trò' });
    await expect(templates.locator('tbody tr').filter({ hasText: 'media_buyer' })).toContainText('meta_agent_autonomy:lower');
    await expect(page.getByRole('table', { name: 'Người được gán vai trò' }).locator('tbody tr')).toHaveCount(2);
    await expect(page.getByText('Nhân viên mẫu 1')).toBeVisible();
    expect(await bodyText(page)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    await shotBoth(page, 'settings-roles');
  });

  test('LLM: chi phí tháng, hạn mức, KHÔNG có chỗ chọn mô hình', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'LLM').click();
    await expect(page.locator('.rn-stat-card').filter({ hasText: 'Chi phí LLM tháng này' })).toContainText('$4.2500');
    await expect(page.getByRole('table', { name: 'Chi phí LLM theo vai trò' }).locator('tbody tr')).toHaveCount(1);
    await expect(page.getByTestId('maa-open-question')).toContainText('Không có chỗ chọn mô hình');
    await expect(page.getByRole('table', { name: 'Hạn mức LLM' })).toBeVisible();
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await expect(page.getByRole('radio')).toHaveCount(0);
    expect(await bodyText(page)).not.toMatch(/gpt|claude|gemini|grok/i);
    await shotBoth(page, 'settings-llm');
  });

  test('LLM tắt ở máy chủ: tab LLM biến mất', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS, { llmFlag: false });
    await expect(tab(page, 'Playbook')).toBeVisible();
    await expect(tab(page, 'LLM')).toHaveCount(0);
  });

  test('approver: thấy 4 tab, đổi mức được, không sửa playbook, không thấy tham số llm.*, không có tab Vai trò hay LLM', async ({ page }) => {
    await open(page, 'approver', SETTINGS);
    await expect(page.getByRole('tab')).toHaveCount(4);
    await expect(tab(page, 'Vai trò')).toHaveCount(0);
    await expect(tab(page, 'LLM')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Đặt L1' })).toBeVisible();
    await tab(page, 'Playbook').click();
    await expect(page.getByRole('table', { name: 'Playbook' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Lưu playbook' })).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'Playbook' }).getByText('Chỉ xem').first()).toBeVisible();
    await tab(page, 'Tham số').click();
    const rows = page.getByTestId('maa-param-group').locator('tbody tr');
    await expect(rows).toHaveCount(PARAM_COUNT - PARAM_LLM_COUNT);
    expect(PARAM_LLM_COUNT).toBeGreaterThan(0);
    expect(await bodyText(page)).not.toMatch(/\bllm\./);
  });

  test('media_buyer: chỉ hạ mức, không nâng, chỉ ghim', async ({ page }) => {
    const calls = await open(page, 'media_buyer', SETTINGS);
    await expect(page.getByTestId('maa-lower-only')).toContainText('chỉ được hạ mức');
    const options = await page.locator('#aut-level option').allTextContents();
    expect(options).toHaveLength(1);
    expect(options[0]).toContain('L0');
    // chỉ thấy khách được phân công (A1); A2 không xuất hiện
    const table = page.getByRole('table', { name: 'Mức tự chủ' });
    await expect(table.locator('tbody tr')).toHaveCount(1);
    expect(await bodyText(page)).not.toContain('Khách mẫu A2');
    // dòng L0 không có nút nâng
    await expect(table.getByRole('button', { name: 'Đặt L1' })).toHaveCount(0);
    expect(calls.writes).toHaveLength(0);
    await tab(page, 'Ghim').click();
    await expect(page.getByRole('button', { name: 'Ghim', exact: true })).toBeVisible();
    await tab(page, 'Playbook').click();
    await expect(page.getByRole('button', { name: 'Lưu playbook' })).toHaveCount(0);
  });

  test('media_buyer bị máy chủ từ chối nâng mức: thông báo rõ, trạng thái không đổi', async ({ page }) => {
    await open(page, 'media_buyer', SETTINGS, { override: { 'POST /settings/autonomy': [403, { error: 'lower_only' }] } });
    await page.locator('#aut-client').selectOption(CLIENT_A1);
    await page.locator('#aut-ad').fill('act_000001');
    await page.getByRole('button', { name: 'Lưu mức', exact: true }).click();
    await expect(page.getByTestId('maa-write-error')).toContainText('chỉ được hạ mức');
  });

  test('account_manager (không có quyền xem cài đặt): báo thiếu quyền, không có dữ liệu', async ({ page }) => {
    await open(page, 'account_manager', SETTINGS);
    await expect(page.getByTestId('maa-forbidden')).toContainText('Thiếu quyền xem cài đặt agent');
    await expect(page.getByRole('table')).toHaveCount(0);
    await expect(page.getByRole('tab')).toHaveCount(0);
  });

  test('client_viewer: không vào được nhóm Meta Ads Agent', async ({ page }) => {
    const calls = await open(page, 'client_viewer', SETTINGS);
    await expect(page.getByText('Thiếu quyền xem Meta Ads Agent.')).toBeVisible();
    expect(calls.requests.filter((r) => r.path.startsWith('/settings'))).toHaveLength(0);
    await expectNoPii(page);
  });

  test('tenant B chỉ thấy dữ liệu tenant B (và không thấy gì của tenant A)', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', SETTINGS, {}, TENANT_B_TOKEN);
    const table = page.getByRole('table', { name: 'Mức tự chủ' });
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(table.getByText('Khách mẫu B1')).toBeVisible();
    await expect(table.getByText('act_000099')).toBeVisible();
    const text = await bodyText(page);
    for (const other of ['Khách mẫu A1', 'Khách mẫu A2', 'act_000001', 'act_000002']) expect(text).not.toContain(other);
    expect(calls.requests.every((r) => r.auth.startsWith(TENANT_B_TOKEN))).toBe(true);
    await tab(page, 'Ghim').click();
    await expect(page.getByText('cmp_tenant_b')).toBeVisible();
    expect(await bodyText(page)).not.toContain('cmp_ghim_1');
  });

  test('khách ngoài phạm vi (approver_a1 bị máy chủ 403): thông báo, không ghi gì', async ({ page }) => {
    await open(page, 'approver_a1', SETTINGS);
    await expect(page.getByRole('table', { name: 'Mức tự chủ' })).toBeVisible();
    const options = await page.locator('#aut-client option').allTextContents();
    expect(options.join('|')).toContain('Khách mẫu A1');
    expect(options.join('|')).not.toContain('Khách mẫu A2');
    expect(await bodyText(page)).not.toContain('act_000002');
    // thử gửi khách khác bằng cách ép giá trị ô chọn: máy chủ giả trả 403
    await page.evaluate((id) => {
      const select = document.querySelector('#aut-client') as HTMLSelectElement;
      const option = document.createElement('option');
      option.value = id;
      option.text = 'ép';
      select.appendChild(option);
    }, CLIENT_A2);
    await page.locator('#aut-client').selectOption(CLIENT_A2);
    await page.locator('#aut-ad').fill('act_000002');
    await page.getByRole('button', { name: 'Lưu mức', exact: true }).click();
    await expect(page.getByTestId('maa-write-error')).toContainText('ngoài phạm vi');
  });

  test('trạng thái rỗng ở mọi tab dữ liệu', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS, { empty: true });
    await expect(page.getByTestId('maa-empty')).toContainText('Chưa có mức nào được đặt');
    await tab(page, 'Playbook').click();
    await expect(page.getByTestId('maa-empty')).toContainText('Chưa có playbook');
    await tab(page, 'Ghim').click();
    await expect(page.getByTestId('maa-empty')).toContainText('Chưa có đối tượng nào đang được ghim');
    await tab(page, 'Vai trò').click();
    await expect(page.getByTestId('maa-empty-assign')).toBeVisible();
    await tab(page, 'LLM').click();
    await expect(page.getByTestId('maa-empty')).toContainText('chưa có chi phí LLM');
    await tab(page, 'Mức tự chủ').click();
    await shotBoth(page, 'settings-empty');
  });

  test('lỗi tải: báo lỗi, nút Thử lại tải lại được', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', SETTINGS, { failFirst: ['/settings/autonomy'] });
    await expect(page.getByTestId('maa-load-error')).toContainText('Không tải được mức tự chủ');
    await shotBoth(page, 'settings-error');
    calls.heal();
    await page.getByRole('button', { name: 'Thử lại' }).click();
    await expect(page.getByRole('table', { name: 'Mức tự chủ' })).toBeVisible();
  });

  test('máy chủ báo cờ tắt: "Tính năng đang tắt", không lộ dữ liệu', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS, { flagOff: ['settings'] });
    await expect(page.getByTestId('maa-feature-off')).toContainText('Tính năng đang tắt');
    await expect(page.getByRole('table')).toHaveCount(0);
  });

  test('menu: có mục Cài đặt agent và Pre-flight, đi được tới trang', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS);
    await page.getByRole('button', { name: 'Meta Ads Agent', exact: true }).click();
    await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Cài đặt agent' })).toBeVisible();
    await expect(page.locator('.ops-nav-drawer-link', { hasText: 'Pre-flight' })).toBeVisible();
  });

  test('390px: không tràn ngang, tab cuộn được, bảng cuộn ngang trong khung', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockConsoleApi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(SETTINGS);
    await expect(page.getByRole('table', { name: 'Mức tự chủ' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await tab(page, 'Tham số').click();
    await expect(page.getByRole('table', { name: 'Tham số nhóm llm' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await tab(page, 'LLM').click();
    await expect(page.getByRole('table', { name: 'Hạn mức chat theo vai trò' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  /* ---- C21: sửa sau review C20 ---- */

  test('C21 tham số: ô tìm (tên, giá trị, nguồn) và nhóm theo tiền tố llm., autonomy., utm.', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'Tham số').click();
    const groups = page.getByTestId('maa-param-group');
    for (const prefix of ['llm', 'autonomy', 'utm']) await expect(page.getByRole('table', { name: `Tham số nhóm ${prefix}` })).toBeVisible();
    expect(await groups.count()).toBeGreaterThan(5);
    await page.locator('#param-group').selectOption('utm');
    await expect(groups).toHaveCount(1);
    await expect(groups.locator('tbody tr').first()).toContainText('utm.');
    await page.locator('#param-group').selectOption('');
    await page.locator('#param-filter').fill('ad_id');
    await expect(groups.locator('tbody tr')).toHaveCount(1);
    await expect(groups).toContainText('utm.content_holds');
    await page.locator('#param-filter').fill('khong-co-tham-so-nay');
    await expect(page.getByTestId('maa-empty')).toBeVisible();
  });

  test('C21 LLM: ngưỡng 70%/90%/100% đọc từ tham số, hạn mức chat theo vai trò, không có tên mô hình', async ({ page }) => {
    await open(page, 'admin_tenant', SETTINGS);
    await tab(page, 'LLM').click();
    const thresholds = page.getByTestId('maa-llm-thresholds');
    await expect(thresholds).toContainText('70%');
    await expect(thresholds).toContainText('90%');
    await expect(thresholds).toContainText('100%');
    await expect(thresholds).toContainText('llm.cap_light_only_ratio');
    const usage = page.getByRole('table', { name: 'Mức dùng của tenant' });
    await expect(usage.locator('tbody tr')).toHaveCount(2);
    await expect(usage.locator('tbody tr').first()).toContainText('Trong hạn mức');
    const quotas = page.getByRole('table', { name: 'Hạn mức chat theo vai trò' });
    for (const [role, cap] of [['admin_tenant', '15'], ['media_buyer', '25'], ['account_manager', '15'], ['approver', '5'], ['client_viewer', '5']]) {
      await expect(quotas.locator('tbody tr').filter({ hasText: role }).first()).toContainText(cap);
    }
    await expect(quotas.locator('tbody tr').filter({ hasText: 'media_buyer' })).toContainText('Cảnh báo');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    expect(await bodyText(page)).not.toMatch(/gpt|claude|gemini|grok|haiku|sonnet|opus/i);
    await shotBoth(page, 'settings-llm');
  });

  for (const [state, testId, text] of [
    ['warn', 'maa-llm-warn', 'Sắp chạm hạn mức'],
    ['light_only', 'maa-llm-light', 'Chỉ dùng mô hình nhẹ'],
    ['stopped', 'maa-llm-stopped', 'Đã dừng gọi mô hình'],
    [null, 'maa-llm-unset', 'Chưa chốt'],
  ] as const) {
    test(`C21 LLM trạng thái ${String(state)}: thông báo do máy chủ tính`, async ({ page }) => {
      await open(page, 'admin_tenant', SETTINGS, { llmState: state });
      await tab(page, 'LLM').click();
      await expect(page.getByTestId(testId)).toContainText(text);
      if (state === 'stopped') await expect(page.getByTestId(testId)).toContainText('Admin');
      if (state === null) await expect(page.getByTestId('maa-llm-thresholds')).not.toContainText('%');
      if (state === 'stopped') await shotBoth(page, 'settings-llm-stopped');
    });
  }

  test('C21 ảnh: không quyền ở Cài đặt (account_manager)', async ({ page }) => {
    await open(page, 'account_manager', SETTINGS);
    await expect(page.getByTestId('maa-forbidden')).toBeVisible();
    await shotBoth(page, 'settings-no-permission');
  });
});

/* ------------------------------------------------------------------ Pre-flight */

test.describe('Pre-flight', () => {
  test('luồng chính: số đếm, bảng kết quả, cấu hình theo khách, từ điển chỉ là số lượng', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', PREFLIGHT);
    await expect(page.getByTestId('maa-not-executed')).toContainText('Không có');
    const table = page.getByRole('table', { name: 'Kết quả pre-flight' });
    await expect(table.locator('tbody tr')).toHaveCount(4);
    for (const header of ['Khách', 'Đối tượng', 'Bộ luật', 'Kết quả', 'Luật', 'Kiểm tra lúc']) {
      await expect(table.getByRole('columnheader', { name: header, exact: true })).toBeVisible();
    }
    await expect(page.locator('.rn-stat-card').filter({ hasText: 'WARN' })).toContainText('2');
    await expect(page.locator('.rn-stat-card').filter({ hasText: 'BLOCK' })).toContainText('1');
    await expect(table.locator('.meta-badge.meta-badge--ok', { hasText: 'PASS' }).first()).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--warn', { hasText: 'WARN' }).first()).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--error', { hasText: 'BLOCK' }).first()).toBeVisible();
    // Bộ luật null và kết quả rỗng hiện "Chưa chốt"
    await expect(table.locator('tbody tr').nth(2)).toContainText('Chưa chốt');
    await expect(table.locator('tbody tr').nth(3)).toContainText('Chưa chốt');
    // cấu hình khách: null hiện "Chưa chốt", không phải 0
    const config = page.getByRole('table', { name: 'Cấu hình pre-flight' });
    await expect(config.locator('tbody tr').nth(0)).toContainText('Bất động sản');
    await expect(config.locator('tbody tr').nth(0)).toContainText('block: 12 · warn: 5');
    await expect(config.locator('tbody tr').nth(1)).toContainText('Chưa chốt');
    for (const request of calls.requests) expect(request.forged).toEqual([]);
    // PII trong mã đối tượng bị che
    await expectNoPii(page);
    await expect(table).toContainText('[email]');
    await shotBoth(page, 'preflight-data');
  });

  test('lọc theo kết quả và theo khách đi qua tham số truy vấn, máy chủ lọc', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', PREFLIGHT);
    const table = page.getByRole('table', { name: 'Kết quả pre-flight' });
    await expect(table.locator('tbody tr')).toHaveCount(4);
    await page.locator('#pf-verdict').selectOption('BLOCK');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    expect(calls.requests.at(-1)?.query).toContain('verdict=BLOCK');
    await page.locator('#pf-verdict').selectOption('');
    await page.locator('#pf-client').selectOption(CLIENT_A1);
    await expect(table.locator('tbody tr')).toHaveCount(2);
    expect(calls.requests.at(-1)?.query).toContain(`client_id=${CLIENT_A1}`);
    await page.locator('#pf-verdict').selectOption('PASS');
    await page.locator('#pf-client').selectOption(CLIENT_A2);
    await expect(page.getByTestId('maa-empty')).toContainText('khớp bộ lọc');
  });

  test('account_manager (khách được phân công A1): chỉ thấy A1', async ({ page }) => {
    await open(page, 'account_manager', PREFLIGHT);
    const table = page.getByRole('table', { name: 'Kết quả pre-flight' });
    await expect(table.locator('tbody tr')).toHaveCount(2);
    const text = await bodyText(page);
    expect(text).not.toContain('Khách mẫu A2');
    expect(text).not.toContain('ad_200');
    await expect(page.locator('#pf-client option')).toHaveCount(2);
  });

  test('media_buyer (không có quyền xem pre-flight): báo thiếu quyền', async ({ page }) => {
    await open(page, 'media_buyer', PREFLIGHT);
    await expect(page.getByTestId('maa-forbidden')).toContainText('Thiếu quyền xem kết quả pre-flight');
    await expect(page.getByRole('table')).toHaveCount(0);
    await shotBoth(page, 'preflight-no-permission');
  });

  test('tenant B chỉ thấy tenant B', async ({ page }) => {
    await open(page, 'admin_tenant', PREFLIGHT, {}, TENANT_B_TOKEN);
    const table = page.getByRole('table', { name: 'Kết quả pre-flight' });
    await expect(table.locator('tbody tr')).toHaveCount(1);
    const text = await bodyText(page);
    expect(text).toContain('Khách mẫu B1');
    for (const other of ['Khách mẫu A1', 'ad_100', 'ad_200']) expect(text).not.toContain(other);
  });

  test('rỗng, lỗi + thử lại, cờ tắt từ máy chủ', async ({ page }) => {
    await open(page, 'admin_tenant', PREFLIGHT, { empty: true });
    await expect(page.getByTestId('maa-empty')).toContainText('Chưa có kết quả pre-flight nào');
    await expect(page.getByTestId('maa-empty-config')).toBeVisible();
    await shotBoth(page, 'preflight-empty');

    const err = await page.context().newPage();
    await login(err, 'admin_tenant');
    const errCalls = await mockConsoleApi(err, { failFirst: ['/preflight'] });
    await err.goto(PREFLIGHT);
    await expect(err.getByTestId('maa-load-error')).toBeVisible();
    await shotBoth(err, 'preflight-error');
    errCalls.heal();
    await err.getByRole('button', { name: 'Thử lại' }).click();
    await expect(err.getByRole('table', { name: 'Kết quả pre-flight' })).toBeVisible();

    const off = await page.context().newPage();
    await login(off, 'admin_tenant');
    await mockConsoleApi(off, { flagOff: ['preflight'] });
    await off.goto(PREFLIGHT);
    await expect(off.getByTestId('maa-feature-off')).toBeVisible();
    await expect(off.getByRole('table')).toHaveCount(0);
  });

  test('390px không tràn ngang', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockConsoleApi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(PREFLIGHT);
    await expect(page.getByRole('table', { name: 'Kết quả pre-flight' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

/* ------------------------------------------------------------------ Audit đầy đủ */

test.describe('Audit: luật AUD đầy đủ', () => {
  test('luồng chính: panel mới dưới bảng GĐ1, "Chưa chốt" cho luật chưa có ngưỡng, che PII', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', AUDIT);
    // bảng GĐ1 không đổi
    await expect(page.getByRole('heading', { name: 'Audit chiến dịch' })).toBeVisible();
    const panel = page.getByTestId('maa-audit-full');
    await expect(panel).toBeVisible();
    const table = panel.getByRole('table', { name: 'Phát hiện AUD đầy đủ' });
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(table.locator('tbody tr').nth(1)).toContainText('Chưa chốt (chưa cấu hình ngưỡng)');
    await expect(table.locator('.meta-badge.meta-badge--error', { hasText: 'Cao' })).toBeVisible();
    await expect(table.locator('.meta-badge.meta-badge--warn', { hasText: 'Trung bình' })).toBeVisible();
    await expect(panel.locator('.rn-stat-card').filter({ hasText: 'Luật chưa có ngưỡng' })).toContainText('1');
    await expect(panel.locator('.rn-stat-card').filter({ hasText: 'Điểm sức khoẻ' })).toContainText('72.5');
    await expect(panel.getByRole('button', { name: 'Tải PDF' })).toBeVisible();
    await expectNoPii(page);
    await expect(table).toContainText('[email]');
    for (const request of calls.requests) expect(request.forged).toEqual([]);
    await shotBoth(page, 'audit-full');
  });

  test('lọc theo mức độ đi qua tham số truy vấn', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', AUDIT);
    const table = page.getByRole('table', { name: 'Phát hiện AUD đầy đủ' });
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await page.locator('#aud-severity').selectOption('high');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    expect(calls.requests.at(-1)?.query).toContain('severity=high');
  });

  test('nút PDF tải về tệp PDF bằng Bearer, không đặt token trong URL', async ({ page }) => {
    const calls = await open(page, 'admin_tenant', AUDIT);
    await expect(page.getByRole('table', { name: 'Phát hiện AUD đầy đủ' })).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tải PDF' }).click()]);
    expect(download.suggestedFilename()).toBe('meta-audit.pdf');
    const pdf = calls.requests.find((r) => r.path === '/audit-full/pdf');
    expect(pdf?.auth.startsWith(TENANT_A_TOKEN)).toBe(true);
    expect(pdf?.query).not.toContain(TENANT_A_TOKEN);
  });

  test('PDF bị từ chối: báo lỗi dưới nút', async ({ page }) => {
    await open(page, 'admin_tenant', AUDIT, { override: { 'GET /audit-full/pdf': [403, { error: 'missing_cap' }] } });
    await expect(page.getByRole('table', { name: 'Phát hiện AUD đầy đủ' })).toBeVisible();
    await page.getByRole('button', { name: 'Tải PDF' }).click();
    await expect(page.getByTestId('maa-pdf-error')).toContainText('không có quyền');
  });

  test('approver (không có quyền audit): báo thiếu quyền, bảng GĐ1 vẫn còn', async ({ page }) => {
    await open(page, 'approver', AUDIT);
    await expect(page.getByTestId('maa-audit-full').getByTestId('maa-forbidden')).toContainText('Thiếu quyền xem luật AUD đầy đủ');
    await expect(page.getByRole('heading', { name: 'Audit chiến dịch' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Tải PDF' })).toHaveCount(0);
  });

  test('vai trò chỉ xem khách được phân công: máy chủ 403, không phải danh sách rỗng', async ({ page }) => {
    await open(page, 'admin_tenant', AUDIT, { override: { 'GET /audit-full': [403, { error: 'audit_scope_tenant_only' }] } });
    await expect(page.getByTestId('maa-forbidden')).toContainText('Chỉ vai trò toàn tenant');
    await expect(page.getByTestId('maa-empty')).toHaveCount(0);
  });

  test('tenant B chỉ thấy phát hiện tenant B', async ({ page }) => {
    await open(page, 'admin_tenant', AUDIT, {}, TENANT_B_TOKEN);
    const table = page.getByRole('table', { name: 'Phát hiện AUD đầy đủ' });
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(table).toContainText('Chỉ của tenant B');
    expect(await bodyText(page)).not.toContain('Ngân sách dồn vào một chiến dịch');
  });

  test('rỗng, lỗi + thử lại, cờ tắt từ máy chủ', async ({ page }) => {
    await open(page, 'admin_tenant', AUDIT, { empty: true });
    await expect(page.getByTestId('maa-audit-full').getByTestId('maa-empty')).toContainText('Chưa có phát hiện AUD nào');
    await shotBoth(page, 'audit-full-empty');

    const err = await page.context().newPage();
    await login(err, 'admin_tenant');
    const errCalls = await mockConsoleApi(err, { failFirst: ['/audit-full'] });
    await err.goto(AUDIT);
    await expect(err.getByTestId('maa-load-error')).toBeVisible();
    errCalls.heal();
    await err.getByTestId('maa-audit-full').getByRole('button', { name: 'Thử lại' }).click();
    await expect(err.getByRole('table', { name: 'Phát hiện AUD đầy đủ' })).toBeVisible();

    const off = await page.context().newPage();
    await login(off, 'admin_tenant');
    await mockConsoleApi(off, { flagOff: ['audit'] });
    await off.goto(AUDIT);
    await expect(off.getByTestId('maa-feature-off')).toBeVisible();
  });

  test('C21 ảnh: không quyền, lỗi, cờ tắt của Luật AUD đầy đủ; nhật ký audit tắt thì không có nút PDF', async ({ page }) => {
    await open(page, 'approver', AUDIT);
    await expect(page.getByTestId('maa-audit-full').getByTestId('maa-forbidden')).toBeVisible();
    await shotBoth(page, 'audit-full-no-permission');

    const err = await page.context().newPage();
    await login(err, 'admin_tenant');
    await mockConsoleApi(err, { failFirst: ['/audit-full'] });
    await err.goto(AUDIT);
    await expect(err.getByTestId('maa-load-error')).toBeVisible();
    await shotBoth(err, 'audit-full-error');

    const off = await page.context().newPage();
    await login(off, 'admin_tenant');
    await mockConsoleApi(off, { flagOff: ['audit'] });
    await off.goto(AUDIT);
    await expect(off.getByTestId('maa-feature-off')).toBeVisible();
    await shotBoth(off, 'audit-full-flag-off');

    const noLog = await page.context().newPage();
    await login(noLog, 'admin_tenant');
    await mockConsoleApi(noLog, { auditLog: false });
    await noLog.goto(AUDIT);
    await expect(noLog.getByTestId('maa-pdf-audit-off')).toBeVisible();
    await expect(noLog.getByRole('button', { name: 'Tải PDF' })).toHaveCount(0);
  });

  test('390px không tràn ngang', async ({ page }) => {
    await login(page, 'admin_tenant');
    await mockConsoleApi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(AUDIT);
    await expect(page.getByRole('table', { name: 'Phát hiện AUD đầy đủ' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

void alertBox;
