import { chromium } from 'playwright';
import fs from 'fs';

const API = 'http://127.0.0.1:3000';
const WEB = 'http://127.0.0.1:3200';
const OUT = 'D:/Temp/mp-compare/lead-restore';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (msg) => {
  if (msg.type() === 'error') console.log('CONSOLE_ERR', msg.text().slice(0, 300));
});
page.on('pageerror', (err) => console.log('PAGEERROR', String(err).slice(0, 400)));

const login = await page.request.post(`${API}/api/v1/staff/auth/login`, {
  data: { email: 'mkt.leader@local', password: 'Mkt12345' },
});
console.log('login', login.status());
const body = await login.json();
const meRes = await page.request.get(`${API}/api/v1/staff/auth/me`, {
  headers: { Authorization: `Bearer ${body.access_token}` },
});
console.log('me', meRes.status());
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

const res = await page.goto(`${WEB}/crm/leads/900000001`, { waitUntil: 'domcontentloaded', timeout: 60000 });
console.log('goto', res && res.status(), page.url());
await page.waitForTimeout(4000);
console.log('url2', page.url());
console.log('title', await page.title());
const html = await page.content();
fs.writeFileSync(OUT + '/lead-900000001.html', html);
const text = (await page.locator('body').innerText()).slice(0, 2500);
fs.writeFileSync(OUT + '/lead-900000001-text.txt', text);
console.log('TEXT<<<');
console.log(text);
console.log('>>>TEXT');
await page.screenshot({ path: OUT + '/lead-900000001-full.png', fullPage: true });
await browser.close();
