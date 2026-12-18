import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { staffUser } from './meta-agent-gd2-c19.helpers';
import { CLIENT_A1, login, mockInsightsApi, shotPath } from './meta-agent-gd2-c21.helpers';

/** Chụp /meta/facebook-ads (trang CRM có sẵn) và các trang C21, ghép cạnh nhau. Dữ liệu giả hoàn toàn. */
async function mockHub(page: Page) {
  const body = {
    ok: true,
    summary: { total_spend: 128400000, total_leads: 412, avg_cpl: 311650, meta_clients: 3, unmapped_campaigns: 2, over_target_rows: 1, open_alerts: 1 },
    clients: [
      { id: 'a1c10000-0000-4000-8000-0000000019c1', code: 'KH-A1', name: 'Khách mẫu A1', status: 'active', spend: 56000000, leads_crm: 190, cpl: 294700, campaigns: 6, unmapped_campaigns: 1, over_target_rows: 0, meta_has_token: true, token_status: 'ok' },
      { id: 'a2c20000-0000-4000-8000-0000000019c2', code: 'KH-A2', name: 'Khách mẫu A2', status: 'active', spend: 48400000, leads_crm: 150, cpl: 322700, campaigns: 4, unmapped_campaigns: 1, over_target_rows: 1, meta_has_token: true, token_status: 'ok' },
      { id: 'a3c30000-0000-4000-8000-0000000019c3', code: 'KH-A3', name: 'Khách mẫu A3', status: 'active', spend: 24000000, leads_crm: 72, cpl: 333300, campaigns: 2, unmapped_campaigns: 0, over_target_rows: 0, meta_has_token: true, token_status: 'ok' },
    ],
    alerts: [{ severity: 'warn', message: 'KH-A2: CPL vượt mục tiêu 3 ngày liên tiếp', link: '/meta/facebook-ads', link_label: 'Xem' }],
    date_from: '2026-11-17',
    date_to: '2026-12-16',
    window_days: 30,
    attribution: { attribution_model: 'last_touch_crm', unmapped_spend_pct: 4.2, spend_source: 'meta_api', data_freshness: { through_date: '2026-12-15', synced_at: '2026-12-16T01:00:00Z' } },
  };
  await page.route('**/api/v1/staff/auth/me', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(staffUser('admin_tenant')) }),
  );
  await page.route('**/api/v1/facebook-ads/hub', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
  await page.route('**/api/v1/facebook-ads/hub?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
  await page.route('**/api/v1/clients?**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ clients: body.clients.map((c) => ({ id: c.id, name: c.name, code: c.code, status: 'active' })) }) }),
  );
}

test('ảnh đặt cạnh trang CRM có sẵn', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, 'admin_tenant');
  await mockInsightsApi(page);
  await mockHub(page);

  await page.goto('/meta/facebook-ads');
  await expect(page.getByRole('cell', { name: 'KH-A1' }).first()).toBeVisible();
  await page.waitForTimeout(500);
  const crmShot = await page.screenshot({ fullPage: false });
  fs.writeFileSync(shotPath('crm-facebook-ads-1440.png'), crmShot);

  const pages = [
    ['/meta/agent/trust', 'Trust Score', 'trust'],
    ['/meta/agent/shadow', 'Đề xuất shadow', 'shadow'],
    ['/meta/agent/backtest', 'Lần chạy backtest', 'backtest'],
    ['/meta/agent/agent-health', 'Vòng chạy gần đây', 'agent-health'],
    ['/meta/agent/chat', 'Hạn mức chat của bạn', 'chat'],
    ['/meta/agent/memory', 'Bộ nhớ khách', 'memory'],
    ['/meta/agent/reports/client', '', 'report-client'],
  ] as const;
  const shots: Record<string, Buffer> = {};
  for (const [route, wait, name] of pages) {
    await page.goto(route);
    if (wait) await expect(page.getByRole('table', { name: wait })).toBeVisible();
    else {
      await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A1);
      await expect(page.getByTestId('maa-report-a4')).toBeVisible();
    }
    await page.waitForTimeout(500);
    shots[name] = await page.screenshot({ fullPage: false });
    fs.writeFileSync(shotPath(`so-sanh-${name}-1440.png`), shots[name]);
  }

  const compose = async (leftLabel: string, left: Buffer, rightLabel: string, right: Buffer, out: string) => {
    const ctx = await browser.newContext({ viewport: { width: 2900, height: 960 } });
    const p = await ctx.newPage();
    const src = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
    await p.setContent(`<body style="margin:0;background:#222;font:600 16px system-ui;color:#fff"><div style="display:flex;gap:12px;padding:8px">
      <figure style="margin:0"><figcaption style="padding:4px 0">${leftLabel}</figcaption><img style="width:1440px" src="${src(left)}"></figure>
      <figure style="margin:0"><figcaption style="padding:4px 0">${rightLabel}</figcaption><img style="width:1440px" src="${src(right)}"></figure></div></body>`);
    await p.waitForTimeout(300);
    await p.screenshot({ path: shotPath(out) });
    await ctx.close();
  };
  for (const [route, , name] of pages) {
    await compose('CRM có sẵn: /meta/facebook-ads', crmShot, `Mới: ${route}`, shots[name], `side-by-side-${name}.png`);
  }

  const template = process.env.GD2_TEMPLATE_DIR ?? path.resolve(__dirname, '../../../../../html-templates-rnosai/preview');
  const file = path.join(template, 'report-client.html');
  if (fs.existsSync(file)) {
    const tpl = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await tpl.goto(`file://${file}`);
    await tpl.waitForTimeout(500);
    const tplShot = await tpl.screenshot({ fullPage: true });
    await tpl.close();
    await page.goto('/meta/agent/reports/client');
    await page.getByLabel('Khách', { exact: true }).selectOption(CLIENT_A1);
    await expect(page.getByTestId('maa-report-a4')).toBeVisible();
    await page.waitForTimeout(500);
    const ours = await page.screenshot({ fullPage: true });
    const ctx = await browser.newContext({ viewport: { width: 2900, height: 1200 } });
    const p = await ctx.newPage();
    const src = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
    await p.setContent(`<body style="margin:0;background:#222;font:600 16px system-ui;color:#fff"><div style="display:flex;gap:12px;padding:8px;align-items:flex-start">
      <figure style="margin:0"><figcaption style="padding:4px 0">Mẫu: html-templates-rnosai/preview/report-client.html</figcaption><img style="width:1440px" src="${src(tplShot)}"></figure>
      <figure style="margin:0"><figcaption style="padding:4px 0">Mới: /meta/agent/reports/client (dữ liệu giả)</figcaption><img style="width:1440px" src="${src(ours)}"></figure></div></body>`);
    await p.waitForTimeout(300);
    await p.screenshot({ path: shotPath('side-by-side-report-client-vs-template.png'), fullPage: true });
    await ctx.close();
  }
});
