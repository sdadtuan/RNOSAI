import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const API = 'http://127.0.0.1:3000';
const WEB = 'http://127.0.0.1:3200';
const EMAIL = 'mkt.leader@local';
const PASSWORD = 'Mkt12345';
const LEAD_ID = 900000001;
const OUT = 'D:/Temp/mp-compare/lead-restore';

fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

const login = await page.request.post(`${API}/api/v1/staff/auth/login`, {
  data: { email: EMAIL, password: PASSWORD },
});
if (!login.ok()) {
  throw new Error(`login ${login.status()} ${await login.text()}`);
}
const body = await login.json();
const meRes = await page.request.get(`${API}/api/v1/staff/auth/me`, {
  headers: { Authorization: `Bearer ${body.access_token}` },
});
const user = meRes.ok() ? await meRes.json() : { email: EMAIL };

await page.goto(`${WEB}/login`);
await page.evaluate(({ accessToken, refreshToken, userJson }) => {
  sessionStorage.setItem('ptt_ops_access_token', accessToken);
  sessionStorage.setItem('ptt_ops_refresh_token', refreshToken);
  sessionStorage.setItem('ptt_ops_user', userJson);
  document.cookie = 'ptt_ops_auth=1; path=/; SameSite=Lax';
  try {
    const u = JSON.parse(userJson);
    document.cookie = `ptt_ops_position_code=${encodeURIComponent(u.position_code ?? '')}; path=/; SameSite=Lax`;
  } catch {}
}, {
  accessToken: body.access_token,
  refreshToken: body.refresh_token ?? body.access_token,
  userJson: JSON.stringify(user),
});

await page.goto(`${WEB}/crm/leads/${LEAD_ID}`, { waitUntil: 'networkidle', timeout: 60000 });
await page.waitForTimeout(1500);

const url = page.url();
if (/\/login/.test(url)) throw new Error('redirected to login: ' + url);

const fullPath = path.join(OUT, 'lead-900000001-full.png');
await page.screenshot({ path: fullPath, fullPage: true });

// stepper close-up if present
const stepper = page.locator('text=Tiếp nhận Lead').first();
if (await stepper.count()) {
  const handle = await page.locator('text=Triển Khai').first().elementHandle().catch(() => null);
  if (handle) await handle.scrollIntoViewIfNeeded();
}

// try capture the implement / contract panel
const panel = page.locator('.lead-step-panel, [aria-label="Triển Khai"], [aria-label="Case Triển khai"], [aria-label="Ký hợp đồng"]').first();
let panelPath = path.join(OUT, 'lead-900000001-trienkhai.png');
if (await panel.count()) {
  await panel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await panel.screenshot({ path: panelPath });
} else {
  panelPath = path.join(OUT, 'lead-900000001-trienkhai-viewport.png');
  await page.screenshot({ path: panelPath });
}

const bodyText = await page.locator('body').innerText();
const flags = {
  url,
  hasMarketingPlanBanner: /Marketing Plan:/.test(bodyText),
  hasChoMarketing: /chờ Marketing Plan|Marketing Plan chưa được CEO duyệt/i.test(bodyText),
  hasXemMpLink: /Xem Marketing Plan đã duyệt/.test(bodyText),
  has7steps: ['Tiếp nhận Lead', 'Brief', 'Solutions', 'Báo Giá', 'CEO duyệt', 'Ký hợp đồng', 'Triển Khai'].map((s) => ({ s, ok: bodyText.includes(s) })),
  hasImplWorkspace: await page.locator('.impl-ws').count(),
  hasHandoffCard: await page.locator('[aria-label="Case Triển khai"]').count(),
  titleBits: (bodyText.match(/TRIỂN KHAI|KÝ HỢP ĐỒNG|GĐKD đã duyệt hợp đồng|CEO đã duyệt báo giá/g) || []).slice(0, 12),
};

fs.writeFileSync(path.join(OUT, 'lead-900000001-notes.json'), JSON.stringify(flags, null, 2));
console.log(JSON.stringify(flags, null, 2));
console.log('saved', fullPath, panelPath);
await browser.close();
