## Báo cáo đợt C21 – Giao diện 3: Trust Score, Shadow, Backtest, Sức khoẻ agent, Chat, Bộ nhớ, Báo cáo khách, Portal (kèm sửa các điểm review C20)

### 1. Nhánh
- Nhánh: `feat/meta-agent-gd2-c21`, xếp chồng trên `feat/meta-agent-gd2-c20` (PR #61, SHA `1ae05356`). Không sửa, không amend, không force-push nhánh C20.
- PR: DRAFT, base `feat/meta-agent-gd2-c20`. Link và SHA cuối ghi ở đầu mô tả PR (SHA cuối là commit chứa báo cáo này nên không tự ghi vào chính nó được).

### 2. Commit
| # | SHA | Nội dung |
|---|---|---|
| 1 (đầu) | `456cdfcd` | `fix(meta-agent): C20 review follow-ups (fail-closed autonomy, ownership checks, export audit)` |
| 2 | `1e1bffdd` | `fix(meta-agent): C20 UI and report follow-ups` |
| 3 | `696a074e` | `fix(meta-agent): remove trusted headers and internal key from staff routes` |
| 4 | `c727e8b2` | `feat(meta-agent): C21 UI part 3 (trust, shadow, backtest, agent health, chat, memory, client report, portal summary)` (kèm test Jest, Vitest, Playwright, ảnh) |
| 5 (cuối) | xem `git log` | Báo cáo này, bảng cờ C21 trong `docs/meta-agent-flags.md`, mẫu cờ OFF trong ba file `.env.example` |

### 3. Mã spec
Spec v2.6: FR-6.x (đề xuất, feedback; FR-6.5 lý do và bình luận), mục 1.4 (vai trò, cap), mục 9 (mức tự chủ, tham số), NFR-O.4 (sức khoẻ agent, phần GĐ2); kế hoạch `docs/ke-hoach-meta-agent-gd2-v1.md` dòng C21 và Q-N8, Q-N10; quyết định LLM ngày 15/12/2026 (chỉ Anthropic, không fallback, trần trong `policy_params`, không có ô chọn model).

**Bộ mẫu `html-templates-rnosai` KHÔNG có trên máy** (không có ở gốc repo, ở worktree hay ở chỗ khác trên máy). C21 làm theo đúng các mẫu đã dùng ở C19/C20 trong repo: `MetaAgentPageShell`, component `@rnosai/ui` (`Card`, `Table`, `StatCard`, `Select`, `Button`), CSS tiền tố `maa-`, route `/meta/agent/*`, portal dùng `PortalPageShell`. Trang báo cáo khách không đối chiếu được với `report-client.html` của bộ mẫu; cần kiểm lại khi có bộ mẫu.

### 4. Bảng điểm review C20 / commit / test chứng minh
| # | Điểm review C20 | Commit | Cách sửa | Test chứng minh |
|---|---|---|---|---|
| 1.1 | `maxAutonomyLevel()` mặc định `L1` khi thiếu `autonomy.max_level` | `456cdfcd` | Fail-closed: thiếu hoặc giá trị lạ thì là `null` ("Chưa chốt"), chỉ cho ghi L0; hạ về L0 vẫn được | `c20-review.spec.ts`: "a missing or unknown value is "not decided" (null) and only L0 may be written", "with no max_level the API refuses L1 for autonomy and playbooks before any SQL, and reports null", "with no max_level, lowering to L0 still works (the safe direction)" |
| 1.2 | Ad account và đối tượng ghim chỉ kiểm regex | `456cdfcd` | Ad account phải có trong `client_channel_accounts` (kênh meta, đang hoạt động) của đúng khách trong đúng tenant; đối tượng ghim phải là campaign, ad set hoặc ad mà `daily_performance` gắn với khách đó. Không thuộc thì 403 (`ad_account_scope_denied`, `object_scope_denied`); bảng ánh xạ không dùng được thì từ chối ghi (`*_mapping_unavailable`). Không tạo migration | `c20-review.spec.ts`: "an ad account not linked to the client in this tenant is 403 and nothing is inserted", "a pinned object not tied to the client in this tenant is 403…", "no usable mapping table means the write is refused (fail closed)…"; `meta-console.pg.spec.ts` (Postgres thật): "autonomy: an ad account of another client, another tenant, unknown or revoked is 403 and writes nothing", "pins: an object of another client or tenant is 403; ad set and ad ids of the own client are accepted" |
| 1.3 | Xuất PDF audit không ghi nhật ký | `456cdfcd` | Ghi một dòng `meta_agent_audit_log` nối chuỗi băm (người xuất, tenant, thời điểm, số dòng) trong cùng transaction; nhật ký audit tắt thì 409, giao diện ẩn nút PDF | `c20-review.spec.ts`: "writes one hash-chained audit row with exporter, tenant and row count in the same transaction", "audit log off: no export at all (409)…"; `meta-console.pg.spec.ts`: "PDF export writes one chained audit row (exporter, tenant, time, row count); audit log off refuses it" |
| 1.4 | `setMetaTenantSession` (`enterWith`) còn export | `456cdfcd` | Đã xoá khỏi `meta-tenant-scope.ts`; chỉ còn `runWithMetaTenant` | `meta-tenant-scope.spec.ts`: "outside runWithMetaTenant there is no tenant, and the tenant does not leak out of it", "production code cannot bind a tenant to the whole async context any more" |
| 1.5 | `reason_code` và độ dài `comment` của feedback | `456cdfcd` | Đọc `feedback.reason_codes` và `feedback.comment_max_chars` từ `policy_params`. Hiện cả hai chưa có trong `policy_params` nên giữ tự do, không giới hạn (không tự đặt số); có giá trị thì máy chủ kiểm trước khi chạm SQL | `c20-review.spec.ts`: "today neither a reason list nor a comment limit is configured: free text, no limit", "a configured list and limit are enforced", "the service rejects a too long comment before any SQL when a limit exists" |
| 2.1 | Tab LLM: ngưỡng 70%/90%/100% và hạn mức theo vai trò | `1e1bffdd` | Ngưỡng đọc từ `llm.cap_warn_ratio`, `llm.cap_light_only_ratio`, `llm.cap_stop_ratio`; mức dùng tenant ngày/tháng; hạn mức chat theo vai trò từ `agents.role_monthly_cap_usd`. Thiếu ngưỡng thì "Chưa chốt", không bao giờ là "trong hạn". Không hiện tên model | `c20-review.spec.ts`: "warn, light-only and stop follow the configured ratios", "a missing cap or threshold is "not decided" (null), never "ok"", "the API reports thresholds, tenant usage and per-role chat quotas, and no user id or model name"; Playwright C20: "C21 LLM: ngưỡng 70%/90%/100% đọc từ tham số…", "C21 LLM trạng thái …: thông báo do máy chủ tính" |
| 2.2 | Tab Tham số dài một cột | `1e1bffdd` | Ô tìm (tên, giá trị, nguồn) và nhóm theo tiền tố (`llm.`, `autonomy.`, `utm.`…) | Playwright C20: "C21 tham số: ô tìm (tên, giá trị, nguồn) và nhóm theo tiền tố llm., autonomy., utm."; `console.spec.ts` |
| 2.3 | Thiếu ảnh không quyền, lỗi, cờ tắt | `1e1bffdd` | Thêm vào `docs/qa/gd2-c20/`: `settings-no-permission-*`, `preflight-no-permission-*`, `audit-full-no-permission-*`, `audit-full-error-*`, `audit-full-flag-off-*`, `settings-llm-stopped-*` | Playwright C20: "C21 ảnh: không quyền ở Cài đặt (account_manager)", "C21 ảnh: không quyền, lỗi, cờ tắt của Luật AUD đầy đủ; nhật ký audit tắt thì không có nút PDF" |
| 2.4 | Báo cáo C20 mục 15 câu 7 còn hỏi trần LLM | `1e1bffdd` | Chỉ giữ ngưỡng luật AUD (Q-N8); trần LLM ghi là đã chốt 15/12/2026 | `docs/qa/gd2-c20/BAO-CAO.md` mục 15 câu 7 |
| 3.1 | `meta-tenant-rbac.controller` dùng khoá nội bộ | `696a074e` | Chuyển sang `StaffOnlyGuard`; tenant và cap lấy từ `MetaPrincipalService`. Gán vai trò cần `tenant_users:manage`, người được gán phải là nhân viên của tenant trong phiên (`staffUserInTenant`). Không có job nội bộ nào gọi route này (đã tìm trong repo), nên không tách route nội bộ | `meta-tenant-rbac.controller.spec.ts` (HTTP thật, 8 test): 401 khi không có token, có khoá nội bộ, token trên URL, token chat; "ignores X-Tenant-Id, X-Caps and X-Actor: a media_buyer of tenant B cannot assign roles", "admin assigns inside the session tenant only, whatever the headers or body say", "a user who is not staff of the session tenant cannot be given a role (403, nothing written)", "unknown role is refused before any write", "flag off does not write or resolve anyone", "check reads only the session tenant…"; `meta-principal.service.spec.ts`: "staffUserInTenant: own tenant only…" |
| 3.2 | Màn GĐ1 gửi X-Tenant-Id, X-Caps, X-Actor tới Flask | không có commit | **Chỉ có thiết kế** (mục 6): thay đổi chạm `AgentScreens.tsx`, `studio-main.js`, API Flask `studio_api.py` và toàn bộ e2e GĐ1, quá lớn cho một commit. Không làm dở dang | – |

### 5. Việc của đợt C21

**API NestJS** (`/api/v1/meta-agent/...`, `MetaInsightsController`, `StaffOnlyGuard`): Bearer-only, cap từ `TENANT_ROLE_TEMPLATES` qua `MetaPrincipalService`, tenant theo từng yêu cầu (`runWithMetaTenant`), lọc khách ở SQL, khách ngoài phạm vi là 403 (không trả danh sách rỗng). Mọi route đều chỉ đọc.
- GET `trust`, `shadow`, `backtest`, `agent-health`, `chat`, `memory`, `reports/client`, `dashboard-card`; POST `chat` (trả lời giả, không ghi gì).
- Portal: GET `/api/v1/portal/meta/agent-summary` (`PortalJwtGuard`). Khách lấy từ JWT portal, tenant lấy từ bảng `clients`. Cần cờ máy chủ và tenant nằm trong danh sách bật.
- Module chỉ được nạp khi có ít nhất một cờ API C21 bật (`metaInsightsImports()` trong `app.module.ts`). Cờ tắt thì trả `{ ok: false, error: '*_disabled' }` trước khi đọc phiên hay DB.
- Chữ trả về được che PII (`maskText`). Bộ nhớ khách trả `summary`, không trả payload gốc, và ẩn loại `decision` với người không có `meta_agent_rec:view`.
- Chat: hạn mức của chính người gọi theo vai trò (`agents.role_monthly_cap_usd`), tính trên `meta_llm_spend` của người đó trong tháng (múi giờ `llm.cap_timezone`). Hết hạn mức thì 409 `chat_quota_reached`, chưa có hạn mức thì 409 `chat_quota_unset`. Câu trả lời giả dựng từ số đếm người gọi được xem; không gọi LLM, không lưu câu hỏi, không lặp lại câu hỏi, không nhận tên model hay tenant trong body.

**Giao diện ops-web** (`InsightsScreens.tsx`, `lib/meta-agent/insights.ts`): bảy trang mới và thẻ GĐ2 trên Trung tâm agent. Trình duyệt chỉ gửi Bearer; lọc khách là tham số truy vấn, máy chủ lọc lại. Không có nút ghi, không có ô chọn model, không có `ALLOW_AUTO`, ghi rõ "tối đa L1, không tự nâng mức".

**Portal** (`services/portal-web`, `/client/meta/agent-summary`, `PortalPageShell`): tóm tắt "agent đã làm gì" bốn phần và hai số đếm. Không có Trust Score, chi phí LLM, ghi chú nội bộ hay khách khác.

### 6. Kết quả phần siết header
- **`meta-tenant-rbac.controller`: ĐÃ LÀM XONG** (commit `696a074e`, mục 4 dòng 3.1).
- **Màn GĐ1 dùng header tin cậy: CHỈ CÓ THIẾT KẾ, chưa sửa code.** Đường đi hiện tại: `AgentScreens.tsx` (`useRows`) gửi `X-Tenant-Id`, `X-Caps`, `X-Actor` tới `studio-main.js`, rồi tới Flask `studio_api.py`; Flask tin các header này và mở CORS `*`. Thiết kế đề xuất:
  1. Thêm module Nest thật `/api/v1/meta-studio/*` dùng `StaffOnlyGuard`. Nest tự xác định tenant, cap, actor qua `MetaPrincipalService`, rồi gọi Flask nội bộ bằng khoá nội bộ chỉ nằm ở máy chủ và header tenant/cap/actor có chữ ký (HMAC, kèm thời điểm).
  2. `AgentScreens.tsx` chỉ gửi Bearer tới Nest; `studio-main.js` thôi chuyển header từ trình duyệt.
  3. Flask từ chối mọi yêu cầu thiếu khoá nội bộ hoặc chữ ký sai, bỏ CORS `*`, chỉ nghe trên mạng nội bộ.
  4. Viết lại các bộ e2e GĐ1 (đang gửi header trực tiếp) theo cơ chế mới.
  Cho đến khi làm xong, **không bật cờ màn GĐ1 nào ngoài môi trường thử.**

### 7. File đã đổi (so với C20, 59 file không kể ảnh và báo cáo này, +4939/−215 gồm cả commit 1 đến 3)
- NestJS (C21): `meta-agent/{meta-insights.base,meta-insights.service,meta-insights.controllers,meta-insights.module,portal-agent-summary.service}.ts`; spec `meta-insights.http.spec.ts`, `meta-insights.pg.spec.ts`; `app.module.ts` (gắn `metaInsightsImports()`); `meta-intelligence/meta-rbac.util.ts` (cap đề xuất `meta_agent_chat:read`).
- NestJS (commit 1 và 3): `settings.service.ts`, `audit-full.service.ts`, `recommendations.service.ts`, `meta-alerts/meta-tenant-scope.ts`, `meta-principal.service.ts`, `meta-tenant-rbac.{controller,service,module}.ts` và các spec của chúng; `c20-review.spec.ts` (mới).
- ops-web: `app/meta/agent/{trust,shadow,backtest,agent-health,chat,memory,reports/client,dashboard}/page.tsx`, `components/meta-agent/InsightsScreens.tsx`, `AgentScreens.tsx` (chỉ thêm `<Gd2DashboardCard />`), `meta-agent.css`, `ops-nav-meta-agent.ts`, `lib/meta-agent/{insights.ts,insights.spec.ts,console.ts,flags.ts}`, `.env.example`; commit 1 và 2: `SettingsScreen.tsx`, `AuditFullPanel.tsx`, `console.spec.ts`.
- portal-web: `app/meta/agent-summary/page.tsx`, `.env.example`.
- Kiểm thử giao diện: ops-web `playwright.gd2-c21.config.ts`, `e2e/meta-agent-gd2-c21{.spec,-off.spec,-compare.spec,.helpers}.ts`; portal-web `playwright.gd2-c21.config.ts`, `e2e/meta-agent-summary-c21.spec.ts`; C20 `e2e/meta-agent-gd2-c20{.spec,.helpers}.ts`.
- Tài liệu: `docs/meta-agent-flags.md` (bảng cờ C21), `docs/qa/gd2-c21/` (97 ảnh và báo cáo này), `docs/qa/gd2-c20/` (ảnh bổ sung, mục 15 câu 7).
- Toàn bộ dữ liệu test là dữ liệu giả. Một số dòng mẫu cố ý chứa số điện thoại hoặc email giả để chứng minh lớp che PII hoạt động; không có PII thật.

### 8. Migration
Không có migration mới. C21 đọc các bảng đã có: `meta_trust_scores`, `meta_shadow_actions`, `meta_backtest_runs`, `meta_agent_runs`, `meta_agent_role_runs`, `meta_verifier_results`, `meta_llm_spend`, `meta_client_memory`, `meta_recommendations`, `tenant_role_assignments`, `staff_user_clients`, `clients`. Test Postgres chạy trên Postgres tạm trong `/tmp` (cổng 55441, DB `rnosai_c21_test`, schema riêng `c21_insights`), áp DDL từ `docs/specs/2026-12-15-meta-agent-gd2-*.sql`. Riêng `agent-run-durability.sql` không áp được vì nó kiểm schema `public`; test thêm cột `playbook_code` cho `meta_shadow_actions` ngay trong schema test. Không đụng DB production, không đụng cổng 5432 hay 5433.

### 9. Cờ tính năng
Mỗi trang một cờ giao diện và một cờ API, **tất cả mặc định OFF**. Bảng đầy đủ ở `docs/meta-agent-flags.md`.

| Trang | Cờ giao diện (mới) | Cờ API (mới) | Mã khi tắt |
|---|---|---|---|
| Trust Score | `NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED` | `PTT_META_AGENT_TRUST_UI_ENABLED` | `trust_disabled` |
| Shadow | `NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED` | `PTT_META_AGENT_SHADOW_UI_ENABLED` | `shadow_disabled` |
| Backtest | `NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED` | `PTT_META_AGENT_BACKTEST_UI_ENABLED` | `backtest_disabled` |
| Sức khoẻ agent | `NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED` | `PTT_META_AGENT_HEALTH_UI_ENABLED` | `agent_health_disabled` |
| Chat | `NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED` | `PTT_META_AGENT_CHAT_UI_ENABLED` | `chat_disabled` |
| Bộ nhớ khách | `NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED` | `PTT_META_AGENT_MEMORY_UI_ENABLED` | `memory_disabled` |
| Báo cáo khách | `NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED` | `PTT_META_AGENT_CLIENT_REPORT_UI_ENABLED` | `client_report_disabled` |
| Thẻ GĐ2 | `NEXT_PUBLIC_PTT_META_AGENT_DASHBOARD_CARD_ENABLED` | `PTT_META_AGENT_DASHBOARD_CARD_ENABLED` | `dashboard_card_disabled` |
| Portal tóm tắt | `NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` (portal-web) | `PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` và `PTT_META_AGENT_PORTAL_SUMMARY_TENANTS` | `portal_summary_disabled`, `portal_summary_not_enabled` |

Cờ giao diện tắt: trang hiện "Tính năng đang tắt", không gọi API, ẩn mục menu, không có thẻ GĐ2. Không đổi `.env` hay cấu hình production; chỉ thêm dòng mẫu `=0` vào `.env.example`.

### 10. Bảng tham số
C21 không đặt ngưỡng số mới. Mọi giá trị hiển thị lấy từ `policy_params` (qua `policy-params.generated.json`) hoặc `TENANT_ROLE_TEMPLATES`; `null` hiển thị "Chưa chốt".

| Khoá | Giá trị | Trạng thái gốc | Dùng ở |
|---|---|---|---|
| `trust_score.window_days`, `trust_score.min_decisions` | 28, 30 | Mặc định đề xuất, cần duyệt | Trust Score |
| `trust_score.min_acceptance_rate`, `min_improvement_72h_rate`, `worsen_tolerance_pct` | null, "Chưa chốt" | null | Trust Score (không hiện là đạt) |
| `shadow.match_window_hours`, `shadow.min_days` | 24, 14 | Mặc định đề xuất, cần duyệt | Shadow |
| `shadow.min_agreement_rate` | null | null | Shadow |
| `backtest.allow_cap_violations` | 0 | Đã chốt | Backtest |
| `backtest.min_history_days`, `min_agreement_rate`, `max_false_positive_rate`, `step_minutes`, `max_steps` | null | null | Backtest ("Bước replay: Chưa chốt") |
| `memory.retention_days` | null | null | Bộ nhớ ("Lưu đến: Chưa chốt") |
| `memory.learning_scope`, `memory.cross_tenant_learning` | `ranking_only`, false | Đã chốt | Bộ nhớ |
| `agents.role_monthly_cap_usd` | admin 15, media_buyer 25, account_manager 15, approver 5, client 5 USD/tháng | Đã chốt | Chat, tab LLM |
| `llm.cap_warn_ratio`, `cap_light_only_ratio`, `cap_stop_ratio` | 0.70, 0.90, 1 | Đã chốt | Chat (trạng thái hạn mức), tab LLM |
| `llm.tenant_monthly_cap_usd` | 60 | Đã chốt | Sức khoẻ agent, thẻ GĐ2 |
| `llm.cap_timezone` | `Asia/Ho_Chi_Minh` | Mặc định đề xuất, cần duyệt | Cửa sổ tháng của mọi số liệu C21 |
| `chat.retention_days` | null | null | Chat không lưu lượt hỏi |
| `reporting.narrative_sections` | what_changed, why, result, next_step | Đã chốt | Báo cáo khách, portal |
| `feedback.reason_codes`, `feedback.comment_max_chars` | không có trong `policy_params` | – | Feedback (commit 1): tự do, không giới hạn; câu hỏi mở |
| Cap `meta_agent_chat:read` | admin_tenant, approver, media_buyer, account_manager | Đề xuất (Q-N10) | Chat |
| Route C21 và API `/api/v1/meta-agent/{trust,shadow,backtest,agent-health,chat,memory,reports/client,dashboard-card}`, `/api/v1/portal/meta/agent-summary` | như tên | Đề xuất (Q-N10) | – |

Cap dùng lại cho các trang: trust, shadow, backtest, báo cáo, thẻ GĐ2 dùng `meta_agent_rec:view`; sức khoẻ agent và chi phí LLM dùng `meta_agent:configure`; bộ nhớ dùng `meta_agent_memory:read` (có sẵn). Việc gắn cap với trang là đề xuất (Q-N10).

### 11. Trang / route / component RNOSAI / cột nghiệp vụ / role được xem / ảnh
Ảnh nằm trong `docs/qa/gd2-c21/` (mỗi trạng thái có `-1440.png` và `-390.png`).

| Trang | Route | Component RNOSAI đã dùng | Cột nghiệp vụ | Role được xem | Ảnh |
|---|---|---|---|---|---|
| Trust Score | `/meta/agent/trust` | `MetaAgentPageShell`, `Card`, `Select`, `Table`, `meta-badge`, `maa-thresholds` | Khách, Ad account, Hành động, Ngày tính, Trust Score, Chấp nhận, Cải thiện 72h, Rollback, Đồng thuận shadow (mỗi tỷ lệ kèm n), Cỡ mẫu, Đủ điều kiện, Ghi chú (đã che PII); khối ngưỡng từ tham số | `admin_tenant` (cả tenant), `approver` (khách được phân công). `media_buyer`, `account_manager`, `client_viewer`: thiếu quyền | `trust-*`, `trust-empty-*`, `trust-error-*`, `trust-flag-off-*`, `trust-no-permission-*`, `trust-ui-flag-off-*` |
| Shadow | `/meta/agent/shadow` | như trên, `StatCard` | Khách, Đối tượng, Agent đề xuất, Lúc đề xuất, So với quyết định thật; thẻ tỷ lệ đồng thuận (chỉ tính đề xuất đã có quyết định thật, kèm n) | như Trust Score | `shadow-*`, `-empty-*`, `-error-*`, `-flag-off-*`, `-no-permission-*` |
| Backtest (chỉ đọc) | `/meta/agent/backtest` | như trên | Khách, Ad account, Luật / playbook, Phiên bản, Kỳ dữ liệu, Chỉ số, Kết quả (null là "Chưa chốt"), Sẵn sàng L2 (thông tin, GĐ2 không dùng), Chạy lúc. Không có nút chạy | như Trust Score | `backtest-*`, `-empty-*`, `-error-*`, `-flag-off-*`, `-no-permission-*` |
| Sức khoẻ agent | `/meta/agent/agent-health` | `MetaAgentPageShell`, `StatCard`, `Table` | Vòng chạy gần đây (Playbook, Trạng thái, Quyết định, Bắt đầu, Kết thúc); Vai trò (Vai trò, Kết luận, Số lượt); Verifier (Loại báo cáo, Đã kiểm, Bị chặn); Chi phí LLM theo vai trò (Vai trò, Loại dùng, Số lần gọi, Chi phí) và trần tenant. Không tên model, không mã người | `admin_tenant` (`meta_agent:configure`). Còn lại: thiếu quyền | `agent-health-*`, `-empty-*`, `-error-*`, `-flag-off-*`, `-no-permission-*` |
| Chat (chỉ đọc) | `/meta/agent/chat` | `MetaAgentPageShell`, `Card`, `Table`, `Select`, `Button`, textarea | Hạn mức chat của bạn (Vai trò, Hạn mức, Đã dùng, Tỷ lệ, Trạng thái); form Khách, Câu hỏi; câu trả lời "mô hình giả". Không có ô chọn model, không có hành động ghi | `admin_tenant`, `approver`, `media_buyer`, `account_manager` (theo khách được phân công). `client_viewer`: không vào được nhóm Meta Ads Agent | `chat-*`, `chat-quota-stopped-*`, `-error-*`, `-flag-off-*`, `-no-permission-*`, `chat-ui-flag-off-*` |
| Bộ nhớ khách | `/meta/agent/memory` | `MetaAgentPageShell`, `Select` (Khách, Loại), `Table` | Khách, Loại, Nội dung (tóm tắt đã che PII), Nguồn, Phiên bản, Lưu đến, Tạo lúc | `admin_tenant`, `approver` (mọi loại); `media_buyer`, `account_manager` (khách được phân công, không có loại "Quyết định đã có") | `memory-*`, `-empty-*`, `-error-*`, `-flag-off-*` |
| Báo cáo khách | `/meta/agent/reports/client` | `MetaAgentPageShell`, `Select`, `Card`, `StatCard`, `maa-report` | Bốn phần kể (Đã đổi gì, Vì sao, Kết quả, Bước tiếp; thiếu số liệu là "Chưa đủ dữ liệu"); Hiệu quả agent: Đề xuất trong kỳ, Đã duyệt (làm tay), Từ chối, Tỷ lệ chấp nhận kèm n; Trust Score tóm tắt (nội bộ) | như Trust Score | `report-client-*`, `-error-*`, `-flag-off-*`, `-no-permission-*` |
| Thẻ GĐ2 | `/meta/agent` (và `/meta/agent/dashboard`) | `Card`, `StatCard` trong `HubScreen` | Đề xuất tháng này (số chờ duyệt), Tỷ lệ chấp nhận kèm n, Trust Score đã có điểm, Chi phí LLM tháng (chỉ admin) | `admin_tenant` (có chi phí LLM), `approver` (không có chi phí LLM). `media_buyer`, `account_manager`: thẻ báo thiếu quyền | `dashboard-gd2-card-*`, `dashboard-gd2-card-no-permission-*` |
| Portal tóm tắt agent | `/client/meta/agent-summary` | `PortalPageShell`, `card` của portal | Tháng này (Đề xuất đã duyệt và làm, Đang xem xét); Tóm tắt bốn phần. Không Trust Score, không chi phí LLM, không ghi chú nội bộ | Khách đăng nhập portal của tenant đã bật, chỉ khách của mình | `portal-agent-summary-*`, `-not-enabled-*`, `-error-*`, `-flag-off-*` |

Ảnh đặt cạnh trang CRM có sẵn (`/meta/facebook-ads` đã tải xong, bên trái): `side-by-side-{trust,shadow,backtest,agent-health,chat,memory,report-client}.png`; ảnh gốc `crm-facebook-ads-1440.png` và `so-sanh-*-1440.png`. Ảnh 390px: không tràn ngang (Playwright kiểm `scrollWidth ≤ 390`), bảng cuộn ngang trong khung riêng.

### 12. Kết quả kiểm thử
Baseline = C20 (`1ae05356`) chạy trong worktree riêng, cùng máy, cùng script (`/tmp/c21-baseline.sh`), cùng Postgres tạm (C20 trên DB `rnosai_c20_test`, C21 trên `rnosai_c21_test`).

| Bộ test | C20 (baseline) | C21 | Kết luận |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 7 failed, 230 passed, 1 skipped | 7 failed, 230 passed, 1 skipped | Cùng đúng 7 test hỏng sẵn (diff rỗng) |
| Jest `ptt-crm-api` (toàn bộ, có Postgres tạm) | 28 suite fail, 32 test fail, 6001 passed | 28 suite fail, 32 test fail, 6063 passed | Không suite hỏng mới (diff chỉ khác thời gian chạy). +62 test mới đều pass |
| Jest nhóm `meta-agent`, `meta-intelligence`, `meta-alerts` (có Postgres tạm) | – | 22 suite, 207 test, tất cả pass | Pass |
| Jest C21 riêng | – | HTTP 27, Postgres thật 8 | Pass |
| Jest review C20 | – | `c20-review` 15, `meta-tenant-rbac.controller` 8, `meta-principal.service` 11 | Pass |
| Vitest `ops-web` | 9 failed, 1753 passed (6 file hỏng) | 9 failed, 1767 passed (6 file hỏng) | Cùng tập file hỏng; +14 test mới đều pass (trong đó `insights.spec.ts` 7) |
| `tsc --noEmit` ops-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi (diff rỗng) | Không đổi |
| `tsc --noEmit` portal-web | – | 0 lỗi | Pass |
| Playwright C21, cờ bật | – | 29 passed | Pass |
| Playwright C21, cờ giao diện tắt | – | 1 passed | Pass |
| Playwright C21, chụp cạnh CRM | – | 1 passed | Pass |
| Playwright portal C21 (cờ bật, cờ tắt) | – | 5 passed, 1 passed | Pass |
| Playwright C20 (`on`, `off`, `partial`) | 36, 3, 3 | 44, 3, 3 passed | Không hỏng; +8 test của commit 2 |
| Playwright C19 (`on`, `off`, `partial`) | 29, 2, 2 | 29, 2, 2 passed | Không đổi |

Playwright chạy Chromium thật, API giả bằng `page.route` (máy chủ giả tính tenant, khách, cap từ token, không từ header). Phủ: luồng chính từng trang; từng vai trò (`admin_tenant`, `approver`, `approver_a1`, `media_buyer`, `account_manager`, `client_viewer`); cô lập tenant (token tenant B chỉ thấy tenant B) và khách (`approver_a1` chỉ thấy A1; lọc khách đi qua tham số, máy chủ lọc); rỗng, lỗi 500 rồi Thử lại, máy chủ báo cờ tắt cho mọi trang; thiếu quyền (AM, MB ở các trang đề xuất; approver ở Sức khoẻ agent; client_viewer); cờ giao diện tắt (không gọi API, không mục menu, không thẻ GĐ2); chat chỉ gửi `{question}` (và `client_id` khi chọn), không ô chọn model, nút Hỏi tắt khi hết hạn mức; bộ nhớ không có loại "Quyết định đã có" cho MB; báo cáo hiện "Chưa đủ dữ liệu"; thẻ GĐ2 có chi phí LLM chỉ cho admin; menu đi được tới trang; không gửi header quyền; không lộ email, số điện thoại, token, `ALLOW_AUTO`, tên model; 390px không tràn ngang. Portal: chỉ Bearer, không gửi `client_id`, không header giả, không Trust Score hay LLM, tenant chưa bật, cờ máy chủ tắt, lỗi rồi Thử lại, 401.

Cách chạy lại (`PLAYWRIGHT_BROWSERS_PATH=$HOME/Library/Caches/ms-playwright`):
- Từ `services/ops-web`: `npx playwright test -c playwright.gd2-c21.config.ts` (cờ bật), `C21_FLAGS=off …`, `C21_MATCH=meta-agent-gd2-c21-compare.spec.ts …`.
- Từ `services/portal-web`: `npx playwright test -c playwright.gd2-c21.config.ts`, `C21_FLAGS=off …`.
- Jest Postgres: `PTT_META_TENANT_TEST_DATABASE_URL=postgresql://…/<db có chữ test> npx jest src/meta-agent`. Không có biến này thì các test Postgres tự bỏ qua.

### 13. Khác biệt giữa code và spec/kế hoạch (theo code)
1. Kế hoạch ghi thẻ GĐ2 trên `/meta/agent/dashboard`, nhưng repo chưa có route này; Trung tâm agent là `/meta/agent`. C21 đặt thẻ trên `/meta/agent` và thêm `/meta/agent/dashboard` là bí danh dựng cùng màn hình.
2. Báo cáo khách: phần "Vì sao" và "Kết quả" luôn là "Chưa đủ dữ liệu" vì chưa có nhóm đối chứng hay nguồn số liệu kết quả được chốt; "Đã đổi gì" và "Bước tiếp" dựng từ số đếm đề xuất. Trang ghi rõ không có câu "nhờ agent mà…".
3. Chat dùng câu trả lời giả dựng từ số đếm (không gọi LLM theo quy tắc đợt này). Không có giới hạn độ dài câu hỏi vì spec không cho số. Không lưu lượt hỏi (`chat.retention_days` null).
4. Hạn mức chat của khách (client 5 USD/tháng) chưa có trên portal vì portal C21 chỉ có trang tóm tắt; chat của khách chưa có trong phạm vi.
5. Bật portal theo tenant dùng biến môi trường `PTT_META_AGENT_PORTAL_SUMMARY_TENANTS` (danh sách UUID), vì repo chưa có bảng cấu hình tính năng theo tenant dùng được. Chờ chủ chốt cơ chế thật.
6. Portal chưa có mục menu dẫn tới trang tóm tắt (chỉ vào bằng đường dẫn), để không đổi nav portal khi cờ còn tắt.
7. Tab LLM (commit 2) ghi "mô hình nhẹ (`agents.model_routing.light`)" thay vì tên model, giữ quy tắc C20 "không hiện tên model". Trần nền tảng (hệ thống) không hiện cho tenant.
8. Ghim đối tượng (commit 1) kiểm quyền sở hữu qua `daily_performance` vì repo không có bảng ánh xạ đối tượng ↔ khách nào khác. Đối tượng mới tạo, chưa có dòng hiệu suất, sẽ bị từ chối ghim cho đến khi đồng bộ.

### 14. Rủi ro vận hành
1. **Màn GĐ1 vẫn dùng header tin cậy** (mục 6, chỉ có thiết kế). Không bật cờ màn GĐ1 nào ngoài môi trường thử cho đến khi làm xong.
2. **Hai bộ ghi chuỗi băm** (Python `ptt_meta/audit_log.py` và Node `meta-agent-audit-chain.ts`) phải giữ đồng bộ. Commit 1 thêm loại dòng xuất PDF ở phía Node; có test vector chéo từ C20.
3. **Tenant lấy từ `tenant_role_assignments`.** Tài khoản thuộc hai tenant bị 403 (`tenant_ambiguous`), chưa có chỗ chọn tenant (giữ nguyên, chờ chủ).
4. Số liệu C21 chỉ tốt bằng dữ liệu các job GĐ2 ghi vào bảng (`meta_trust_scores`, `meta_shadow_actions`…). Các job này còn tắt, nên khi bật cờ trang trước khi bật job, trang hiện trạng thái rỗng chứ không lỗi.
5. Cửa sổ tháng tính theo `llm.cap_timezone` (đang là mặc định đề xuất). Đổi múi giờ thì số "tháng này" đổi theo.
6. Lỗi có sẵn không thuộc đợt này (đã so, không thêm): 28 suite Jest, 6 file Vitest, 7 test pytest meta, 37 lỗi `tsc` ở API. Không sửa theo quy tắc.

### 15. Câu hỏi cho chủ dự án
1. Duyệt route, cap và đường API của C21 (Q-N10): bảy route `/meta/agent/*`, `/client/meta/agent-summary`, cap mới `meta_agent_chat:read` và việc gắn cap có sẵn cho từng trang (mục 10)?
2. Thẻ GĐ2: giữ trên `/meta/agent` (Trung tâm agent) kèm bí danh `/meta/agent/dashboard`, hay cần trang dashboard riêng?
3. Bật portal tóm tắt theo tenant: giữ danh sách trong biến môi trường hay làm bảng cấu hình theo tenant (cần migration)?
4. `feedback.reason_codes` và `feedback.comment_max_chars` (FR-6.5): danh sách lý do và độ dài tối đa là gì? Hiện chưa có nên đang để tự do.
5. Ngưỡng Trust Score, shadow, backtest còn null (`min_acceptance_rate`, `min_improvement_72h_rate`, `worsen_tolerance_pct`, `shadow.min_agreement_rate`, các khoá `backtest.*`): khi nào cho số? `memory.retention_days`, `chat.retention_days` cũng chưa có.
6. Chat: giới hạn độ dài câu hỏi bao nhiêu? Có lưu lượt hỏi không (cần `chat.retention_days`)? Khách có chat trên portal không (hạn mức client 5 USD đã có trong tham số)?
7. Có làm màn GĐ1 theo thiết kế ở mục 6 không, và đợt nào?
8. Các câu còn mở từ C20, giữ nguyên, chưa tự chốt: bảng R2/R3/R4; AM và MB xem đề xuất (đang "không"); migration `client_id` cho `meta_audit_findings`; PDF Nest hay Python (đang giữ cả hai); khai báo cấu hình pre-flight qua Nest; chỗ chọn tenant; ngưỡng luật AUD (Q-N8).
9. Cần gửi lại bộ mẫu `html-templates-rnosai` (không có trên máy) để đối chiếu C19–C21, nhất là trang báo cáo khách với `report-client.html`.

### 16. Đề xuất đợt tiếp theo
C22: UI-QA toàn GĐ2 như kế hoạch, đối chiếu với bộ mẫu khi có. Trước khi bật bất kỳ cờ nào ngoài môi trường thử: làm phần màn GĐ1 theo thiết kế ở mục 6, và chốt Q-N10.

**Dừng sau C21. Chờ chủ dự án duyệt.**
