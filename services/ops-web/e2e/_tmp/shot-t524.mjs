import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const API = 'http://127.0.0.1:3000';
const WEB = 'http://127.0.0.1:3200';
const EMAIL = 'mkt.leader@local';
const PASSWORD = 'Mkt12345';
const OUT = 'D:/CURSOR PROJECT/RNOSAI-main/tmp/qa-ceo-submit';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const report = { leads: {} };

const login = await page.request.post(`${API}/api/v1/staff/auth/login`, {
  data: { email: EMAIL, password: PASSWORD },
});
if (!login.ok()) throw new Error(`login ${login.status()}`);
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
  } catch { /* ignore */ }
}, {
  accessToken: body.access_token,
  refreshToken: body.refresh_token ?? body.access_token,
  userJson: JSON.stringify(user),
});

async function shot(lead, tab) {
  const url = `${WEB}/crm/leads/${lead}/execution?tab=${tab}`;
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(1200);
  if (/\/login/.test(page.url())) throw new Error(`login redirect lead ${lead}`);
  const nav = await page.locator('.mxw-nav button, .mxw-nav a').allInnerTexts().catch(() => []);
  const text = await page.locator('.mxw-page').innerText().catch(async () => page.locator('body').innerText());
  const file = path.join(OUT, `t524-${lead}-${tab}.png`);
  await page.screenshot({ path: file, fullPage: false });
  return {
    finalUrl: page.url(),
    nav: nav.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean),
    hasMediaNav: /05\b|Media|Sản xuất/i.test(nav.join(' | ')),
    hasAdsNav: /07\b|Quảng cáo|Ads/i.test(nav.join(' | ')),
    hasContentNav: /04\b|Nội dung|Content/i.test(nav.join(' | ')),
    hasCrmNav: /08\b|CRM/i.test(nav.join(' | ')),
    snippet: text.slice(0, 500).replace(/\s+/g, ' '),
  };
}

for (const lead of [900000133, 900000108]) {
  report.leads[lead] = {
    overview: await shot(lead, 'overview'),
    ads: await shot(lead, 'ads'),
    media: await shot(lead, 'media'),
  };
}

await browser.close();
fs.writeFileSync(path.join(OUT, 't524-visual.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
