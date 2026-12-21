
import json
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

OUT = Path(os.environ.get("QA4_OUT") or Path(__file__).resolve().parent.parent / "test-results" / "qa4")
OUT.mkdir(parents=True, exist_ok=True)
BASE = os.environ.get("PORTAL_E2E_URL", "http://127.0.0.1:3100/client").rstrip("/")
EMAIL = os.environ.get("PORTAL_E2E_APPROVER_EMAIL", "approver@demo.local")
PASSWORD = os.environ.get("PORTAL_E2E_APPROVER_PASSWORD", "demo123")
CHROME = os.environ.get(
    "QA4_CHROME",
    str(Path.home() / "AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"),
)

notes = []

def log(msg: str) -> None:
    notes.append(msg)
    safe = msg.encode("utf-8", "replace").decode("utf-8")
    try:
        print(safe, flush=True)
    except UnicodeEncodeError:
        print(safe.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=CHROME if Path(CHROME).exists() else None)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.set_default_timeout(30000)
        try:
            page.goto(BASE + "/login", wait_until="networkidle")
            page.get_by_label("email", timeout=10000).fill(EMAIL) if False else None
            # Prefer regex labels like the existing e2e
            page.locator("input[type='email'], input[name='email']").first.fill(EMAIL)
            page.get_by_label("Mật khẩu").fill(PASSWORD)
            page.get_by_role("button", name="Đăng nhập").click()
            page.wait_for_url("**/dashboard**", timeout=20000)
            page.wait_for_timeout(1800)

            conv = page.get_by_test_id("dashboard-conversion")
            conv.wait_for(state="visible", timeout=20000)
            page.wait_for_timeout(800)
            page.screenshot(path=str(OUT / "01-dashboard-overview.png"), full_page=True)
            log("shot 01-dashboard-overview.png")

            ads = page.get_by_test_id("dashboard-ads-summary")
            ads.wait_for(state="visible")
            conv.screenshot(path=str(OUT / "02-dashboard-conversion-donuts.png"))
            ads.screenshot(path=str(OUT / "03-dashboard-ads-summary.png"))
            log("shot 02-dashboard-conversion-donuts.png")
            log("shot 03-dashboard-ads-summary.png")

            def txt(loc):
                try:
                    return " ".join(loc.inner_text().split())
                except Exception:
                    return ""

            log("conversion messages: " + txt(page.get_by_test_id("dashboard-conversion-messages"))[:240])
            log("conversion leads: " + txt(page.get_by_test_id("dashboard-conversion-leads"))[:240])
            log("ads summary: " + txt(ads)[:400])
            try:
                log("freshness: " + page.get_by_test_id("ads-freshness").first.inner_text().strip())
            except Exception:
                log("freshness: (missing)")

            before = conv.bounding_box()
            try:
                page.get_by_role("tab", name="30 ngày").click(timeout=3000)
            except Exception:
                page.get_by_role("button", name="30 ngày").click()
            page.wait_for_timeout(1200)
            after = conv.bounding_box()
            page.screenshot(path=str(OUT / "04-dashboard-30-days.png"), full_page=True)
            log("shot 04-dashboard-30-days.png")
            log("conversion box before=" + json.dumps(before) + " after=" + json.dumps(after))
            log("xem chi tiet visible: " + str(page.get_by_test_id("dashboard-ads-details").is_visible()))

            page.goto(BASE + "/meta", wait_until="networkidle")
            page.wait_for_timeout(2200)
            page.screenshot(path=str(OUT / "05-meta-ads.png"), full_page=True)
            log("shot 05-meta-ads.png")
            log("meta freshness bars: " + json.dumps(page.get_by_test_id("ads-freshness").all_inner_texts()))
            log("sync button count (present, not auto-clicked): " + str(page.get_by_role("button", name="Đồng bộ ngay").count()))

            page.goto(BASE + "/zalo", wait_until="networkidle")
            page.wait_for_timeout(2200)
            page.screenshot(path=str(OUT / "06-zalo-ads.png"), full_page=True)
            log("shot 06-zalo-ads.png")
            log("zalo freshness bars: " + json.dumps(page.get_by_test_id("ads-freshness").all_inner_texts()))

            (OUT / "notes.txt").write_text("\n".join(notes), encoding="utf-8")
            return 0
        except Exception as err:
            try:
                page.screenshot(path=str(OUT / "99-error.png"), full_page=True)
                (OUT / "error.html").write_text(page.content(), encoding="utf-8")
            except Exception:
                pass
            print("QA4_ERROR: " + str(err), file=sys.stderr)
            (OUT / "notes.txt").write_text("\n".join(notes + ["ERROR: " + str(err)]), encoding="utf-8")
            return 1
        finally:
            browser.close()


if __name__ == "__main__":
    raise SystemExit(main())
