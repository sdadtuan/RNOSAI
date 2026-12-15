import { expect, test } from '@playwright/test';
import path from 'node:path';

const shotDir = path.resolve(__dirname, '../../../../artifacts/uiqa');

test('portal client sees only own source', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.context().addCookies([{ name: 'ptt_portal_session', value: '1', domain: '127.0.0.1', path: '/' }]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/client/kb?tenant=tenant-a&client=client-a1&actor=checker&caps=kb_source:approve&kind=client');
  await expect(page.getByText('Bảng giá')).toBeVisible();
  await expect(page.getByText('Nguồn A2')).toHaveCount(0);
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(shotDir, 'portal-kb-mobile.png'), fullPage: true });
  await page.goto('/client/kb?tenant=tenant-a&client=&actor=checker&caps=kb_source:approve&kind=client');
  await expect(page.getByText('client_id_required')).toBeVisible();
  const unexpected = errors.filter((line) => !line.includes('fetching the script'));
  expect(unexpected).toEqual([]);
});
