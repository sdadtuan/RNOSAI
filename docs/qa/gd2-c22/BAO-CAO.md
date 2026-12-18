## Báo cáo đợt C22 – Sửa sau review C21, dashboard GĐ2 riêng, bật portal theo tenant bằng bảng, UI-QA toàn bộ GĐ2

### 1. Nhánh
- Nhánh: `feat/meta-agent-gd2-c22`, xếp chồng trên `feat/meta-agent-gd2-c21` (PR #62, SHA `65c632ad`). Không sửa, không amend, không force-push nhánh C21.
- PR: DRAFT, base `feat/meta-agent-gd2-c21`. SHA cuối là commit chứa báo cáo này nên xem ở đầu mô tả PR hoặc `git log`.

### 2. Commit
| # | SHA | Nội dung |
|---|---|---|
| 1 (đầu) | `ebd60b89` | `fix(meta-agent): C21 review follow-ups` (báo cáo khách đầy đủ theo mẫu, ảnh Bộ nhớ thiếu quyền, dấu vuốt ngang, cột ngày, bỏ chữ lỗi tiếng Anh, ghi chú Trust, kiểm breadcrumb portal) |
| 2 | `7789b031` | `feat(meta-agent): GĐ2 summary on its own dashboard page` |
| 3 | `1eb0ae02` | `feat(meta-agent): per-tenant portal summary setting in database` |
| 4 | `3d97a058` | `test(meta-agent): C22 UI-QA for all GĐ2 pages` (kèm sửa lỗi giao diện nhỏ) |
| 5 (cuối) | xem `git log` | Báo cáo này |

### 3. Mã spec và mẫu
Spec v2.6: FR-3.12 (báo cáo dạng kể), FR-3.13 (white-label), FR-3.14 và AC-33 (không câu nhân quả khi không có holdout), FR-6.11, FR-6.13; mục 1.4 (vai trò, cap); kế hoạch `docs/ke-hoach-meta-agent-gd2-v1.md` dòng C22; ba quyết định của chủ dự án ngày 18/12/2026 (báo cáo khách đầy đủ theo mẫu, dashboard GĐ2 trang riêng, bật portal theo tenant bằng bảng cấu hình); quyết định LLM ngày 15/12/2026 (chỉ Anthropic, không có ô chọn model).

Bộ mẫu `html-templates-rnosai` **có ở gốc repo** (không commit). Đã đối chiếu `preview/report-client.html` (mục 7) và `preview/dashboard.html` (mục 8).

### 4. Bảng điểm review C21 / commit / test hoặc ảnh chứng minh
Ảnh của các điểm 1 đến 6 nằm ở `docs/qa/gd2-c21/` (chụp lại trong commit 1); ảnh dashboard và UI-QA ở `docs/qa/gd2-c22/`.

| # | Điểm review C21 | Commit | Cách sửa | Test hoặc ảnh chứng minh |
|---|---|---|---|---|
| 1 | Báo cáo khách là bản rút gọn | `ebd60b89` | Làm lại theo `report-client.html`: trang A4 white-label (chữ viết tắt và màu thương hiệu từ `portal_client_settings`), nút "In / Lưu PDF (A4)" (`window.print()`, CSS in chỉ giữ trang A4), Tóm tắt tuần này / tuần trước, bốn phần kể, huy hiệu Verifier, khối hiệu quả agent. Số liệu từ API chỉ đọc có sẵn `GET reports/client`, lọc khách ở server, không migration. Chưa có số thì "Chưa đủ dữ liệu" / "Chưa chốt" | Playwright C21: "theo mẫu report-client: A4 white-label, Tóm tắt, 4 phần, Verifier, hiệu quả agent; không bịa số", "khách chưa có số liệu tuần: mọi ô là "Chưa đủ dữ liệu"/"Chưa chốt", không có dòng thay đổi", "bản in: ẩn nút in, bộ lọc, khối nội bộ, menu; chỉ còn trang A4"; Jest Postgres `meta-insights.pg.spec.ts`: "client report: last full week, campaign level only, VND kept, changes with roles, masked, white-label", "client report: no data stays null, bad colour dropped, two currencies are never added, missing table is not an error"; Vitest `insights.spec.ts` (`verifierView`, `weekLabel`, `changeText`, `whoText`, `brandInitials`, `upperFirst`…). Ảnh `report-client-{1440,390}`, `-no-data-`, `-error-`, `-flag-off-`, `-no-permission-`, `report-client-print-1440`, `side-by-side-report-client-vs-template.png` |
| 2 | Thiếu ảnh Bộ nhớ thiếu quyền | `ebd60b89` | Chụp bằng `client_viewer` (bị chặn ở nhóm Meta Ads Agent, giống `chat-no-permission`) | Playwright: "Bộ nhớ khách: client_viewer bị chặn ở nhóm Meta Ads Agent"; ảnh `memory-no-permission-{1440,390}.png` |
| 3 | Bảng 390 không có dấu còn cột bên phải | `ebd60b89` (C21), `3d97a058` (C19, C20) | `ScrollFrame` dùng chung: bóng mép phải và dòng "Vuốt ngang để xem thêm →" khi còn nội dung, không làm tràn trang. Trong UI-QA thấy các bảng C19/C20 cũng thiếu nên chuyển luôn sang `ScrollFrame` | Playwright: "390: bảng rộng có dấu "Vuốt ngang để xem thêm" (Trust, Bộ nhớ, Chat, Backtest)"; UI-QA C22 kiểm dấu này ở luồng chính của 12 trang có bảng; ảnh `{trust,memory,chat,backtest}-scroll-hint-390.png`, `uiqa-*-390.png` |
| 4 | Cột Ngày tính xuống dòng ("2026-12-/14") | `ebd60b89` | Lớp `maa-nowrap` cho cột ngày, giờ (Trust, Shadow, Backtest, Sức khoẻ agent) và ô số tiền báo cáo | Playwright: "cột ngày không xuống dòng ở 390" (đo bằng `Range.getClientRects`, đúng 1 dòng); ảnh `trust-1440.png`, `trust-390.png` |
| 5 | Lỗi hiện thêm "(Internal Server Error)" | `ebd60b89` | Chỉ hiện câu tiếng Việt, bỏ chữ trạng thái HTTP | Playwright: "lỗi 500 không hiện "(Internal Server Error)""; UI-QA C22 kiểm mọi trang ở trạng thái lỗi không có chữ lỗi HTTP tiếng Anh |
| 6 | Ghi chú Trust viết thường | `ebd60b89` | `upperFirst()` lúc hiển thị, dữ liệu gốc giữ nguyên | Playwright: "ghi chú Trust viết hoa chữ đầu"; Vitest `upperFirst` |
| 7 | Breadcrumb portal 390 bị cắt dưới header | `ebd60b89` (chỉ test) | Kiểm: trang có sẵn `/client/products` và trang mới đều bị header sticky che đúng 8px (cùng `top: 68`). Lỗi nằm ở **khung portal chung** nên không sửa, chỉ ghi lại | Playwright portal: "390: breadcrumb của trang mới so với trang portal có sẵn (/client/products), cùng khung chung" |
| 1b | Thẻ GĐ2 nằm trên `/meta/agent`, `/meta/agent/dashboard` chỉ là bí danh | `7789b031` | Mục 8 | Playwright: "/meta/agent không còn thẻ GĐ2; dashboard riêng có số đề xuất, tỷ lệ chấp nhận, Trust Score, chi phí LLM (admin)", "dữ liệu rỗng: tỷ lệ và Trust Score là "Chưa chốt"", "approver: không có chi phí LLM", "media_buyer: thiếu quyền, không lộ số đề xuất; lỗi, thử lại; cờ máy chủ tắt"; Playwright tắt cờ: "cờ giao diện C21 tắt: không gọi API, không có mục menu, không có thẻ GĐ2"; ảnh `hub-before-*`, `hub-after-*`, `dashboard-*` |
| 1c | Portal bật theo biến môi trường | `1eb0ae02` | Mục 9 | Mục 9 |

### 5. Việc của đợt C22
- **Báo cáo khách** (`InsightsScreens.tsx` `ReportA4`, `ReportBody`; API `meta-insights.service.ts` `clientReport`): tuần đầy đủ gần nhất so với tuần trước, chỉ dòng cấp campaign (ad set, ad lặp lại cùng số tiền), giữ tiền tệ của ad account; hai tiền tệ thì không cộng và hiện "Chưa đủ dữ liệu". Thay đổi trong tuần lấy từ đề xuất `accepted_manual` có quyết định accept trong tuần, kèm vai trò người duyệt; bước tiếp theo là đề xuất đang chờ duyệt chưa hết hạn. Chữ đã che PII. Khối Trust Score để ngoài trang A4, đánh dấu "Nội bộ (không in, không gửi khách)".
- **Dashboard GĐ2** (`/meta/agent/dashboard`): mục 8.
- **Bảng cấu hình portal**: mục 9.
- **UI-QA**: mục 10, chi tiết ở `docs/qa/gd2-c22/README.md`.

### 6. File đã đổi (so với C21, 38 file không kể ảnh và báo cáo, +1779/−217)
- NestJS: `meta-agent/{meta-insights.base,meta-insights.service,portal-agent-summary.service}.ts`; spec `meta-insights.http.spec.ts`, `meta-insights.pg.spec.ts`; `.env.example` (đổi tên cờ dashboard, xoá `PTT_META_AGENT_PORTAL_SUMMARY_TENANTS`).
- ops-web: `components/meta-agent/{InsightsScreens,AgentScreens,ApprovalsScreen,AuditFullPanel,PreflightScreen,RecommendationsScreen,SettingsScreen,console-parts}.tsx`, `meta-agent.css`, `app/meta/agent/dashboard/page.tsx`, `ops-nav-meta-agent.ts`, `lib/meta-agent/{insights,insights.spec,console,console.spec,flags,recommendations}.ts`, `.env.example`.
- Kiểm thử giao diện: ops-web `playwright.gd2-c21.config.ts`, `playwright.gd2-c22.config.ts` (mới), `e2e/meta-agent-gd2-c21{.spec,-off.spec,-compare.spec,.helpers}.ts`, `e2e/meta-agent-gd2-c22-uiqa{,-off}.spec.ts` (mới); portal-web `playwright.gd2-c21.config.ts`, `e2e/meta-agent-summary-c21.spec.ts`, `e2e/meta-agent-gd2-c22-uiqa.spec.ts` (mới).
- Migration (chỉ file, không chạy): `docs/specs/2026-12-18-meta-agent-gd2-tenant-portal-settings{,.down}.sql`.
- Tài liệu: `docs/meta-agent-flags.md`, `docs/qa/gd2-c21/` (54 ảnh chụp lại cho các điểm sửa), `docs/qa/gd2-c22/` (176 ảnh, `README.md`, `uiqa-results.json`, `uiqa-portal-results.json`, báo cáo này).
- Dữ liệu test đều là dữ liệu giả; một số dòng mẫu cố ý chứa số điện thoại hoặc email giả để chứng minh lớp che PII.

### 7. Đối chiếu trang báo cáo khách với `report-client.html`
Ảnh đặt cạnh: `docs/qa/gd2-c21/side-by-side-report-client-vs-template.png` (trái: mẫu, phải: trang thật với dữ liệu giả).

| Phần của mẫu | Trên trang | Ghi chú |
|---|---|---|
| Tiêu đề "Báo cáo khách (white-label, A4)" và nút "In / Lưu PDF (A4)" | Có (`MetaAgentPageShell` "Báo cáo khách", nút in từ trình duyệt) | Không chọn giữa PDF Nest hay Python (giữ cả hai, chờ chủ) |
| Logo chữ viết tắt (AG) và màu | Có: chữ viết tắt từ tên white-label, màu `accent_color` nếu đúng dạng `#rrggbb` | Không có ảnh logo; mẫu cũng chỉ dùng chữ viết tắt |
| "Báo cáo tuần dd/mm – dd/mm/yyyy" | Có (`weekLabel`, tuần đầy đủ gần nhất) | |
| Dòng "Agency … (white-label) · gửi Khách …" | Có: tên white-label `portal_client_settings.display_name` · gửi tên khách | Thiếu tên white-label thì "Tên white-label: Chưa chốt" |
| Huy hiệu "Verifier: số khớp DB ✓" | Có (`verifierView`): khớp / lệch / "chưa kiểm báo cáo này" | Hiện luôn là "chưa kiểm" vì `meta_verifier_results` chưa có kết quả theo từng khách cho báo cáo này |
| Tóm tắt: Chi tiêu, Lead (CRM), CPL, CPQL, Doanh thu deal × tuần này / tuần trước | Có đủ 5 dòng | Chi tiêu, Lead, CPL từ `daily_performance`. CPQL "Chưa chốt" (chưa có ngưỡng điểm lead), Doanh thu deal "Chưa đủ dữ liệu" (chưa có nguồn) |
| 1. Tuần này đã đổi gì: Đối tượng, Cũ → mới, Lý do, Ai làm | Có, đủ 4 cột | "Ai làm": "Agent (mã playbook) đề xuất · <vai trò người duyệt> duyệt, làm thủ công" (GĐ2 không tự thực thi) |
| 2. Vì sao | Có | Ghép lý do của các thay đổi đã làm; không có thì "Chưa đủ dữ liệu". Mẫu có câu dẫn chứng biểu đồ; trang không bịa |
| 3. Kết quả sau thay đổi + nhãn "Chỉ báo yếu · mức tin cậy thấp" | Có nhãn và câu "không chứng minh nhân quả" | Số trước/sau luôn "Chưa đủ dữ liệu": chưa có nguồn số liệu kết quả 72h được chốt |
| 4. Bước tiếp theo | Có: đề xuất đang chờ duyệt | Không có thì "Chưa có đề xuất nào đang chờ duyệt." |
| Hiệu quả của agent: đề xuất tuần, chấp nhận (%), Trust Score | Có: đề xuất, chấp nhận (tỷ lệ), từ chối, hoãn | Trust Score để ở khối nội bộ ngoài A4 (không in), khác mẫu; giống báo cáo Python `narrative_report` |
| Chân trang múi giờ và "không chứa dữ liệu cá nhân" | Có | Múi giờ lấy từ `llm.cap_timezone` |

### 8. Dashboard GĐ2 ở trang riêng
**Cách làm:** `/meta/agent/dashboard` trước đây chỉ dựng lại `HubScreen`, không có nội dung dashboard thật (dashboard chi tiêu, lead, CPQL, sức khoẻ tài khoản trong `preview/dashboard.html` chưa có trong repo ở route này). Vì vậy theo prompt, **trang riêng chỉ gồm phần GĐ2**, trong khung `MetaAgentPageShell`:
- Thẻ "Agent GĐ2 · tháng này": số đề xuất (kèm số chờ duyệt), tỷ lệ chấp nhận kèm n (null là "Chưa chốt"), Trust Score đã có điểm, chi phí LLM tháng (chỉ admin). Kèm danh sách các trang GĐ2 đang bật.
- Bỏ thẻ khỏi `/meta/agent`. Thêm mục menu "Dashboard agent".
- Cờ riêng, mặc định OFF: `NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED` và `PTT_META_AGENT_GD2_DASHBOARD_ENABLED` (đổi tên từ `*_DASHBOARD_CARD_ENABLED`; mã tắt `gd2_dashboard_disabled`). Chỉ đọc.

Ảnh trước và sau (`docs/qa/gd2-c22/`):
- Trước: `hub-before-1440.png`, `hub-before-390.png` (`/meta/agent` có thẻ GĐ2).
- Sau: `hub-after-1440.png`, `hub-after-390.png` (`/meta/agent` không còn thẻ); `dashboard-{1440,390}.png`.
- Trạng thái: `dashboard-empty-*`, `dashboard-error-*`, `dashboard-flag-off-*` (cờ máy chủ tắt), `dashboard-ui-flag-off-*` (cờ giao diện tắt), `dashboard-no-permission-*`.

### 9. Bảng cấu hình portal theo tenant
| Mục | Nội dung |
|---|---|
| Tên bảng | `meta_tenant_portal_settings` (`tenant_id UUID` khoá chính, tham chiếu `tenants(id) ON DELETE CASCADE`; `portal_summary_enabled BOOLEAN NOT NULL DEFAULT FALSE`; `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`; `updated_by TEXT`) |
| RLS | `ENABLE` và `FORCE ROW LEVEL SECURITY`, policy `ptt_meta_tenant_meta_tenant_portal_settings` chỉ theo tenant (giống `meta_verifier_results`) |
| File migration | `docs/specs/2026-12-18-meta-agent-gd2-tenant-portal-settings.sql` (ghi `schema_migrations` phiên bản `c22-tenant-portal-settings`), file down `…tenant-portal-settings.down.sql`. **Không chạy trên production** |
| Cách đọc | `PortalAgentSummaryService.tenantEnabled()`: tenant lấy từ phiên portal và bảng `clients` như trước, đọc trong `runWithMetaTenant`. Chỉ `portal_summary_enabled = TRUE` mới hiện. Không có dòng, `FALSE`, thiếu bảng (42P01) hoặc thiếu cột (42703) thì trả "chưa bật" (`portal_summary_not_enabled`); lỗi khác ném ra |
| Biến môi trường | Đã bỏ `PTT_META_AGENT_PORTAL_SUMMARY_TENANTS` khỏi code (`meta-insights.base.ts`), `services/ptt-crm-api/.env.example` và tài liệu cờ. Cờ máy chủ `PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` vẫn giữ, mặc định OFF |
| Màn hình / API bật tắt | Không làm (chưa chốt vai trò nào được bật). Câu hỏi ở mục 15 |
| Test fail-closed, Postgres thật (`meta-insights.pg.spec.ts`) | "portal: enabled row shows only the signed-in client, no trust or LLM data; other tenants unaffected"; "portal: FALSE row and no row both mean not enabled"; "portal: table or column missing (migration not run) means not enabled, never an error"; "portal settings: RLS on means a tenant reads only its own row; the down file drops the table" |
| Test HTTP (`meta-insights.http.spec.ts`) | "client of an enabled tenant sees only its own summary…", "tenant that did not turn it on: not enabled, no recommendation query", "settings table not migrated yet: not enabled (fail-closed), no recommendation query", "flag off: disabled before any query" |
| Playwright portal | "tenant chưa được bật: báo "Chưa mở"" (C21) và UI-QA C22 trạng thái "tenant chưa bật" |

### 10. UI-QA toàn bộ trang GĐ2
Bảng đầy đủ (trang / trạng thái / 1440 / 390 / kết quả / ảnh, 73 dòng) và bảng vai trò, cách ly URL ở `docs/qa/gd2-c22/README.md`. Tóm tắt:

| Trang | Luồng chính | Thiếu quyền | Rỗng | Lỗi | Cờ máy chủ tắt | Cách ly URL | Ảnh |
|---|---|---|---|---|---|---|---|
| `/meta/agent/recommendations` (C19) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-recommendations*` |
| `/meta/agent/approvals` (C19) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-approvals*` |
| `/meta/agent/settings` (C20) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-settings*` |
| `/meta/agent/preflight` (C20) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-preflight*` |
| `/meta/agent/audit`, panel audit-full (C20) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-audit-full*` |
| `/meta/agent/trust` (C21) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-trust*` |
| `/meta/agent/shadow` (C21) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-shadow*` |
| `/meta/agent/backtest` (C21) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-backtest*` |
| `/meta/agent/agent-health` (C21) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-agent-health*` |
| `/meta/agent/chat` (C21) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-chat*` |
| `/meta/agent/memory` (C21) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-memory*` |
| `/meta/agent/reports/client` (C21, C22) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-report-client*` |
| `/meta/agent/dashboard` (C22) | đạt | đạt | đạt | đạt | đạt | đạt | `uiqa-dashboard*` |
| `/client/meta/agent-summary` (portal) | đạt | đạt (phiên hết hạn) | đạt | đạt | đạt (và "tenant chưa bật") | đạt | `uiqa-portal-agent-summary*` |
| 12 route, tất cả cờ giao diện tắt | – | – | – | – | đạt ("Tính năng đang tắt", không gọi API GĐ2, không mục menu) | – | `uiqa-all-flags-off-*` |

Mỗi ô "đạt" gồm: ảnh 1440 và 390, 390 không tràn ngang, console sạch, không PII, không `ALLOW_AUTO`, không nút ghi lên Meta, không chữ lỗi HTTP tiếng Anh, tiền kiểu Việt Nam, null là "Chưa chốt", request GĐ2 không mang header `X-Tenant-Id`/`X-Caps`/`X-Actor`/`X-Client-Id`. Ảnh đặt cạnh trang CRM `/meta/facebook-ads` đã tải đủ dữ liệu: `side-by-side-crm-<trang>.png` cho 13 trang, mốc `crm-facebook-ads-1440.png`.

### 11. Lỗi còn lại
**Đã sửa trong C22**
1. Báo cáo khách rút gọn → đầy đủ theo mẫu (điểm 1).
2. Thiếu ảnh Bộ nhớ thiếu quyền (điểm 2).
3. Bảng 390 thiếu dấu vuốt ngang ở C21 (điểm 3), và ở C19/C20 (recommendations, approvals, settings 10 bảng, preflight, panel audit-full) tìm thấy trong UI-QA.
4. Cột ngày xuống dòng (điểm 4).
5. Chữ "(Internal Server Error)" (điểm 5).
6. Ghi chú Trust viết thường (điểm 6).
7. Đầu trang báo cáo ở 390 bị bóp hẹp (tìm thấy khi làm điểm 1).
8. Settings thiếu dấu cách sau "…không có mức tự động chạy." (UI-QA).

**Chờ chủ dự án hoặc thuộc phần khác (không tự sửa)**
1. Khung portal chung: breadcrumb ở 390 bị header sticky che 8px, giống trang `/client/products` có sẵn.
2. Khung portal chung: `PortalPwaShell` đăng ký `/sw.js` thiếu basePath `/client`, nên khi PWA bật mọi trang portal có lỗi 404 trong console. Test portal chạy với `NEXT_PUBLIC_PWA_ENABLED=0` (giống các config ops-web).
3. Recommendations và approvals (C19) luôn hiện "₫" vì API đề xuất chưa trả tiền tệ của ad account. Cần thêm trường tiền tệ vào API (thay đổi nghiệp vụ).
4. Báo cáo khách: Verifier chưa có kết quả theo khách nên luôn "chưa kiểm"; CPQL "Chưa chốt" (chưa có ngưỡng điểm lead); Doanh thu deal và kết quả 72h "Chưa đủ dữ liệu" (chưa có nguồn).
5. Báo cáo khách: Trust Score để ngoài trang A4 (khác mẫu), không có ảnh logo (chỉ tên và màu).
6. Ai được bật/tắt `meta_tenant_portal_settings` (chưa có màn hình hay API).
7. Tab của Settings ở 390 rộng hơn màn hình (cuộn ngang được, không tràn trang).
8. Shell audit GĐ1 vẫn gửi `X-Tenant-Id`/`X-Caps` và có chữ "không có dữ liệu" viết thường: thuộc GĐ1, giữ thiết kế mục 6 báo cáo C21.

### 12. Migration
Một file migration mới, **chỉ là file, chưa chạy ở đâu ngoài Postgres tạm**: `docs/specs/2026-12-18-meta-agent-gd2-tenant-portal-settings.sql` và file down (mục 9). Test Postgres chạy trên Postgres tạm trong `/tmp` (cổng 55442, DB `rnosai_c22_test`). Không đụng DB production, không đụng cổng 5432 hay 5433.

### 13. Cờ tính năng
Mọi cờ `PTT_META_AGENT_*` giữ mặc định OFF. Thay đổi so với C21:

| Trang | Cờ giao diện | Cờ API | Mã khi tắt |
|---|---|---|---|
| Dashboard GĐ2 `/meta/agent/dashboard` | `NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED` (đổi tên từ `…_DASHBOARD_CARD_ENABLED`) | `PTT_META_AGENT_GD2_DASHBOARD_ENABLED` (đổi tên) | `gd2_dashboard_disabled` |
| Portal tóm tắt | `NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` | `PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` và bảng `meta_tenant_portal_settings` (bỏ `PTT_META_AGENT_PORTAL_SUMMARY_TENANTS`) | `portal_summary_disabled`, `portal_summary_not_enabled` |

Không sửa `.env`; chỉ đổi `.env.example` (đổi tên cờ, xoá biến danh sách tenant).

### 14. Kết quả kiểm thử
Baseline = C21 (`65c632ad`) chạy trong worktree riêng, cùng máy, cùng script, cùng Postgres tạm (C21 trên DB `rnosai_c21b_test`, C22 trên `rnosai_c22_test`).

| Bộ test | C21 (baseline) | C22 | Kết luận |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 7 failed, 230 passed, 1 skipped | 7 failed, 230 passed, 1 skipped | Cùng đúng 7 test hỏng sẵn (diff rỗng) |
| Jest `ptt-crm-api` toàn bộ (có Postgres tạm) | 28 suite fail, 32 test fail, 6063 passed (*) | 28 suite fail, 32 test fail, 6069 passed | Cùng tập suite hỏng (diff rỗng); +6 test mới đều pass |
| Vitest `ops-web` | 9 failed, 1767 passed (6 file hỏng) | 9 failed, 1771 passed (6 file hỏng) | Cùng tập file hỏng (diff rỗng); +4 test mới đều pass |
| `tsc --noEmit` ops-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi (diff rỗng) | Không đổi, không lỗi nào ở file meta |

(*) Lượt Jest C21 chạy lại trong C22 bị dừng giữa chừng vì ổ đĩa máy đầy (`ENOSPC`, còn khoảng 130 MB). Số C21 ở bảng lấy từ lượt Jest toàn bộ của đợt C21 trên cùng code (các commit sau đó của C21 chỉ đổi tài liệu và `.env.example`); danh sách suite hỏng so với C22 trùng khớp.

| Bộ test | Kết quả C22 |
|---|---|
| Jest `src/meta-agent` (Postgres tạm) | 193/193 pass |
| Playwright UI-QA C22 ops-web (cờ bật) | 80 passed |
| Playwright UI-QA C22 ops-web (tất cả cờ tắt) | 1 passed |
| Playwright UI-QA C22 portal (cờ bật, cờ tắt) | 7 passed, 1 passed |
| Playwright C21 (cờ bật, cờ tắt) | 37 passed, 1 passed |
| Playwright portal C21 (cờ bật, cờ tắt) | 6 passed, 1 passed |
| Playwright C20 (`on`, `off`, `partial`) | 44, 3, 3 passed |
| Playwright C19 | 29 passed |

Cách chạy lại (`PLAYWRIGHT_BROWSERS_PATH=$HOME/Library/Caches/ms-playwright`): xem `docs/qa/gd2-c22/README.md`. Jest Postgres: `PTT_META_TENANT_TEST_DATABASE_URL=postgresql://…/<db có chữ test> npx jest src/meta-agent`.

### 15. Câu hỏi cho chủ dự án
1. Ai được bật/tắt `meta_tenant_portal_settings.portal_summary_enabled` (admin tenant, quản trị nền tảng, hay chỉ qua SQL), và có cần màn hình, API, nhật ký audit cho việc này không?
2. Recommendations và approvals: thêm tiền tệ ad account vào API đề xuất để hiện đúng đơn vị (hiện luôn "₫")?
3. Báo cáo khách: nguồn cho CPQL (ngưỡng điểm lead), Doanh thu deal và kết quả sau 72h là gì? Verifier có kiểm riêng báo cáo khách không? Trust Score có đưa vào trang A4 như mẫu không (hiện để nội bộ)? Có cần ảnh logo không?
4. Khung portal chung (breadcrumb bị che 8px ở 390, service worker thiếu basePath): sửa ở đợt nào, ai làm?
5. Các câu còn mở, giữ nguyên, chưa tự chốt: route và cap mới (Q-N10); bảng R2/R3/R4; account_manager và media_buyer xem đề xuất (đang "không"); migration `client_id` cho `meta_audit_findings` (chưa làm); PDF Nest hay Python (giữ cả hai); màn GĐ1 dùng header tin cậy (thiết kế mục 6 báo cáo C21, chưa làm).

### 16. Đề xuất đợt tiếp theo
Chốt các câu ở mục 15, nhất là Q-N10 và vai trò bật portal. Trước khi bật bất kỳ cờ nào ngoài môi trường thử: làm phần màn GĐ1 theo thiết kế mục 6 báo cáo C21.

**Dừng sau C22. Chờ chủ dự án duyệt.**
