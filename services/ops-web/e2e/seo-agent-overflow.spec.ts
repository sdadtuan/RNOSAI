import { expect, test } from '@playwright/test';

const user = {
  id: '1',
  email: 'ceo@example.test',
  full_name: 'CEO',
  position_code: 'ceo',
  is_automation_approver: true,
  permissions: { crm_seo: ['view'] },
};

async function login(page: import('@playwright/test').Page) {
  await page.addInitScript((raw) => {
    sessionStorage.setItem('ptt_ops_access_token', 'test-token');
    sessionStorage.setItem('ptt_ops_refresh_token', 'test-token');
    sessionStorage.setItem('ptt_ops_user', raw);
    document.cookie = 'ptt_ops_auth=1; path=/; SameSite=Lax';
    document.cookie = 'ptt_ops_position_code=ceo; path=/; SameSite=Lax';
  }, JSON.stringify(user));
  await page.route('**/api/v1/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/staff/auth/me')) {
      await route.fulfill({ json: user });
      return;
    }
    if (url.includes('/seo-agent/items/counts')) {
      await route.fulfill({ status: 404, json: { error: 'not_found' } });
      return;
    }
    if (url.includes('/seo-agent/items')) {
      await route.fulfill({ json: { data: { rows: [], counts: {} }, errors: [] } });
      return;
    }
    if (url.includes('/seo-agent/customers')) {
      await route.fulfill({ json: { data: [{ id: '42', name: 'PTT (nội bộ)', code: 'PTT' }], errors: [] } });
      return;
    }
    if (url.includes('/projects')) {
      await route.fulfill({ json: { data: { available: true, projectCount: 1, tier: null, projects: [{ id: '1', name: 'pttstore.com – pSEO', status: 'active' }] }, errors: [] } });
      return;
    }
    if (url.includes('/seo-agent/sites')) {
      await route.fulfill({ json: { data: [], errors: [] } });
      return;
    }
    if (url.includes('/seo-agent/reports')) {
      await route.fulfill({ json: { data: [], errors: [] } });
      return;
    }
    await route.fulfill({ json: { data: [], errors: [] } });
  });
}

async function noOverflow(page: import('@playwright/test').Page) {
  const box = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(box.scrollWidth).toBe(box.clientWidth);
}

const screens = ['/seo/agent', '/seo/agent/onboarding', '/seo/agent/reports', '/seo/agent/export'];

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  for (const path of screens) {
    test(`${path} has no horizontal overflow at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await login(page);
      await page.goto(path);
      await page.waitForTimeout(500);
      await noOverflow(page);
    });
  }
}
