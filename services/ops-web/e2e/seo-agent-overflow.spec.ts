import { expect, test } from '@playwright/test';

const user = {
  id: '1',
  email: 'ceo@example.test',
  display_name: 'CEO',
  full_name: 'CEO',
  position_id: 1,
  position_code: 'ceo',
  is_automation_approver: true,
  caps: [{ section: 'crm_seo_aeo', action: 'view' }],
  permissions: { crm_seo: ['view'] },
};

async function login(page: import('@playwright/test').Page) {
  await page.context().addCookies([
    { name: 'ptt_ops_auth', value: '1', url: 'http://127.0.0.1:3200' },
    { name: 'ptt_ops_position_code', value: 'ceo', url: 'http://127.0.0.1:3200' },
  ]);
  await page.addInitScript((raw) => {
    localStorage.setItem('ptt_ops_access_token', 'test-token');
    localStorage.setItem('ptt_ops_refresh_token', 'test-token');
    localStorage.setItem('ptt_ops_user', raw);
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
    if (url.includes('/staff/auth/refresh')) {
      await route.fulfill({ json: { access_token: 'test-token', refresh_token: 'test-token', token_type: 'bearer' } });
      return;
    }
    if (url.includes('/seo-agent/items/counts')) {
      await route.fulfill({ status: 404, json: { error: 'not_found' } });
      return;
    }
    if (url.includes('/seo-agent/items/') && !url.includes('/events') && !url.includes('/links')) {
      await route.fulfill({
        json: {
          data: {
            id: '11111111-1111-4111-8111-111111111111',
            title: 'Sửa kỹ thuật shop.example',
            proposal_type: 'technical_fix',
            kind: 'proposal',
            status: 'pending',
            severity: 'high',
            severity_group: 'warning',
            customer_id: '11',
            customer_label: 'Khach Alpha (#11)',
            customer_project_name: 'Site Alpha',
            customer_link_status: 'ok',
            site: { id: 'site-a', domain: 'shop.example', project_name: 'Site Alpha' },
            domain: 'shop.example',
            workflow_code: 'WF01',
            created_at: '2026-12-27T18:05:28.000Z',
            payload: {},
            payload_json: {},
            evidence_json: {},
          },
          errors: [],
        },
      });
      return;
    }
    if (url.includes('/seo-agent/items')) {
      await route.fulfill({
        json: {
          data: {
            rows: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                title: 'Sửa kỹ thuật shop.example',
                proposal_type: 'technical_fix',
                kind: 'proposal',
                status: 'pending',
                severity: 'high',
                severity_group: 'warning',
                customer_id: '11',
                customer_label: 'Khach Alpha (#11)',
                customer_project_name: 'Site Alpha',
                customer_link_status: 'ok',
                site: { id: 'site-a', domain: 'shop.example', project_name: 'Site Alpha' },
                domain: 'shop.example',
                workflow_code: 'WF01',
                created_at: '2026-12-27T18:05:28.000Z',
                payload: {},
              },
              {
                id: '22222222-2222-4222-8222-222222222222',
                title: 'Sửa kỹ thuật shop.example lần 2',
                proposal_type: 'technical_fix',
                kind: 'proposal',
                status: 'pending',
                severity: 'medium',
                severity_group: 'warning',
                customer_id: '22',
                customer_label: 'Khach Beta (#22)',
                customer_project_name: 'Site Beta',
                customer_link_status: 'ok',
                site: { id: 'site-b', domain: 'shop.example', project_name: 'Site Beta' },
                domain: 'shop.example',
                workflow_code: 'WF01',
                created_at: '2026-12-27T18:10:49.000Z',
                payload: {},
              },
            ],
            counts: {},
          },
          meta: { total: 2, limit: 25, offset: 0 },
          errors: [],
        },
      });
      return;
    }
    if (url.includes('/seo-agent/customers')) {
      await route.fulfill({ json: { data: [{ id: '11', name: 'Khach Alpha', code: null }, { id: '22', name: 'Khach Beta', code: null }], errors: [] } });
      return;
    }
    if (url.includes('/projects')) {
      await route.fulfill({ json: { data: { available: true, projectCount: 1, tier: null, projects: [{ id: '1', name: 'Site Alpha', status: 'active' }] }, errors: [] } });
      return;
    }
    if (url.includes('/seo-agent/sites')) {
      await route.fulfill({
        json: {
          data: [
            { id: 'site-a', domain: 'shop.example', customer_id: '11', customer_name: 'Khach Alpha' },
            { id: 'site-b', domain: 'shop.example', customer_id: '22', customer_name: 'Khach Beta' },
          ],
          errors: [],
        },
      });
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
      if (path === '/seo/agent') {
        await expect(page.getByRole('heading', { name: 'SEO Agent' })).toBeVisible();
        await expect(page.getByLabel('Khách hàng')).toBeVisible();
        if (viewport.width >= 768) {
          await expect(page.getByRole('columnheader', { name: 'Khách hàng' })).toBeVisible();
          await expect(page.getByRole('link', { name: 'Khach Alpha (#11)' })).toBeVisible();
        } else {
          await expect(page.getByRole('link', { name: 'Khach Alpha (#11)' })).toBeVisible();
        }
      }
      await noOverflow(page);
      if (path === '/seo/agent') {
        await page.screenshot({
          path: `test-results/seo-agent-customer-${viewport.width}.png`,
          fullPage: true,
        });
      }
    });
  }
}
