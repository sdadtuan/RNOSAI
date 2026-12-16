## Báo cáo đợt C19 – Giao diện 1: Đề xuất & hành động, Hàng duyệt (kèm sửa gắn tenant cho staff_user_clients)

### 1. Nhánh
- Nhánh: `feat/meta-agent-gd2-c19`, xếp chồng trên `feat/meta-agent-gd2-c18` (PR #59, SHA `660d0d09`).
- PR: DRAFT, base `feat/meta-agent-gd2-c18`. Link ghi ở đầu mô tả PR.

### 2. Commit
| # | SHA | Nội dung |
|---|---|---|
| 1 (đầu) | `caacdf51` | `fix(meta-agent): bind staff_user_clients to session tenant` |
| 2 | `87bbb175` | `feat(meta-agent): add recommendations and approvals pages (C19)` |
| 3 (cuối) | xem `git log` của nhánh | Bộ test Playwright, ảnh chụp, báo cáo này |

### 3. Mã spec
Spec v2.6 mục FR-6.x (đề xuất, hàng duyệt), 1.4 (vai trò, cap), quy tắc UI-QA trong `TICH-HOP.md`. Kế hoạch `docs/ke-hoach-meta-agent-gd2-v1.md` dòng C19 và Q-N10 (tên route và cap "làm theo đề xuất, sửa sau").

### 4. Việc của commit đầu (gắn tenant cho `staff_user_clients`)
Lỗ hổng: `staff_user_clients` không có cột `tenant_id`, nên dòng gán nhân viên–khách không chứng minh được khách thuộc tenant của phiên.
- Thêm `ptt_meta/client_scope.py`:
  - `client_in_tenant`: khách phải có `clients.tenant_id` = tenant của phiên.
  - `staff_assigned`: một câu join `staff_user_clients` với `clients` (`clients.tenant_id` = tenant phiên). Nếu bảng `staff_users` có cột `tenant_id` thì join thêm và bắt phải khớp.
  - Mọi lỗi (thiếu bảng, thiếu cột, UUID sai, lỗi DB) trả "từ chối" (fail-closed), có rollback.
- `ptt_meta/chat_read.py` dùng module này cho mọi vai trò:
  - `admin_tenant`: chỉ khách của tenant mình (khách tenant khác bị từ chối kể cả khi nêu `client_id` rõ).
  - Vai trò client: `client_id` yêu cầu phải bằng client của phiên và phải thuộc tenant.
  - `media_buyer`, `account_manager`, `approver`: bắt buộc có dòng gán và khách thuộc tenant. Không có dòng gán thì từ chối.
  - Tool ghi vẫn trả `tool_denied` trước khi xét phạm vi.
- Test: `tests/test_meta_agent_gd2_c19_scope.py` (416 dòng) và cập nhật `tests/test_meta_agent_gd2_c16.py`.
  - Có test Postgres hai tenant, áp đúng `docs/specs/2026-08-07-postgresql-ddl-staff-user-clients.sql` trên Postgres 16 tạm trong `/tmp` (port 55439, user trust, DB tên có chữ `test`). Không dùng DB production. Đã dừng và xoá sau khi chạy.
  - Kịch bản: khách tenant khác bị từ chối dù có dòng gán; admin_tenant chỉ thấy khách tenant mình; không có dòng gán thì media_buyer, account_manager, approver bị từ chối; `staff_users.tenant_id` lệch bị từ chối.
  - Kết quả chạy lại cuối đợt: `test_meta_agent_gd2_c19_scope.py` và `test_meta_agent_gd2_c16.py`: 15 passed, 0 skipped (có DB tạm).

### 5. File đã đổi (so với C18, 24 file, +1915/−52)
- Python: `ptt_meta/client_scope.py` (mới), `ptt_meta/chat_read.py`, `tests/test_meta_agent_gd2_c19_scope.py` (mới), `tests/test_meta_agent_gd2_c16.py`.
- NestJS (chỉ đọc thêm, không ghi mới): `recommendations.service.ts`, `recommendations.controller.ts`, `recommendations.service.spec.ts`. Danh sách có bộ lọc `status` và `client_id` (UUID hợp lệ), cột tường minh, kèm kết quả policy `simulate` mới nhất (null nếu chưa có), `detail` trả đủ cột.
- ops-web: `app/meta/agent/recommendations/page.tsx`, `app/meta/agent/approvals/page.tsx`, `components/meta-agent/{RecommendationsScreen,ApprovalsScreen,recommendation-parts,MetaAgentPageShell}.tsx`, `meta-agent.css`, `ops-nav-meta-agent.ts`, `OpsNav.tsx`, `layout/nav-icons.tsx`, `lib/meta-agent/{recommendations.ts,recommendations.spec.ts,flags.ts,caps.ts}`, `lib/meta/api.ts` (export `META_API_BASE`).
- Cấu hình và tài liệu: `services/ops-web/.env.example`, `docs/meta-agent-flags.md`.
- Kiểm thử giao diện: `services/ops-web/playwright.gd2-c19.config.ts`, `services/ops-web/e2e/meta-agent-gd2-c19{.spec,-off.spec,-compare.spec,.helpers}.ts`.
- `docs/qa/gd2-c19/` (ảnh chụp và báo cáo này). Toàn bộ dữ liệu là dữ liệu giả, không có PII.

### 6. Migration
Không có migration trong C19. Không đụng DB production.

### 7. Cờ tính năng
| Cờ | Mặc định | Tác dụng |
|---|---|---|
| `NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED` (mới) | OFF | Trang `/meta/agent/recommendations`. Tắt: "Tính năng chưa bật", không gọi API, ẩn mục menu |
| `NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED` (mới) | OFF | Trang `/meta/agent/approvals`. Tương tự |
| `NEXT_PUBLIC_PTT_META_AGENT_ENABLED` (có sẵn) | OFF | Nhóm menu "Meta Ads Agent". Tắt: thông báo "Tính năng đang tắt." (giữ nguyên chữ của GĐ1) |
| `PTT_META_AGENT_RECOMMENDATIONS_ENABLED` (API, có sẵn) | OFF | API trả `recommendations_disabled`, trang hiện "Tính năng chưa bật" |

Mọi cờ `PTT_META_AGENT_*` vẫn OFF. Không đổi cấu hình production.

### 8. Bảng tham số
C19 không đặt ngưỡng số nào. Giao diện chỉ hiển thị giá trị API trả về.

| Khoá | Giá trị | Nguồn | Trạng thái |
|---|---|---|---|
| Route `/meta/agent/recommendations`, `/meta/agent/approvals` | như tên | Q-N10 (kế hoạch GĐ2) | Đề xuất, chờ chủ duyệt |
| Cap `meta_agent_rec:view`, `meta_agent_rec:decide` | như tên | `meta-rbac.util.ts`, Q-N10 | Đề xuất, chờ chủ duyệt |
| Mức rủi ro khi chưa cấu hình (`chua_cau_hinh`) | hiển thị "Chưa chốt" | `policy_params` (giá trị spec để trống = null) | Chờ chủ quyết |
| Hiệu quả kỳ vọng `expected_impact` null | hiển thị "Chưa chốt", không hiện 0 | spec FR-6.x, C1 | Đúng spec |
| Độ tin cậy | hiển thị đúng nhãn API ("thấp", "trung bình", "cao"); so trước/sau luôn kèm "chỉ báo yếu" | C1 | Đúng spec |
| Thời hạn đề xuất | đọc từ `expires_at` của API (C1 đặt 24 giờ); giao diện coi quá hạn là "Hết hạn" và bỏ nút | FR-6.9 | Đúng spec |
| Tỷ lệ chấp nhận | = chấp nhận / (chấp nhận + từ chối + hoãn). Không có mẫu thì "Chưa chốt". Không có ngưỡng "đạt" | FR-6.7 | Chưa có ngưỡng, null |
| Mức tự chủ hiển thị | không hiển thị `ALLOW_AUTO`. Quyết định sống tối đa L1 | spec 1.4, quyết định D2 | Đúng spec |

### 9. Trang / route / component / cột / role / ảnh
Ảnh nằm trong `docs/qa/gd2-c19/`.

| Trang | Route | Component RNOSAI đã dùng | Cột nghiệp vụ | Role được xem | Ảnh |
|---|---|---|---|---|---|
| Đề xuất & hành động | `/meta/agent/recommendations` | `MetaAgentPageShell` (`StaffPageShell`, `PageToolbar`, breadcrumb), `Card`, `StatCard`, `Chip` (bộ lọc trạng thái), `Table`, `meta-badge` (trạng thái, rủi ro, tin cậy, policy), `Button` | Mã, Khách / Ad account, Đối tượng, Hành động và lý do, Mức rủi ro, Độ tin cậy, Policy (mô phỏng), Hiệu quả kỳ vọng, Hết hạn, Trạng thái. Thẻ số: Đề xuất chờ duyệt, Đã chấp nhận (làm tay), Từ chối hoặc hoãn, Tỷ lệ chấp nhận | `admin_tenant`, `approver` (xem và quyết định); tài khoản chỉ có `meta_agent_rec:view` chỉ xem, không có nút | `recommendations-data-1440/390`, `-empty-`, `-error-`, `-flag-off-`, `side-by-side-recommendations` |
| Hàng duyệt | `/meta/agent/approvals` | Như trên, thêm `Tabs`, `Input` có nhãn và lỗi dưới ô, `Button` | Tab "Đề xuất chờ duyệt": Mục, Khách / Ad account, Mức rủi ro, Độ tin cậy, Policy (mô phỏng), Hết hạn, Trạng thái, Quyết định (Chấp nhận (làm tay), Hoãn, Từ chối kèm lý do bắt buộc). Bảng "Đã xử lý hoặc hết hạn". Tab CA1/CA2/CA3 trống "có từ GĐC1". Tab CR ads R3/R4 trống "có từ GĐ3" | Như trên | `approvals-data-1440/390`, `-reject-error-`, `-cr-empty-`, `-empty-`, `-flag-off-`, `side-by-side-approvals` |

`media_buyer`, `account_manager`, `client_viewer`: trang báo "Thiếu quyền xem", không gọi API, không có mục menu. Theo `TENANT_ROLE_TEMPLATES` chỉ `admin_tenant` và `approver` có `meta_agent_rec:view` và `:decide`.

Ảnh đặt cạnh trang CRM có sẵn (đã tải đầy đủ dữ liệu giả): `side-by-side-recommendations.png`, `side-by-side-approvals.png` (trái `/meta/facebook-ads`, phải trang mới). Ảnh 390px: menu kéo ra đóng mặc định, bảng cuộn ngang trong khung riêng (dùng `data-table-wrap--scroll-only`, không đổi thành thẻ xếp chồng làm mất tiêu đề cột). Thanh tab dưới cùng (Lead, CSKH, Chat…) trong ảnh toàn trang là phần tử cố định của CRM, nằm đè giữa ảnh do cách chụp toàn trang, không phải menu của trang.

### 10. Danh sách trang cho C20 và C21 (theo kế hoạch)
- **C20**: `/meta/agent/settings` (tab Mức tự chủ, Playbook, Ghim, Tham số, Vai trò, LLM; không có ô chọn model), `/meta/agent/preflight`, trang audit GĐ1 thêm luật AUD và nút PDF.
- **C21**: `/meta/agent/trust`, `/shadow`, `/backtest`, `/agent-health`, `/chat`, `/memory`, báo cáo và thẻ dashboard, tóm tắt trên portal khi tenant bật (portal dùng `PortalPageShell`, ẩn điểm tin cậy, chi phí LLM, ghi chú nội bộ). Route C21 là đề xuất, cần chủ duyệt (kế hoạch ghi rõ).
- **C22**: UI-QA toàn GĐ2.

### 11. Kết quả kiểm thử
Baseline = C18 chạy trong worktree tạm cùng máy, cùng lệnh.

| Bộ test | C18 (baseline) | C19 | Kết luận |
|---|---|---|---|
| pytest (`tests`, `--continue-on-collection-errors`, không DB tạm) | 87 failed, 1522 passed, 70 skipped, 7 collection errors | 87 failed, 1531 passed, 73 skipped, 7 collection errors | Cùng tập test hỏng (diff rỗng). +9 passed, +3 skipped là test mới (3 skipped là test Postgres cần biến DB test) |
| pytest hai file mới có Postgres tạm | – | 15 passed, 0 skipped | Pass |
| Jest `ptt-crm-api` | 30 suite fail (lần chạy này) | 28–29 suite fail; không suite nào mới | Không lỗi mới. `client-plan-template.util` và `quote.spec` hỏng ở baseline nhưng đạt ở C19 (phụ thuộc thời gian chạy). `src/meta-agent`: 8 suite, 27 test passed (gồm 3 test mới) |
| Vitest `ops-web` | 9 failed, 1725 passed | 9 failed, 1736 passed | Cùng tập hỏng; +11 test mới (đều pass) |
| Vitest `portal-web` (`npm run test:unit`) | 92 passed | 92 passed | Không đổi |
| `tsc --noEmit` ops-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` portal-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi (diff rỗng) | Không đổi |
| Playwright cờ bật (`C19_FLAGS=on`) | – | 27 passed | Pass |
| Playwright cờ tắt (`off`) | – | 2 passed | Pass |
| Playwright cờ riêng (`partial`) | – | 2 passed | Pass |
| Playwright chụp ảnh cạnh CRM (compare) | – | 1 passed | Pass |

Số baseline pytest ghi ở yêu cầu (1558 passed / 82 failed / 39 skipped / 7 lỗi thu thập) đến từ lần chạy khác của đợt trước (môi trường khác). Để so công bằng, báo cáo này chạy lại C18 và C19 bằng cùng một lệnh.

Playwright chạy trong Chromium thật, API giả bằng `page.route`, không có lời gọi mạng thật. Phủ: luồng chính; từng vai trò (`admin_tenant`, `approver`, `view_only` chỉ có view, `media_buyer`, `account_manager`, `client_viewer`); cô lập tenant (token tenant B chỉ nhận dữ liệu tenant B); nhân viên gắn một hoặc nhiều khách chỉ gửi `client_id` của mình và giao diện lọc cả khi API trả thừa; trạng thái rỗng; API lỗi 500 và nút Thử lại; 403 thiếu cap; `recommendations_disabled`; cờ tắt; không lộ email, số điện thoại, token (nội dung có email và số điện thoại giả trong lý do được che thành `[email]`, `[số điện thoại]`); từ chối bắt buộc có lý do, lỗi nằm dưới ô; chấp nhận xong thì hết nút; đề xuất hết hạn không có nút; menu 390px.

Cách chạy lại: `cd services/ops-web && C19_FLAGS=on npx playwright test -c playwright.gd2-c19.config.ts` (và `off`, `partial`; thêm `C19_MATCH=meta-agent-gd2-c19-compare.spec.ts` để chụp cạnh CRM).

### 12. Khác biệt giữa code và spec/kế hoạch (theo code)
1. Kế hoạch (dòng 413) ghi trang tắt báo "Tính năng đang tắt". Yêu cầu đợt này ghi "tính năng chưa bật". Trang mới dùng "Tính năng chưa bật" và nêu tên cờ. Khi cờ cha `NEXT_PUBLIC_PTT_META_AGENT_ENABLED` tắt vẫn là "Tính năng đang tắt." của GĐ1 (giữ vì `meta-agent-uiqa.spec.ts` đang kiểm chữ này).
2. API đọc đề xuất của C1 chưa có bộ lọc và chưa trả cột chính; C19 bổ sung đọc thêm (chỉ SELECT, không ghi). Không đổi hợp đồng ghi.
3. Cột "Khách" hiện mã rút gọn của `client_id` vì API đề xuất chưa trả tên khách. Chưa nối với API khách để tránh lộ danh sách khách ngoài phạm vi của nhân viên.
4. Thời hạn hiển thị có năm (giờ Việt Nam, ví dụ `07:00 01/01/2099`) để không mơ hồ.
5. Cap `meta_agent_rec:*` chưa có trong danh mục RBAC của `/staff/auth/me` (chỉ có trong mẫu vai trò `meta-rbac.util.ts`).

### 13. Rủi ro vận hành
1. **Trang chưa có dữ liệu thật.** Module NestJS đề xuất chưa được gắn vào `AppModule`; `setMetaTenantSession` chưa được gọi ở đâu; kho đề xuất phía Python còn trong bộ nhớ (C1). Khi bật cờ ngay lúc này, trang chỉ hiện lỗi hoặc trống. Cần một đợt nối API (module, phiên tenant, kho Postgres) trước khi bật cờ.
2. **Header `x-staff-caps` do client gửi.** API hiện tin header này. Giao diện chỉ gửi cap người dùng có, nhưng một client độc hại có thể tự đặt header. Khi nối API thật phải lấy cap từ phiên đã xác thực phía máy chủ, không tin header. Nhánh này không sửa vì ngoài phạm vi.
3. **Tenant lấy từ biến toàn cục `getMetaTenantSession()`** (không theo từng yêu cầu). Với nhiều yêu cầu song song có nguy cơ lẫn tenant. Cần chuyển sang ngữ cảnh theo yêu cầu khi nối thật.
4. Ổ đĩa máy phát triển đầy 99% (còn khoảng 5,9 GB) trong lúc làm; `node_modules` của worktree dùng liên kết tới bản của thư mục chính. Không ảnh hưởng mã.
5. Lỗi cũ không thuộc đợt này: các suite Jest/Vitest/pytest đang hỏng ở C18 vẫn hỏng như cũ (đã so sánh, không thêm).

### 14. Câu hỏi cho chủ dự án
1. Duyệt tên route và cap (Q-N10): `/meta/agent/recommendations`, `/meta/agent/approvals`, `meta_agent_rec:view|decide`?
2. Có cho `account_manager` và `media_buyer` xem đề xuất (chỉ xem) không? Hiện mẫu vai trò không cấp, nên hai vai này thấy "Thiếu quyền xem".
3. Cột "Khách" nên hiện tên khách. Dùng API khách có sẵn (lọc theo phạm vi nhân viên) hay để API đề xuất trả thêm tên?
4. Mức rủi ro đang "Chưa chốt" vì `policy_params` null. Khi nào chốt bảng ánh xạ loại hành động sang R2/R3/R4?
5. Chọn chữ cho trang tắt: "Tính năng chưa bật" (đợt này) hay "Tính năng đang tắt" (kế hoạch)?
6. Khi nào làm đợt nối API thật (module, phiên tenant, kho Postgres, cap từ phiên xác thực) để bật được cờ?

### 15. Đề xuất đợt tiếp theo
Làm C20 như kế hoạch (cài đặt tenant, pre-flight, audit). Song song, xin đưa vào kế hoạch một đợt kỹ thuật nhỏ "nối API đề xuất" (rủi ro 1, 2, 3 ở mục 13) trước khi bật bất kỳ cờ giao diện nào ngoài môi trường thử.

**Dừng sau C19. Chờ chủ dự án duyệt.**
