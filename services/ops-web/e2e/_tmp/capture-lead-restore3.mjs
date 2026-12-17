import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const API = 'http://127.0.0.1:3000';
const WEB = 'http://127.0.0.1:3200';
const EMAIL = 'admin@local';
const PASSWORD = 'admin123';
const LEAD_ID = 900000001;
const OUT = 'D:/Temp/mp-compare/lead-restore';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (msg) => {
  if (msg.type() === 'error') console.log('CONSOLE_ERR', msg.text().slice(0, 400));
});
page.on('pageerror', (err) => console.log('PAGEERROR', String(err).slice(0, 500)));

const login = await page.request.post(`${API}/api/v1/staff/auth/login`, {
  data: { email: EMAIL, password: PASSWORD },
});
if (!login.ok()) throw new Error(`login ${login.status()} ${await login.text()}`);
const body = await login.json();
const meRes = await page.request.get(`${API}/api/v1/staff/auth/me`, {
  headers: { Authorization: `Bearer ${body.access_token}` },
});
const user = await meRes.json();
console.log('user', user.email, user.position_code, user.display_name);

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

await page.goto(`${WEB}/crm/leads/${LEAD_ID}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(5000);
console.log('url', page.url());
const text = await page.locator('body').innerText();
fs.writeFileSync(path.join(OUT, 'lead-900000001-text.txt'), text);
console.log('TEXT_HEAD\n' + text.slice(0, 2000));

await page.screenshot({ path: path.join(OUT, 'lead-900000001-full.png'), fullPage: true });
await page.screenshot({ path: path.join(OUT, 'lead-900000001-viewport.png') });

const stepNames = ['Tiếp nhận Lead', 'Sales tư vấn', 'Brief', 'Chờ Solutions', 'Báo Giá', 'Chờ CEO duyệt', 'Ký hợp đồng', 'Triển Khai'];
const steps = {};
for (const s of stepNames) steps[s] = text.includes(s);

const flags = {
  url: page.url(),
  hasMarketingPlanBanner: /Marketing Plan:/.test(text),
  hasChoMarketing: /chờ Marketing Plan|Marketing Plan chưa được CEO duyệt/i.test(text),
  hasXemMpLink: /Xem Marketing Plan đã duyệt/.test(text),
  hasImplWorkspace: await page.locator('.impl-ws').count(),
  hasHandoffCard: await page.locator('[aria-label="Case Triển khai"]').count(),
  hasHero: (text.match(/TRIỂN KHAI|KÝ HỢP ĐỒNG|GĐKD đã duyệt hợp đồng/g) || []),
  steps,
};
fs.writeFileSync(path.join(OUT, 'lead-900000001-notes.json'), JSON.stringify(flags, null, 2));
console.log(JSON.stringify(flags, null, 2));

// close-up of implement section if present
const loc = page.locator('.lead-step-panel, [aria-label="Triển Khai"], [aria-label="Case Triển khai"]').first();
if (await loc.count()) {
  await loc.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await loc.screenshot({ path: path.join(OUT, 'lead-900000001-trienkhai.png') });
  console.log('saved trienkhai closeup');
} else {
  console.log('no implement panel locator');
}

await browser.close();
