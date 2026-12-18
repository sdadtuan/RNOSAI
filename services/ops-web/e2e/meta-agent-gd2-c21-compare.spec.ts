import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CLIENT_A1, login, mockCrmHub, mockInsightsApi, shotPath } from './meta-agent-gd2-c21.helpers';

/** Chụp /meta/facebook-ads (trang CRM có sẵn) và các trang C21, ghép cạnh nhau. Dữ liệu giả hoàn toàn. */
test('ảnh đặt cạnh trang CRM có sẵn', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, 'admin_tenant');
  await mockInsightsApi(page);
  await mockCrmHub(page);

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
