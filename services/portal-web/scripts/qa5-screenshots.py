import json
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

OUT = Path(os.environ.get("QA5_OUT") or Path(__file__).resolve().parent.parent / "test-results" / "qa5")
OUT.mkdir(parents=True, exist_ok=True)
BASE = os.environ.get("PORTAL_E2E_URL", "http://127.0.0.1:3100/client").rstrip("/")
EMAIL = os.environ.get("PORTAL_E2E_APPROVER_EMAIL", "approver@demo.local")
PASSWORD = os.environ.get("PORTAL_E2E_APPROVER_PASSWORD", "demo123")
CHROME = os.environ.get(
    "QA5_CHROME",
    str(Path.home() / "AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"),
)

notes = []


def log(msg: str) -> None:
    notes.append(msg)
    try:
        print(msg, flush=True)
    except UnicodeEncodeError:
        print(msg.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def txt(loc) -> str:
    try:
        return " ".join(loc.inner_text().split())
    except Exception:
        return ""


def click_range(page, name: str) -> None:
    try:
        page.get_by_role("tab", name=name).click(timeout=2500)
    except Exception:
        page.get_by_role("button", name=name).click()
    page.wait_for_timeout(1400)


def wait_ads_ready(page) -> None:
    ads = page.get_by_test_id("dashboard-ads-summary")
    ads.wait_for(state="visible", timeout=20000)
    page.wait_for_function(
        """() => {
          const el = document.querySelector('[data-testid="ads-summary-spend"]');
          return el && el.innerText.includes('₫');
        }""",
        timeout=15000,
    )
    page.wait_for_timeout(400)
    # Give the previous-period fetch a moment so deltas can appear (hidden if none).
    try:
        page.wait_for_function(
            """() => document.querySelector('[data-testid="ads-summary-spend-split"]')""",
            timeout=8000,
        )
        page.wait_for_timeout(600)
    except Exception:
        page.wait_for_timeout(600)


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=CHROME if Path(CHROME).exists() else None)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.set_default_timeout(30000)
        try:
            page.goto(BASE + "/login", wait_until="networkidle")
            page.locator("input[type='email'], input[name='email']").first.fill(EMAIL)
            page.get_by_label("Mật khẩu").fill(PASSWORD)
            page.get_by_role("button", name="Đăng nhập").click()
            page.wait_for_url("**/dashboard**", timeout=20000)
            page.wait_for_timeout(2000)
            page.get_by_test_id("dashboard-conversion").wait_for(state="visible", timeout=20000)
            wait_ads_ready(page)

            # Default should already be 7 ngày; click to be sure
            click_range(page, "7 ngày")
            wait_ads_ready(page)
            ads = page.get_by_test_id("dashboard-ads-summary")
            box7 = ads.bounding_box()
            page.screenshot(path=str(OUT / "01-dashboard-7-days.png"), full_page=True)
            ads.screenshot(path=str(OUT / "02-ads-block-closeup-7-days.png"))
            log("shot 01-dashboard-7-days.png")
            log("shot 02-ads-block-closeup-7-days.png")
            log("7d conversion messages: " + txt(page.get_by_test_id("dashboard-conversion-messages"))[:300])
            log("7d conversion leads: " + txt(page.get_by_test_id("dashboard-conversion-leads"))[:300])
            log("7d ads summary: " + txt(ads)[:600])
            log("7d breakdown: " + txt(page.get_by_test_id("ads-channel-breakdown"))[:400])
            log("7d ads box: " + json.dumps(box7))
            try:
                log("7d freshness: " + page.get_by_test_id("ads-freshness").first.inner_text().strip())
            except Exception:
                log("7d freshness: (missing)")
            log("xem chi tiet: " + str(page.get_by_test_id("dashboard-ads-details").is_visible()))

            click_range(page, "30 ngày")
            wait_ads_ready(page)
            ads = page.get_by_test_id("dashboard-ads-summary")
            box30 = ads.bounding_box()
            page.screenshot(path=str(OUT / "03-dashboard-30-days.png"), full_page=True)
            ads.screenshot(path=str(OUT / "04-ads-block-closeup-30-days.png"))
            log("shot 03-dashboard-30-days.png")
            log("shot 04-ads-block-closeup-30-days.png")
            log("30d conversion messages: " + txt(page.get_by_test_id("dashboard-conversion-messages"))[:300])
            log("30d conversion leads: " + txt(page.get_by_test_id("dashboard-conversion-leads"))[:300])
            log("30d ads summary: " + txt(ads)[:600])
            log("30d ads box: " + json.dumps(box30))

            click_range(page, "Hôm nay")
            wait_ads_ready(page)
            ads = page.get_by_test_id("dashboard-ads-summary")
            boxToday = ads.bounding_box()
            page.screenshot(path=str(OUT / "05-dashboard-today.png"), full_page=True)
            ads.screenshot(path=str(OUT / "06-ads-block-closeup-today.png"))
            log("shot 05-dashboard-today.png")
            log("shot 06-ads-block-closeup-today.png")
            log("today conversion messages: " + txt(page.get_by_test_id("dashboard-conversion-messages"))[:300])
            log("today conversion leads: " + txt(page.get_by_test_id("dashboard-conversion-leads"))[:300])
            log("today ads summary: " + txt(ads)[:600])
            log("today ads box: " + json.dumps(boxToday))

            # layout-jump check: height should be similar (reserved min-heights)
            def h(b):
                return None if not b else round(b["height"], 2)
            log("ads heights 7d/30d/today: %s / %s / %s" % (h(box7), h(box30), h(boxToday)))
            log("ads y 7d/30d/today: %s / %s / %s" % (
                None if not box7 else round(box7["y"], 2),
                None if not box30 else round(box30["y"], 2),
                None if not boxToday else round(boxToday["y"], 2),
            ))

            # narrow responsive close-up
            page.set_viewport_size({"width": 720, "height": 1100})
            click_range(page, "7 ngày")
            wait_ads_ready(page)
            ads = page.get_by_test_id("dashboard-ads-summary")
            ads.screenshot(path=str(OUT / "07-ads-block-narrow-7-days.png"))
            page.screenshot(path=str(OUT / "07b-dashboard-narrow-7-days.png"), full_page=True)
            log("shot 07-ads-block-narrow-7-days.png")
            log("narrow ads box: " + json.dumps(ads.bounding_box()))

            page.set_viewport_size({"width": 1440, "height": 900})
            page.goto(BASE + "/meta", wait_until="networkidle")
            page.wait_for_timeout(2500)
            page.screenshot(path=str(OUT / "08-meta-ads.png"), full_page=True)
            log("shot 08-meta-ads.png")
            log("meta freshness: " + json.dumps(page.get_by_test_id("ads-freshness").all_inner_texts()))
            # Capture the spend figure if present
            log("meta body snippet: " + txt(page.locator("body"))[:400])

            page.goto(BASE + "/zalo", wait_until="networkidle")
            page.wait_for_timeout(2500)
            page.screenshot(path=str(OUT / "09-zalo-ads.png"), full_page=True)
            log("shot 09-zalo-ads.png")
            log("zalo freshness: " + json.dumps(page.get_by_test_id("ads-freshness").all_inner_texts()))

            (OUT / "notes.txt").write_text("\\n".join(notes), encoding="utf-8")
            return 0
        except Exception as err:
            try:
                page.screenshot(path=str(OUT / "99-error.png"), full_page=True)
                (OUT / "error.html").write_text(page.content(), encoding="utf-8")
            except Exception:
                pass
            print("QA5_ERROR: " + str(err), file=sys.stderr)
            (OUT / "notes.txt").write_text("\\n".join(notes + ["ERROR: " + str(err)]), encoding="utf-8")
            return 1
        finally:
            browser.close()


if __name__ == "__main__":
    raise SystemExit(main())
