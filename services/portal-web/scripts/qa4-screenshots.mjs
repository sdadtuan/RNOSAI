
import { chromium } from "@playwright/test";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.QA4_OUT || path.resolve(__dirname, "../test-results/qa4");
fs.mkdirSync(OUT, { recursive: true });

const BASE = (process.env.PORTAL_E2E_URL ?? "http://127.0.0.1:3100/client").replace(/\/$/, "");
const EMAIL = process.env.PORTAL_E2E_APPROVER_EMAIL ?? "approver@demo.local";
const PASSWORD = process.env.PORTAL_E2E_APPROVER_PASSWORD ?? "demo123";

function shot(page, name) {
  const dest = path.join(OUT, name);
  return page.screenshot({ path: dest, fullPage: true });
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(30000);

const notes = [];
const log = (m) => { notes.push(m); console.log(m); };

try {
  await page.goto(BASE + "/login", { waitUntil: "networkidle" });
  await page.getByLabel(/email/i).fill(EMAIL);
  await page.getByLabel(/mật khẩu|password/i).fill(PASSWORD);
  await page.getByRole("button", { name: /đăng nhập|login/i }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 20000 });
  await page.waitForTimeout(1500);

  // Wait for conversion section or skeleton to settle
  const conv = page.getByTestId("dashboard-conversion");
  await conv.waitFor({ state: "visible", timeout: 20000 });
  await page.waitForTimeout(800);
  await shot(page, "01-dashboard-overview.png");
  log("shot 01-dashboard-overview.png");

  // Capture conversion + ads summary region
  const ads = page.getByTestId("dashboard-ads-summary");
  await ads.waitFor({ state: "visible" });
  await conv.screenshot({ path: path.join(OUT, "02-dashboard-conversion-donuts.png") });
  await ads.screenshot({ path: path.join(OUT, "03-dashboard-ads-summary.png") });
  log("shot 02-dashboard-conversion-donuts.png");
  log("shot 03-dashboard-ads-summary.png");

  const msgText = (await page.getByTestId("dashboard-conversion-messages").innerText().catch(() => "")).replace(/\s+/g, " ");
  const leadText = (await page.getByTestId("dashboard-conversion-leads").innerText().catch(() => "")).replace(/\s+/g, " ");
  const adsText = (await ads.innerText().catch(() => "")).replace(/\s+/g, " ");
  const freshness = (await page.getByTestId("ads-freshness").first().innerText().catch(() => "")).trim();
  log("conversion messages: " + msgText.slice(0, 200));
  log("conversion leads: " + leadText.slice(0, 200));
  log("ads summary: " + adsText.slice(0, 300));
  log("freshness: " + freshness);

  // Date tab switch — 30 ngày — should keep layout
  const beforeBox = await conv.boundingBox();
  await page.getByRole("tab", { name: "30 ngày" }).click().catch(async () => {
    await page.getByRole("button", { name: "30 ngày" }).click();
  });
  await page.waitForTimeout(1200);
  const afterBox = await conv.boundingBox();
  await shot(page, "04-dashboard-30-days.png");
  log("shot 04-dashboard-30-days.png");
  log("conversion box before=" + JSON.stringify(beforeBox) + " after=" + JSON.stringify(afterBox));

  // Details link
  const details = page.getByTestId("dashboard-ads-details");
  const detailsVisible = await details.isVisible().catch(() => false);
  log("xem chi tiet visible: " + detailsVisible);

  // Meta ads page
  await page.goto(BASE + "/meta", { waitUntil: "networkidle" });
  await page.waitForTimeout(2000);
  await shot(page, "05-meta-ads.png");
  log("shot 05-meta-ads.png");
  const metaFresh = await page.getByTestId("ads-freshness").allInnerTexts();
  log("meta freshness bars: " + JSON.stringify(metaFresh));
  const syncClicked = await page.getByRole("button", { name: /Đồng bộ ngay/ }).count();
  log("sync button count (present, not auto-clicked): " + syncClicked);

  // Zalo ads page
  await page.goto(BASE + "/zalo", { waitUntil: "networkidle" });
  await page.waitForTimeout(2000);
  await shot(page, "06-zalo-ads.png");
  log("shot 06-zalo-ads.png");
  const zaloFresh = await page.getByTestId("ads-freshness").allInnerTexts();
  log("zalo freshness bars: " + JSON.stringify(zaloFresh));

  fs.writeFileSync(path.join(OUT, "notes.txt"), notes.join("\n"), "utf8");
} catch (err) {
  await shot(page, "99-error.png").catch(() => {});
  const html = await page.content().catch(() => "");
  fs.writeFileSync(path.join(OUT, "error.html"), html, "utf8");
  console.error("QA4_ERROR: " + (err && err.message ? err.message : String(err)));
  process.exitCode = 1;
} finally {
  await browser.close();
}
