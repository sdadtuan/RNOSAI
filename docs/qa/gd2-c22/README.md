# UI-QA C22 — mọi trang GĐ2 (C19, C20, C21, portal)

Chạy bằng Playwright, mọi API ngoài đều là mock (không gọi Meta, Zalo hay LLM thật). Ảnh chụp ở hai khổ 1440 và 390; ở mỗi ảnh 390, test đo `scrollWidth <= clientWidth` (không tràn ngang).

Lệnh chạy lại:

- ops-web, bật hết cờ GĐ2: `cd services/ops-web && npx playwright test -c playwright.gd2-c22.config.ts` (80 test)
- ops-web, tắt hết cờ: `C22_FLAGS=off npx playwright test -c playwright.gd2-c22.config.ts` (1 test, 12 route)
- portal: `cd services/portal-web && C21_FLAGS=on C21_MATCH=meta-agent-gd2-c22-uiqa.spec.ts npx playwright test -c playwright.gd2-c21.config.ts` (7 test), và `C21_FLAGS=off …` (1 test)

Mỗi trang ops-web được kiểm theo cùng một bộ:

- **Luồng chính**: console sạch (không error/warning, không pageerror); không PII (email, số điện thoại, token); không chữ `ALLOW_AUTO`; không nút ghi lên Meta hoặc nút "thực thi"; không chữ lỗi HTTP tiếng Anh; tiền kiểu Việt Nam (`1.234.567 ₫`, không có `5,000,000`); giá trị null hiện "Chưa chốt"; request GĐ2 không mang header `X-Tenant-Id`/`X-Caps`/`X-Actor`/`X-Client-Id`; ở 390, bảng rộng có dấu "Vuốt ngang để xem thêm →".
- **Vai trò**: lần lượt admin_tenant, approver, media_buyer, account_manager, client_viewer. Vai trò được xem thì thấy dữ liệu; vai trò không được xem thì thấy thông báo thiếu quyền, không có dữ liệu khách, client_viewer không gọi API meta-agent nào.
- **Cách ly qua URL**: mở với `?tenant_id=tenant-b&client_id=<khách B1>` → không hiện dữ liệu tenant B, tham số không bị chuyển thành query hay header gửi đi; approver chỉ được khách A1 mở `?client_id=<khách A2>` → không thấy khách A2.
- **Rỗng / lỗi / cờ máy chủ tắt**: thông báo tiếng Việt, console sạch (trừ status lỗi do mock cố ý trả về).

## Bảng kết quả

| Trang | Trạng thái | 1440 | 390 | Kết quả | Ảnh |
|---|---|---|---|---|---|
| `/meta/agent/recommendations` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-recommendations-1440.png) · [390](uiqa-recommendations-390.png) |
| `/meta/agent/recommendations` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-recommendations-no-permission-1440.png) · [390](uiqa-recommendations-no-permission-390.png) |
| `/meta/agent/recommendations` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-recommendations-empty-1440.png) · [390](uiqa-recommendations-empty-390.png) |
| `/meta/agent/recommendations` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-recommendations-error-1440.png) · [390](uiqa-recommendations-error-390.png) |
| `/meta/agent/recommendations` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-recommendations-flag-off-1440.png) · [390](uiqa-recommendations-flag-off-390.png) |
| `/meta/agent/approvals` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-approvals-1440.png) · [390](uiqa-approvals-390.png) |
| `/meta/agent/approvals` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-approvals-no-permission-1440.png) · [390](uiqa-approvals-no-permission-390.png) |
| `/meta/agent/approvals` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-approvals-empty-1440.png) · [390](uiqa-approvals-empty-390.png) |
| `/meta/agent/approvals` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-approvals-error-1440.png) · [390](uiqa-approvals-error-390.png) |
| `/meta/agent/approvals` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-approvals-flag-off-1440.png) · [390](uiqa-approvals-flag-off-390.png) |
| `/meta/agent/settings` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-settings-1440.png) · [390](uiqa-settings-390.png) |
| `/meta/agent/settings` | không quyền (account_manager) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-settings-no-permission-1440.png) · [390](uiqa-settings-no-permission-390.png) |
| `/meta/agent/settings` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-settings-empty-1440.png) · [390](uiqa-settings-empty-390.png) |
| `/meta/agent/settings` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-settings-error-1440.png) · [390](uiqa-settings-error-390.png) |
| `/meta/agent/settings` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-settings-flag-off-1440.png) · [390](uiqa-settings-flag-off-390.png) |
| `/meta/agent/preflight` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-preflight-1440.png) · [390](uiqa-preflight-390.png) |
| `/meta/agent/preflight` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-preflight-no-permission-1440.png) · [390](uiqa-preflight-no-permission-390.png) |
| `/meta/agent/preflight` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-preflight-empty-1440.png) · [390](uiqa-preflight-empty-390.png) |
| `/meta/agent/preflight` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-preflight-error-1440.png) · [390](uiqa-preflight-error-390.png) |
| `/meta/agent/preflight` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-preflight-flag-off-1440.png) · [390](uiqa-preflight-flag-off-390.png) |
| `/meta/agent/audit` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-audit-full-1440.png) · [390](uiqa-audit-full-390.png) |
| `/meta/agent/audit` | không quyền (approver) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-audit-full-no-permission-1440.png) · [390](uiqa-audit-full-no-permission-390.png) |
| `/meta/agent/audit` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-audit-full-empty-1440.png) · [390](uiqa-audit-full-empty-390.png) |
| `/meta/agent/audit` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-audit-full-error-1440.png) · [390](uiqa-audit-full-error-390.png) |
| `/meta/agent/audit` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-audit-full-flag-off-1440.png) · [390](uiqa-audit-full-flag-off-390.png) |
| `/meta/agent/trust` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-trust-1440.png) · [390](uiqa-trust-390.png) |
| `/meta/agent/trust` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-trust-no-permission-1440.png) · [390](uiqa-trust-no-permission-390.png) |
| `/meta/agent/trust` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-trust-empty-1440.png) · [390](uiqa-trust-empty-390.png) |
| `/meta/agent/trust` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-trust-error-1440.png) · [390](uiqa-trust-error-390.png) |
| `/meta/agent/trust` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-trust-flag-off-1440.png) · [390](uiqa-trust-flag-off-390.png) |
| `/meta/agent/shadow` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-shadow-1440.png) · [390](uiqa-shadow-390.png) |
| `/meta/agent/shadow` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-shadow-no-permission-1440.png) · [390](uiqa-shadow-no-permission-390.png) |
| `/meta/agent/shadow` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-shadow-empty-1440.png) · [390](uiqa-shadow-empty-390.png) |
| `/meta/agent/shadow` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-shadow-error-1440.png) · [390](uiqa-shadow-error-390.png) |
| `/meta/agent/shadow` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-shadow-flag-off-1440.png) · [390](uiqa-shadow-flag-off-390.png) |
| `/meta/agent/backtest` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-backtest-1440.png) · [390](uiqa-backtest-390.png) |
| `/meta/agent/backtest` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-backtest-no-permission-1440.png) · [390](uiqa-backtest-no-permission-390.png) |
| `/meta/agent/backtest` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-backtest-empty-1440.png) · [390](uiqa-backtest-empty-390.png) |
| `/meta/agent/backtest` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-backtest-error-1440.png) · [390](uiqa-backtest-error-390.png) |
| `/meta/agent/backtest` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-backtest-flag-off-1440.png) · [390](uiqa-backtest-flag-off-390.png) |
| `/meta/agent/agent-health` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-agent-health-1440.png) · [390](uiqa-agent-health-390.png) |
| `/meta/agent/agent-health` | không quyền (approver) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-agent-health-no-permission-1440.png) · [390](uiqa-agent-health-no-permission-390.png) |
| `/meta/agent/agent-health` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-agent-health-empty-1440.png) · [390](uiqa-agent-health-empty-390.png) |
| `/meta/agent/agent-health` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-agent-health-error-1440.png) · [390](uiqa-agent-health-error-390.png) |
| `/meta/agent/agent-health` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-agent-health-flag-off-1440.png) · [390](uiqa-agent-health-flag-off-390.png) |
| `/meta/agent/chat` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-chat-1440.png) · [390](uiqa-chat-390.png) |
| `/meta/agent/chat` | không quyền (client_viewer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-chat-no-permission-1440.png) · [390](uiqa-chat-no-permission-390.png) |
| `/meta/agent/chat` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-chat-empty-1440.png) · [390](uiqa-chat-empty-390.png) |
| `/meta/agent/chat` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-chat-error-1440.png) · [390](uiqa-chat-error-390.png) |
| `/meta/agent/chat` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-chat-flag-off-1440.png) · [390](uiqa-chat-flag-off-390.png) |
| `/meta/agent/memory` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-memory-1440.png) · [390](uiqa-memory-390.png) |
| `/meta/agent/memory` | không quyền (client_viewer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-memory-no-permission-1440.png) · [390](uiqa-memory-no-permission-390.png) |
| `/meta/agent/memory` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-memory-empty-1440.png) · [390](uiqa-memory-empty-390.png) |
| `/meta/agent/memory` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-memory-error-1440.png) · [390](uiqa-memory-error-390.png) |
| `/meta/agent/memory` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-memory-flag-off-1440.png) · [390](uiqa-memory-flag-off-390.png) |
| `/meta/agent/reports/client` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-report-client-1440.png) · [390](uiqa-report-client-390.png) |
| `/meta/agent/reports/client` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-report-client-no-permission-1440.png) · [390](uiqa-report-client-no-permission-390.png) |
| `/meta/agent/reports/client` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-report-client-empty-1440.png) · [390](uiqa-report-client-empty-390.png) |
| `/meta/agent/reports/client` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-report-client-error-1440.png) · [390](uiqa-report-client-error-390.png) |
| `/meta/agent/reports/client` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-report-client-flag-off-1440.png) · [390](uiqa-report-client-flag-off-390.png) |
| `/meta/agent/dashboard` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-dashboard-1440.png) · [390](uiqa-dashboard-390.png) |
| `/meta/agent/dashboard` | không quyền (media_buyer) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-dashboard-no-permission-1440.png) · [390](uiqa-dashboard-no-permission-390.png) |
| `/meta/agent/dashboard` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-dashboard-empty-1440.png) · [390](uiqa-dashboard-empty-390.png) |
| `/meta/agent/dashboard` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-dashboard-error-1440.png) · [390](uiqa-dashboard-error-390.png) |
| `/meta/agent/dashboard` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-dashboard-flag-off-1440.png) · [390](uiqa-dashboard-flag-off-390.png) |
| `/client/meta/agent-summary` | luồng chính | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-1440.png) · [390](uiqa-portal-agent-summary-390.png) |
| `/client/meta/agent-summary` | rỗng | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-empty-1440.png) · [390](uiqa-portal-agent-summary-empty-390.png) |
| `/client/meta/agent-summary` | tenant chưa bật | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-not-enabled-1440.png) · [390](uiqa-portal-agent-summary-not-enabled-390.png) |
| `/client/meta/agent-summary` | cờ máy chủ tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-server-off-1440.png) · [390](uiqa-portal-agent-summary-server-off-390.png) |
| `/client/meta/agent-summary` | lỗi | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-error-1440.png) · [390](uiqa-portal-agent-summary-error-390.png) |
| `/client/meta/agent-summary` | phiên hết hạn (không quyền) | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-unauthorized-1440.png) · [390](uiqa-portal-agent-summary-unauthorized-390.png) |
| `/client/meta/agent-summary` | cờ trang tắt | đạt | đạt, không tràn ngang | đạt | [1440](uiqa-portal-agent-summary-flag-off-1440.png) · [390](uiqa-portal-agent-summary-flag-off-390.png) |
| 12 route `/meta/agent/*` | tất cả cờ GĐ2 tắt | đạt | đạt, không tràn ngang | đạt: "Tính năng đang tắt", không gọi API GĐ2, menu không có mục GĐ2, panel audit-full không hiện | [1440](uiqa-all-flags-off-1440.png) · [390](uiqa-all-flags-off-390.png) |

## Vai trò và cách ly URL (không có ảnh, kiểm bằng assert)

| Trang | Vai trò được xem | Vai trò bị chặn (thấy thông báo thiếu quyền) | Cách ly URL |
|---|---|---|---|
| `/meta/agent/recommendations` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/approvals` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/settings` | admin_tenant, approver, media_buyer | account_manager, client_viewer | đạt |
| `/meta/agent/preflight` | admin_tenant, approver, account_manager | media_buyer, client_viewer | đạt |
| `/meta/agent/audit` (panel audit-full) | admin_tenant | approver, media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/trust` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/shadow` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/backtest` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/agent-health` | admin_tenant | approver, media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/chat` | admin_tenant, approver, media_buyer, account_manager | client_viewer | đạt |
| `/meta/agent/memory` | admin_tenant, approver, media_buyer, account_manager | client_viewer | đạt |
| `/meta/agent/reports/client` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/meta/agent/dashboard` | admin_tenant, approver | media_buyer, account_manager, client_viewer | đạt |
| `/client/meta/agent-summary` | khách đang đăng nhập | phiên hết hạn → thông báo, không dữ liệu | đạt: `client_id`/`tenant_id` trên URL không được gửi đi |

Vai trò AM và MB không xem được đề xuất (recommendations, approvals): giữ nguyên "không" theo prompt, chờ chủ dự án.

## Đặt cạnh trang CRM đã tải đủ dữ liệu

Mốc là `/meta/facebook-ads` với dữ liệu giả đầy đủ ([crm-facebook-ads-1440.png](crm-facebook-ads-1440.png)). Mỗi trang GĐ2 có một ảnh `side-by-side-crm-<trang>.png` (trái: CRM, phải: trang GĐ2) để so khung, cỡ chữ, bảng và thẻ: recommendations, approvals, settings, preflight, audit-full, trust, shadow, backtest, agent-health, chat, memory, report-client, dashboard.

## Lỗi UI nhỏ đã sửa trong C22

- Bảng ở recommendations, approvals, settings (10 bảng), preflight và panel audit-full dùng khung `data-table-wrap--scroll-only` cũ nên ở 390 không có dấu vuốt ngang như các trang C21. Đã chuyển sang `ScrollFrame` dùng chung.
- Settings thiếu dấu cách sau câu "…không có mức tự động chạy."

## Ghi lại, không sửa (nghiệp vụ, khung chung, hoặc chờ chủ dự án)

- Khung portal chung (`PortalPwaShell`) đăng ký `/sw.js` thiếu basePath `/client` nên mọi trang portal có lỗi 404 trong console khi PWA bật. Test portal tắt PWA (`NEXT_PUBLIC_PWA_ENABLED=0`) giống các config ops-web.
- Breadcrumb portal ở 390 bị header sticky che 8px, giống hệt trang `/client/products` có sẵn → lỗi khung chung.
- Trang recommendations và approvals luôn hiện "₫" vì API đề xuất chưa trả đơn vị tiền tệ của tài khoản quảng cáo (báo cáo khách thì theo tiền tệ tài khoản).
- Tab của Settings ở 390 rộng hơn màn hình (cuộn ngang được).
- Shell audit GĐ1 vẫn gửi header `X-Tenant-Id`/`X-Caps` và có chữ "không có dữ liệu" viết thường: thuộc GĐ1, giữ thiết kế C21 §6.
