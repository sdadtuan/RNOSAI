## Báo cáo đợt C20 – Giao diện 2: Cài đặt agent, Pre-flight, Luật AUD đầy đủ (kèm sửa các điểm review C19)

### 1. Nhánh
- Nhánh: `feat/meta-agent-gd2-c20`, xếp chồng trên `feat/meta-agent-gd2-c19` (PR #60, SHA `21815f26`). Không sửa, không amend, không force-push nhánh C19.
- PR: DRAFT, base `feat/meta-agent-gd2-c19`. Link và SHA cuối ghi ở đầu mô tả PR (SHA cuối là commit chứa báo cáo này nên không tự ghi vào chính nó được).

### 2. Commit
| # | SHA | Nội dung |
|---|---|---|
| 1 (đầu) | `5f07ecd1` | `fix(meta-agent): server-side caps, per-request tenant and client scope for recommendations` (9 điểm review C19) |
| 2 | `d84df1d1` | `fix(meta-agent): C19 UI review follow-ups` |
| 3 | `0ec537f5` | `feat(meta-agent): C20 API for settings, pre-flight and full audit` |
| 4 | `289d0397` | `feat(meta-agent): C20 UI for settings, pre-flight and full audit` (kèm test Playwright, ảnh, tài liệu cờ) |
| 5 (cuối) | xem `git log` | Báo cáo này |

### 3. Mã spec
Spec v2.6: FR-6.x (đề xuất), FR-10.10 đến FR-10.15 (pre-flight), mục 1.4 (vai trò, cap), 3.8 (policy DENY), mục 9 (mức tự chủ, tham số); kế hoạch `docs/ke-hoach-meta-agent-gd2-v1.md` dòng C20 và Q-N8, Q-N10; kit `html-templates-rnosai` theo `TICH-HOP.md`.

### 4. Việc của commit đầu: 9 điểm review C19

**Đính chính: kết luận "module chưa được gắn vào `AppModule`" ở báo cáo C19 (mục 13, rủi ro 1) là SAI.** Module đề xuất được gắn ở `services/ptt-crm-api/src/app.module.ts` dòng 247 của nhánh C19 (`...recommendationsImports()`; dòng 248 ở nhánh này vì có thêm một dòng import), nạp có điều kiện: chỉ khi cờ API `PTT_META_AGENT_RECOMMENDATIONS_ENABLED` bật. Cờ tắt thì module không được nạp (đúng với "chưa lộ dữ liệu" trong review). Rủi ro thật là bên dưới (header `x-staff-caps`, tenant toàn cục), và đã sửa ở commit này.

| # | Điểm review C19 | Cách sửa | Test chứng minh |
|---|---|---|---|
| 1 | Không tin `x-staff-caps` | Cap lấy từ máy chủ: `MetaPrincipalService.resolve` đọc `TENANT_ROLE_TEMPLATES` theo vai trò trong `tenant_role_assignments`. `StaffOnlyGuard` chỉ nhận Bearer đã xác thực: không nhận khoá nội bộ, token trên URL hay token phạm vi chat | `recommendations.http.spec.ts`: "401 without a bearer token", "401 with the internal key…", "401 when the token is in the URL…", "401 for … chat-scoped token", "ignores a forged x-staff-caps header…" (cả ghi và đọc). `meta-principal.service.spec.ts`: "rejects a missing, refresh or chat-scoped token before any query" |
| 2 | Tenant theo từng yêu cầu, fail-closed | `runWithMetaTenant` dùng `AsyncLocalStorage` thay biến toàn cục. Không có tenant hoặc thuộc hai tenant thì 403 (`tenant_scope_denied`, `tenant_ambiguous`) | `meta-principal.service.spec.ts`: "denies a user who has no tenant assignment", "denies a user assigned in two tenants"; `recommendations.service.spec.ts`: "two requests of different tenants running at once never mix tenants (RLS flag on)"; `recommendations.pg.spec.ts` (Postgres thật): "the same user can decide one row while another request decides a second row at once" |
| 3 | Phạm vi khách do máy chủ lọc | `staff_user_clients` join `clients.tenant_id` ở SQL; khách ngoài phạm vi trả 403, không trả danh sách rỗng | `recommendations.service.spec.ts`: "limits an assigned staff user to the assigned clients in SQL", "answers 403, not an empty list, for a client_id outside the assignment", "…tenant-wide admin asking for a client of another tenant"; `recommendations.pg.spec.ts`: "an approver assigned to client A1 sees and decides only A1", "an assignment row for a client of another tenant grants nothing" |
| 4 | KPI có phạm vi | `kpi` đếm theo phạm vi người gọi (join lại khách của đề xuất) | `recommendations.service.spec.ts`: "counts only the caller scope…", "counts the whole own tenant for a tenant-wide admin…", "returns no counts, with no query, for a staff user assigned to nobody"; `recommendations.pg.spec.ts`: "kpi counts only the caller scope" |
| 5 | `decided_by` lấy từ phiên | Body và query bị bỏ qua | `recommendations.service.spec.ts`: "records the authenticated user as decided_by and ignores a value sent in the body"; `recommendations.http.spec.ts`: "ignores decided_by and tenant ids in the body and the query" |
| 6 | Feedback kiểm hạn | Câu `UPDATE` tự từ chối dòng hết hạn hoặc đã quyết; 409 `recommendation_expired`, `not_pending` | `recommendations.service.spec.ts`: "the update statement itself refuses an expired or already decided row", "answers a clear 409 for an expired recommendation…"; `recommendations.pg.spec.ts`: "an expired recommendation cannot be decided (409) and stays unchanged"; "two staff deciding the same row at once: exactly one wins" |
| 7 | DENY nghĩa là REJECTED_BY_POLICY | Từ chối accept, edit_accept, postpone khi policy DENY; vẫn cho reject. `can_decide` không bị DENY làm sai | `recommendations.service.spec.ts`: "refuses accept, edit_accept and postpone on a policy DENY row; reject is still allowed"; `recommendations.pg.spec.ts`: "a policy DENY row cannot be accepted or postponed, but can be rejected" |
| 8 | Một transaction | Khoá, cập nhật trạng thái và ghi feedback trong một transaction; lỗi chèn thì rollback | `recommendations.service.spec.ts`: "runs lock, update and insert in one transaction", "rolls back when the insert fails…"; `recommendations.pg.spec.ts`: "feedback is atomic, uses the authenticated user as decided_by and cannot be repeated" |
| 9 | Tên khách do API trả | `client_name` join `clients` cùng tenant; giao diện hiện tên, thiếu thì "Khách + mã rút gọn" | `recommendations.http.spec.ts`: "two tenants do not see each other… with client names"; `recommendations.spec.ts` (Vitest) `clientLabel`; Playwright "cột Khách hiện tên do API trả" |

Commit 2 (`d84df1d1`) làm các điểm giao diện của review: dùng `Card` của `@rnosai/ui`, ẩn link Hàng duyệt khi cờ tắt, chữ cờ tắt "Tính năng đang tắt" và tên cờ chỉ ngắt sau dấu gạch dưới, bỏ `.catch` nuốt lỗi ở test mobile, kiểm PII ở Hàng duyệt, ảnh không quyền, ảnh cờ tắt không mở ngăn kéo, ảnh 390px ẩn thanh tab dưới, gắn nhãn "UI test" cho các test cô lập.

### 5. Việc của đợt C20

**API NestJS** (`/api/v1/meta-agent/...`, chỉ phiên nhân viên, mọi route theo quy tắc commit 1: cap từ máy chủ, tenant theo yêu cầu, lọc khách ở SQL, có test máy chủ). Python `ptt_meta/` vẫn là nơi tính luật; Nest chỉ đọc kết quả và ghi cấu hình.
- `settings/autonomy` (GET, POST), `settings/playbooks` (GET, PUT), `settings/pins` (GET, POST, DELETE `:id`), `settings` (tổng quan và quyền), `settings/params`, `settings/roles`, `settings/llm` (đọc).
- `preflight` (GET, lọc `client_id`, `verdict`), `audit-full` (GET), `audit-full/pdf` (GET).
- Mọi thao tác ghi trong một transaction, kèm một dòng `meta_agent_audit_log` nối chuỗi băm (khoá advisory theo tenant). Cần `PTT_META_AGENT_AUDIT_LOG_ENABLED` bật, nếu không trả 409 `audit_log_disabled` (không có thay đổi nào không có dấu vết). `meta-agent-audit-chain.ts` ghi đúng định dạng của `ptt_meta/audit_log.py`; test vector chéo Python và Node ở `tests/test_meta_agent_gd2_c20.py` và `meta-agent-audit-chain.spec.ts`.
- Tham số: `scripts/export_meta_policy_params.py` xuất `load_policy_defaults()` (132 dòng) sang `policy-params.generated.json`; test pytest chống lệch.
- Mức tự chủ chỉ L0 và L1 (`autonomy.max_level = L1`); L2 trở lên bị từ chối ở API và ở CHECK của bảng.

**Giao diện ops-web**: `/meta/agent/settings`, `/meta/agent/preflight`, khối "Luật AUD đầy đủ" và nút PDF trên `/meta/agent/audit` (bảng GĐ1 giữ nguyên). Trình duyệt chỉ gửi Bearer; không có header quyền, không có mã tenant, không có người thực hiện trong body.

### 6. File đã đổi (so với C19, 40 file không kể ảnh, +4792/−475 gồm cả commit 1 và 2)
- Python: `scripts/export_meta_policy_params.py` (mới), `tests/test_meta_agent_gd2_c20.py` (mới).
- NestJS (C20): `meta-agent/{meta-agent-audit-chain,meta-console.base,settings.service,preflight.service,audit-full.service,audit-pdf,meta-console.controllers,meta-console.module}.ts`, `policy-params.generated.json`, bốn spec `meta-agent-audit-chain`, `meta-console.service`, `meta-console.http`, `meta-console.pg`; `app.module.ts` (gắn `metaConsoleImports()`); `meta-intelligence/meta-rbac.util.ts` (cap mới trong `TENANT_ROLE_TEMPLATES`).
- NestJS (commit 1): `meta-principal.service.ts`, `staff-only.guard.ts`, `meta-agent-testkit-spec.ts`, `recommendations.{controller,module,service}.ts`, `meta-alerts/meta-tenant-scope.ts`, và các spec của chúng.
- ops-web: `app/meta/agent/{settings,preflight}/page.tsx`, `components/meta-agent/{SettingsScreen,PreflightScreen,AuditFullPanel,console-parts}.tsx`, `AgentScreens.tsx` (chỉ thêm `<AuditFullPanel />`), `meta-agent.css`, `ops-nav-meta-agent.ts`, `lib/meta-agent/{console.ts,console.spec.ts,flags.ts}`, `.env.example`.
- Kiểm thử giao diện: `playwright.gd2-c20.config.ts`, `e2e/meta-agent-gd2-c20{.spec,-off.spec,-compare.spec,.helpers}.ts`.
- Tài liệu: `docs/meta-agent-flags.md`, `docs/qa/gd2-c20/` (ảnh và báo cáo này).
- Toàn bộ dữ liệu test là dữ liệu giả, không có PII thật.

### 7. Migration
Không có migration mới. C20 dùng các bảng đã có (`meta_autonomy_settings`, `meta_playbooks`, `meta_object_pins`, `meta_preflight_*`, `meta_audit_findings`, `meta_health_scores`, `meta_agent_audit_log`, `meta_llm_spend`, `tenant_role_assignments`). Test Postgres chạy trên Postgres 16 tạm trong `/tmp` (cổng 55440, DB `rnosai_c20_test`, schema riêng), đã dừng và xoá sau khi chạy. Không đụng DB production, không đụng cổng 5432 hay 5433.

### 8. Cờ tính năng
| Cờ | Mặc định | Tác dụng |
|---|---|---|
| `NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED` (mới) | OFF | Trang `/meta/agent/settings`. Tắt: "Tính năng đang tắt", không gọi API, ẩn mục menu |
| `NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED` (mới) | OFF | Trang `/meta/agent/preflight`. Tương tự |
| `NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED` (mới) | OFF | Khối "Luật AUD đầy đủ" và PDF trên trang Audit. Tắt: trang Audit GĐ1 y hệt, không gọi API |
| `PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED` (API, có sẵn từ C7) | OFF | Nay cũng bật/tắt `settings/*`: tắt thì API trả `settings_disabled` |
| `PTT_META_AGENT_LLM_ENABLED` (API, có sẵn từ C15) | OFF | Tab LLM chỉ hiện khi bật; tắt thì `llm_disabled` |
| `PTT_META_AGENT_PREFLIGHT_ENABLED`, `PTT_META_AGENT_AUDIT_FULL_ENABLED` (API, có sẵn) | OFF | Nay cũng bật/tắt `preflight`, `audit-full`: tắt thì `preflight_disabled`, `audit_full_disabled` |
| `PTT_META_AGENT_AUDIT_LOG_ENABLED` (API, có sẵn từ B4) | OFF | Mọi thao tác ghi ở Cài đặt cần cờ này; tắt thì 409 và giao diện ẩn nút ghi |

Mọi cờ `PTT_META_AGENT_*` vẫn OFF, không đổi `.env` hay cấu hình production.

### 9. Bảng tham số
C20 không đặt ngưỡng số mới. Giao diện chỉ hiển thị giá trị lấy từ `policy_params` (qua JSON xuất ra), `TENANT_ROLE_TEMPLATES` hoặc API.

| Khoá | Giá trị | Nguồn | Trạng thái |
|---|---|---|---|
| `autonomy.max_level` | `L1` (chỉ L0, L1; L2 trở lên bị từ chối) | Phụ lục A, 9.1 (`policy_params`) | Đã chốt |
| Tham số trên tab Tham số | 132 dòng, 47 dòng `null` hiển thị "Chưa chốt" (không phải 0) | `policy_params.py` → `policy-params.generated.json` | Mỗi dòng giữ nhãn trạng thái gốc: đã chốt (30), mặc định đề xuất cần duyệt (52), nguồn bên thứ ba (3), null (47) |
| Tham số `llm.*` | Chỉ người có cap `meta_agent:configure` thấy (API lọc) | `policy_params` | Trần USD LLM đã chốt 15/12/2026 (hệ thống 50/1000, tenant 3/60, tác vụ 0.50), đọc từ `policy_params` |
| Cap mới `meta_agent_settings:view`, `meta_agent_preflight:view`, `meta_agent_audit:view`, `meta_agent_audit:export` | như tên | `meta-rbac.util.ts` | Đề xuất, chờ chủ duyệt (Q-N10) |
| Route `/meta/agent/settings`, `/meta/agent/preflight`; API `/api/v1/meta-agent/settings\|preflight\|audit-full` | như tên | Q-N10 | Đề xuất, chờ chủ duyệt |
| Quyền ghi mức tự chủ, playbook, ghim | `meta_agent_autonomy:manage` (nâng, hạ), `meta_agent_autonomy:lower` (chỉ hạ), `meta_agent:configure` (playbook), `meta_agent_pin:write` (ghim) | Spec 1.4, `TENANT_ROLE_TEMPLATES` có sẵn | Đúng spec |
| Xem Vai trò, LLM | `tenant_users:manage`, `meta_agent:configure` | Tái dùng cap sẵn có | Đề xuất, chờ chủ duyệt |
| Bảng ánh xạ loại hành động sang R2/R3/R4 | không có, mức rủi ro hiển thị "Chưa chốt" | `policy_params` null | Chờ chủ quyết |
| Ngưỡng luật AUD chưa cấu hình | bằng chứng "chưa cấu hình" hiển thị "Chưa chốt (chưa cấu hình ngưỡng)", không tính là đạt | `audit_rules.py`, Q-N8 | Chờ chủ quyết |
| Từ điển pre-flight | chỉ hiện số lượng theo mức, không hiện nội dung từ | FR-10.10 | Đúng spec |
| `account_manager`, `media_buyer` xem đề xuất | Giữ "không được xem". Đổi ở MỘT chỗ: danh sách cap `meta_agent_rec:view` trong `TENANT_ROLE_TEMPLATES` | spec 1.4 | Chờ chủ quyết |

### 10. Trang / route / component / cột / role / ảnh
Ảnh nằm trong `docs/qa/gd2-c20/` (mỗi trang có `-1440.png` và `-390.png`).

| Trang | Route | Component RNOSAI đã dùng | Cột nghiệp vụ | Role được xem | Ảnh |
|---|---|---|---|---|---|
| Cài đặt agent, tab Mức tự chủ | `/meta/agent/settings` | `MetaAgentPageShell`, `Tabs`, `Card`, `Table`, `Select`, `Input`, `Button`, `meta-badge` | Khách, Ad account, Mức hiện tại (L0 chỉ đề xuất, L1 cần người duyệt), Đặt lúc, Đổi mức; form Khách, Ad account, Mức tự chủ | Xem: `admin_tenant`, `approver`, `media_buyer`. Nâng và hạ: `admin_tenant`, `approver`. Chỉ hạ: `media_buyer`. `account_manager`, `client_viewer`: "Thiếu quyền xem" | `settings-autonomy-*`, `settings-empty-*`, `settings-error-*`, `settings-audit-log-off-*`, `settings-flag-off-*` |
| Tab Playbook | như trên | như trên | Khách, Playbook (PB-nn), Trạng thái, Mức tối đa, Thao tác Bật/Tắt; form thêm hoặc sửa | Xem: như trên. Sửa: chỉ người có `meta_agent:configure` (`admin_tenant`) | `settings-playbooks-*` |
| Tab Ghim | như trên | như trên | Khách, Đối tượng, Ghim đến, Ghim lúc, Bỏ ghim; form ghim (ngày hết hạn tuỳ chọn, phải ở tương lai) | Xem và ghi: `admin_tenant`, `approver`, `media_buyer` (`meta_agent_pin:write`) | `settings-pins-*` |
| Tab Tham số (chỉ đọc) | như trên | `StatCard`, `Table`, `Input` lọc | Tham số, Giá trị, Nguồn, Trạng thái; null hiện "Chưa chốt" | Như trên; `llm.*` chỉ `admin_tenant` | `settings-params-*` |
| Tab Vai trò (chỉ đọc) | như trên | `Table`, `Chip` | Vai trò, quyền Meta Ads Agent; người được gán (tên, không mã người dùng); ghi chú R2/R3/R4 chờ chủ | `admin_tenant` (`tenant_users:manage`) | `settings-roles-*` |
| Tab LLM (chỉ đọc, KHÔNG có ô chọn model) | như trên | `StatCard`, `Table` | Chi phí tháng này, theo vai trò LLM (lần gọi, token, USD), hạn mức đang áp dụng; C21: ngưỡng 70%/90%/100% từ `llm.cap_*_ratio`, mức dùng tenant ngày/tháng, hạn mức chat theo vai trò từ `agents.role_monthly_cap_usd` | `admin_tenant`, và chỉ khi cờ LLM bật. Không hiển thị cho client | `settings-llm-*` |
| Pre-flight | `/meta/agent/preflight` | `MetaAgentPageShell`, `StatCard`, `Card`, `Select`, `Table`, `meta-badge` | Khách, Đối tượng, Bộ luật, Kết quả (PASS/WARN/BLOCK), Luật, Kiểm tra lúc; cấu hình theo khách: Ngành, Trạng thái, Số tên miền, Số địa điểm, Từ điển (số lượng theo mức) | `admin_tenant` (cả tenant); `approver`, `account_manager` (khách được phân công). `media_buyer`, `client_viewer`: "Thiếu quyền xem" | `preflight-data-*`, `-empty-*`, `-error-*`, `-flag-off-*` |
| Audit: Luật AUD đầy đủ | `/meta/agent/audit` | `AuditFullPanel` trong trang GĐ1: `StatCard`, `Select`, `Table`, `meta-badge`, `Button` | Mã, Mức độ, Đối tượng, Bằng chứng ("Chưa chốt" nếu chưa có ngưỡng), Phát hiện lúc; thẻ Phát hiện, Luật chưa có ngưỡng, Điểm sức khoẻ; nút Tải PDF | `admin_tenant` (xem và xuất). Vai trò chỉ xem khách được phân công nhận 403 `audit_scope_tenant_only` | `audit-full-*`, `audit-full-empty-*` |

Ảnh đặt cạnh trang CRM có sẵn (`/meta/facebook-ads` bên trái): `side-by-side-settings.png`, `side-by-side-preflight.png`, `side-by-side-audit-full.png`. Ảnh 390px: bảng cuộn ngang trong khung riêng, thanh tab dưới của CRM được ẩn khi chụp toàn trang; thanh đầu trang cố định của CRM có thể đè lên dòng chữ đầu trong ảnh toàn trang, đó là cách chụp, không phải lỗi bố cục.

Client viewer và portal không thấy điểm tin cậy, chi phí LLM, ghi chú nội bộ hay dữ liệu khách khác: `client_viewer` không có cap nào trong ba trang (API 403 `missing_cap`, trang báo "Thiếu quyền"), chi phí LLM chỉ trả cho `meta_agent:configure`. Không có trang nào của C20 nằm trên portal.

### 11. Danh sách trang cho C21 và C22 (theo kế hoạch)
- **C21**: `/meta/agent/trust`, `/shadow`, `/backtest`, `/agent-health`, `/chat`, `/memory`, báo cáo và thẻ dashboard, tóm tắt trên portal khi tenant bật (`PortalPageShell`, ẩn điểm tin cậy, chi phí LLM, ghi chú nội bộ). Route C21 là đề xuất, cần chủ duyệt (Q-N10).
- **C22**: UI-QA toàn GĐ2.

### 12. Kết quả kiểm thử
Baseline = C19 (`21815f26`) chạy trong worktree riêng, cùng máy, cùng lệnh, cùng Postgres tạm (có biến `PTT_META_TENANT_TEST_DATABASE_URL`).

| Bộ test | C19 (baseline) | C20 | Kết luận |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 2 failed, 197 passed, 36 skipped | 2 failed, 200 passed, 36 skipped | Cùng 2 test hỏng sẵn (`test_default_sink_is_null_and_does_not_log`, `TestFullAudit::test_pdf_drops_phone_email_and_lead_name`); +3 test mới đều pass |
| Jest `ptt-crm-api` (toàn bộ) | 30 suite fail, 34 test fail, 5899 passed | 29 suite fail, 34 test fail, 5999 passed | Không suite hỏng mới (diff chỉ khác thời gian; `seo-export-filter` hỏng ở lần chạy C19, đạt ở C20, do phụ thuộc tải máy). +100 test mới (commit 1 và C20) |
| Jest nhóm `meta-agent`, `meta-intelligence`, `meta-alerts` (có Postgres tạm) | – | 19 suite, 145 test, tất cả pass | Pass |
| Jest C20 riêng | – | 52 test: audit-chain 5, service 20, HTTP 12, Postgres thật 15 | Pass. Đã thử phá chủ ý (bỏ lọc tenant ở pre-flight, bỏ kiểm khách ở `setAutonomy`): 2 test đỏ như mong đợi, đã trả lại |
| Vitest `ops-web` | 9 failed, 1736 passed (6 file hỏng) | 9 failed, 1753 passed (6 file hỏng) | Cùng tập file hỏng (`admin-nav`, `admin-search`, `account-*`…); +17 test mới đều pass |
| `tsc --noEmit` ops-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi (diff rỗng) | Không đổi |
| Playwright C20, cờ bật (`C20_FLAGS=on`) | – | 36 passed | Pass |
| Playwright C20, cờ tắt (`off`) | – | 3 passed | Pass |
| Playwright C20, cờ riêng (`partial`) | – | 3 passed | Pass |
| Playwright C20, chụp cạnh CRM | – | 1 passed | Pass |
| Playwright C19 (`on`, `off`, `partial`) | 27, 2, 2 passed | 29, 2, 2 passed | Không hỏng; +2 test là test của review (commit 2) |
| Playwright C19 chụp cạnh CRM | – | 1 passed | Pass |

Playwright chạy Chromium thật, API giả bằng `page.route` (máy chủ giả tính tenant, khách, cap từ token, không từ header). Phủ: luồng chính của từng trang; từng vai trò (`admin_tenant`, `approver`, `approver_a1`, `media_buyer`, `account_manager`, `client_viewer`); cô lập tenant (token tenant B chỉ nhận dữ liệu tenant B) và khách (chỉ khách được phân công; ép gửi khách ngoài phạm vi bị máy chủ 403 và giao diện báo); trạng thái rỗng ở mọi tab; lỗi 500 và nút Thử lại; 403 thiếu cap; máy chủ báo cờ tắt; cờ giao diện tắt (không gọi API, không có mục menu); nhật ký audit tắt (không có nút ghi); `lower_only`; kiểm form (nhãn trên ô, lỗi dưới ô, không gửi khi sai); không có header quyền được gửi; không lộ email, số điện thoại, token, `ALLOW_AUTO`; không có ô chọn model; tải PDF bằng Bearer (token không nằm trong URL); 390px không tràn ngang.

Cách chạy lại (từ `services/ops-web`, `PLAYWRIGHT_BROWSERS_PATH=$HOME/Library/Caches/ms-playwright`):
`npx playwright test -c playwright.gd2-c20.config.ts` (cờ bật), `C20_FLAGS=off …`, `C20_FLAGS=partial …`, `C20_MATCH=meta-agent-gd2-c20-compare.spec.ts …`.
Jest Postgres: `PTT_META_TENANT_TEST_DATABASE_URL=postgresql://… npx jest src/meta-agent`. Không có biến này thì các test Postgres tự bỏ qua.

### 13. Khác biệt giữa code và spec/kế hoạch (theo code)
1. Kế hoạch 6.2: Python tính, Nest chỉ đọc. Làm đúng cho luật, pre-flight và tham số. **Ngoại lệ:** PDF audit do Nest dựng (`audit-pdf.ts`, pdfkit + BeVietnamPro) từ các dòng phát hiện đã che PII. Không có luật nào được viết lại, nhưng bản PDF Python của C9 vẫn tồn tại và có test hỏng sẵn (`test_pdf_drops_phone_email_and_lead_name`). Hai bản PDF có thể lệch nhau; chờ chủ quyết dùng bản nào.
2. `meta_audit_findings` không có cột `client_id`, nên không gắn được phát hiện với một khách. Hiện chỉ vai trò toàn tenant xem (403 `audit_scope_tenant_only` cho vai trò theo phân công). Cần migration thêm cột nếu muốn lọc theo khách.
3. Pre-flight chỉ đọc. Khai báo cấu hình khách và duyệt từ điển (Python `declare`/`approve`) chưa mở qua Nest; kế hoạch nêu "nhập và duyệt cấu hình" cho trang này. Trang ghi rõ "Chưa có trên trang này".
4. Tab Tham số, Vai trò, LLM chỉ đọc (spec không nêu quy trình sửa; sửa tham số cần chủ duyệt).
5. Tab LLM theo cờ máy chủ `PTT_META_AGENT_LLM_ENABLED`, không có cờ giao diện riêng thứ tư (mỗi trang một cờ giao diện, đúng yêu cầu "một cờ một trang").
6. Cap xem và xuất (`meta_agent_settings:view`, `meta_agent_preflight:view`, `meta_agent_audit:view`, `meta_agent_audit:export`) là tên đề xuất (Q-N10), thêm vào `TENANT_ROLE_TEMPLATES`. Các cap ghi dùng đúng tên có sẵn trong spec 1.4.
7. Chữ cờ tắt dùng "Tính năng đang tắt" (theo review C19), có nêu tên cờ.

### 14. Rủi ro vận hành
1. **Trang GĐ1 khác dùng API Flask thử nghiệm với header tin cậy** (`X-Tenant-Id`, `X-Caps`, `X-Actor`, ở `AgentScreens.tsx`/`useRows`). Trang Audit GĐ1 (phần bảng cũ) và các màn GĐ1 khác vẫn làm vậy; C20 không sửa vì ngoài phạm vi và không đổi hợp đồng GĐ1. Khối "Luật AUD đầy đủ" mới KHÔNG dùng cơ chế này (chỉ Bearer). Cần đợt riêng chuyển các màn GĐ1 sang cùng cơ chế.
2. **`meta-tenant-rbac.controller` dùng `StaffOrInternalKeyGuard`** (cho phép khoá nội bộ). Các route C20 và đề xuất dùng `StaffOnlyGuard`; controller cũ chưa được sửa.
3. **Hai bộ ghi chuỗi băm** (Python `ptt_meta/audit_log.py` và Node `meta-agent-audit-chain.ts`) phải giữ đồng bộ. Có test vector chéo (cùng một hàng cho cùng một băm), nhưng khi đổi định dạng ở một phía phải đổi cả hai.
4. **Tenant lấy từ `tenant_role_assignments`.** Tài khoản thuộc hai tenant bị 403 (`tenant_ambiguous`), chưa có chỗ chọn tenant. Tài khoản chưa được gán vai trò không vào được.
5. Cờ API C7/C8/C9/C15 nay cũng bật/tắt các route Nest tương ứng. Bật cờ Python ở môi trường nào thì route Nest ở môi trường đó cũng mở (theo cờ UI riêng). Khi bật trên production phải bật theo từng trang.
6. Giao diện chỉ gợi ý nút theo `access` do máy chủ trả; luôn có lớp máy chủ kiểm lại. Nếu máy chủ trả sai `access`, nút hiện nhưng thao tác vẫn bị từ chối.
7. Lỗi có sẵn không thuộc đợt này (đã so, không thêm): 29–30 suite Jest, 6 file Vitest, 2 test pytest meta, 37 lỗi `tsc` ở API (spec không liên quan). Không sửa theo quy tắc.
8. `view_only` ở mock C19 chỉ là vai trò giả định, không có trong `TENANT_ROLE_TEMPLATES`.

### 15. Câu hỏi cho chủ dự án
1. Duyệt tên route, cap và đường API của C20 (Q-N10): `/meta/agent/settings`, `/meta/agent/preflight`, `meta_agent_settings:view`, `meta_agent_preflight:view`, `meta_agent_audit:view`, `meta_agent_audit:export`?
2. Bảng ánh xạ loại hành động sang R2/R3/R4 (mức rủi ro đang "Chưa chốt") khi nào chốt?
3. `account_manager` và `media_buyer` có được xem đề xuất không? Hiện không; muốn đổi chỉ sửa một hằng số `TENANT_ROLE_TEMPLATES`.
4. `meta_audit_findings` cần thêm cột `client_id` (migration) để vai trò theo phân công xem được phát hiện của khách mình. Duyệt migration này không?
5. PDF audit: dùng bản Nest (hiện tại) hay bản Python của C9 (sửa test hỏng sẵn)?
6. Có mở khai báo cấu hình khách và duyệt từ điển pre-flight qua Nest và giao diện (đợt nào)?
7. Ngưỡng luật AUD còn "chưa cấu hình" (Q-N8): khi nào cho số? (Trần USD LLM đã chốt ngày 15/12/2026: hệ thống 50/1000, tenant 3/60, mỗi tác vụ 0.50; không còn là câu hỏi mở.)
8. Có chuyển các màn GĐ1 (header tin cậy) sang cơ chế Bearer như C20 không, và đợt nào?
9. Tài khoản thuộc hai tenant: có cần chỗ chọn tenant không?

### 16. Đề xuất đợt tiếp theo
Làm C21 như kế hoạch (trust, shadow, backtest, agent-health, chat, memory, báo cáo, portal). Song song xin một đợt kỹ thuật nhỏ cho rủi ro 1, 2 và 3 ở mục 14 (màn GĐ1 dùng header tin cậy, controller RBAC dùng khoá nội bộ, đồng bộ chuỗi băm) trước khi bật bất kỳ cờ nào ngoài môi trường thử.

**Dừng sau C20. Chờ chủ dự án duyệt.**
