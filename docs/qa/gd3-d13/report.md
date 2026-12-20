# GĐ3a D13 — API GĐ3 (NestJS → Python nội bộ), RBAC, audit, thông báo + UI Ops-Web / Portal kéo từ D14

Nhánh `feat/meta-agent-gd3-d13`, dựa trên D10 `bce8f081` ([PR #77](https://github.com/sdadtuan/RNOSAI/pull/77)). DRAFT PR, base `feat/meta-agent-gd3-d10`. Không merge, không deploy.

Ba commit:
1. `b3d3e856` — Phần A: các việc tồn sau review D10.
2. `848b3e18` — Phần B: API nội bộ GĐ3, RBAC, cách ly, `request_id`, audit, thông báo.
3. Commit cuối — Phần C: UI Ops-Web / Portal-Web, AC-29, test Postgres tạm, báo cáo này.

## 1. Chia phạm vi D13 / D14 (anh xác nhận giúp)

| Việc | Làm ở |
|---|---|
| API GĐ3 theo kế hoạch D13 (CR, policy, autonomy, kill switch, breaker, audit, token, portal chỉ đọc) | D13 |
| UI Ops-Web (hàng duyệt CR, chi tiết CR, Policy & Autonomy, An toàn & quản trị) và Portal chỉ đọc | Kéo từ D14 vào D13 |
| Bộ NFR-R.5 đầy đủ, Playwright 1440 / 390 | Còn ở D14 (chưa làm) |
| GĐ3b D11–D12 | Làm sau |

## 2. Quyết định đã chốt sau review D10

1. D10 đã được duyệt.
2. Sổ autonomy vẫn nằm trong `meta_policies` (kind `meta_autonomy`); D13 không thêm đường ghi policy nào khác.
3. Giữ guard C6 (CR rollback chờ người duyệt) và hiển thị rõ trên UI (banner `gd3-c6-hold`).
4. PB-01 ở L3 vẫn chờ người duyệt.
5. Trễ 15 phút trước khi chạy (`execute_after`) và cửa sổ hoàn tác 24 giờ (`undo_until`).
6. Nâng L1→L2 cần hai người khác nhau (gửi yêu cầu, rồi người thứ hai xác nhận).
7. Fact không có bằng chứng → 400, không ghi gì.
8. `token_scopes` rỗng vẫn đóng (fail-closed), UI hiện lý do.
9. `MAX_RUNS_PER_DAY` = 24; trust score cũ hơn 1 ngày coi như thiếu; mã `l3_playbook_not_allowed`.
10. Kill switch chỉ hạ tạm về L0, không ghi hạ cấp vào sổ.

## 3. Phần A — việc tồn sau review D10 (commit 1)

- **A1 — `run_rollback_pass` bỏ sót CR rollback.** Trước đây pass lấy một số dòng cố định (LIMIT 400) của mọi CR rồi mới lọc. Khi có nhiều CR đã đóng, CR rollback đến hạn có thể bị đẩy ra ngoài. Nay `_rollback_pages` chỉ lấy CR rollback ở trạng thái cần xử lý, phân trang theo con trỏ (`created_at`, `id`), mỗi trang một giao dịch, không trùng, không hở. Test Postgres: 401 CR đã đóng cũ hơn + một CR rollback SCHEDULED mới hơn → CR rollback vẫn được chạy (`limit=2`).
- **A2 — job đề xuất ngân sách theo tenant.** `ptt_meta/budget_recommend_job.py` chạy `publish_budget_recommendations_from_fetch` cho từng tenant trong `tenant_context` riêng. Giá trị `action.old` lấy từ snapshot cấu trúc mới nhất của đúng tenant đó (test: tenant A 90000, tenant B 50000). Một tenant lỗi thì vẫn chạy tenant khác; chạy lại không nhân đôi. Job chưa nối worker, timer hay systemd. Đường GET (`fetch_budget_recommendations(store=None)`) vẫn chỉ đọc: test Postgres đếm `meta_recommendations`, `campaign_write_requests`, `meta_agent_audit_log`, `notification_outbox`, `meta_policies` trước và sau, không đổi.
  - **Kết quả khảo sát store recommendation:** `RecommendationStore` chỉ nằm trong bộ nhớ. Chưa có store bền vững nào ghi vào `meta_recommendations`. Xem câu hỏi Q2.
- **A3 — hạ cấp do breaker bị ghi nhiều lần.** Hai giao dịch CR có thể cùng đọc mức cũ rồi cùng ghi `demoted`. Nay `_breaker_demote` lấy khoá sổ trước, đọc lại sổ, và chỉ hạ khi mức hiện tại vẫn từ L2 trở lên. Test Postgres: breaker CB-05 mở, 3 CR → đúng một dòng `demoted` (`L1`, `breaker:CB-05`). Kill switch K3 chỉ chặn tạm, không ghi dòng nào vào sổ; tắt K3 thì CR mới lại về `SCHEDULED` ở L2.

## 4. Phần B — API (commit 2)

### 4.1 Khảo sát B0 và kiến trúc đã chọn

Chọn cách (a): NestJS chuyển tiếp sang một dịch vụ Python nội bộ mới, dùng lại nguyên các hàm D2–D10. Lý do: duyệt D6 (kiểm lại policy, SLA, chống giả mạo action), policy live, kill switch, breaker, rollback và autonomy chỉ có ở Python; viết lại bằng TypeScript rất dễ lệch luật an toàn.

- Dịch vụ mới `ptt_meta/cr_api.py` (Flask), **tách khỏi studio GĐ1** nên không đổi hành vi GĐ1.
- NestJS ký từng request bằng HMAC riêng (`ptt-meta-gd3-api-v1`, header `x-gd3-*`). Phần ký gồm tenant, người thực hiện, loại phiên (staff / client), client, phạm vi khách, `request_id`, thời điểm, phương thức, đường dẫn và hash body. Có chống phát lại. Python không tin header nào chưa ký.
- Thứ tự xử lý mỗi request: khớp route → cờ (tắt thì 404 `gd3_*_disabled`, không chạm DB) → loại phiên → trường lạ (400) → vai trò lấy từ `tenant_role_assignments` → phạm vi khách → gọi hàm D2–D10.
- Module Nest `MetaGd3Module` chỉ nạp khi có ít nhất một cờ GĐ3 (không tính cờ portal) bật.
- Phản hồi staff có thêm `access: {roles: [...]}`. UI chỉ dùng trường này để ẩn hoặc hiện nút; quyền thật vẫn do server quyết định. Phản hồi portal không có trường này.

**Đề xuất vận hành (chưa cấu hình server):** cần một tiến trình Python mới và các biến môi trường sau:

| Biến | Ý nghĩa |
|---|---|
| `PTT_META_GD3_API_HOST` / `PTT_META_GD3_API_PORT` | Mặc định `127.0.0.1:5056` (đề xuất); chỉ loopback hoặc mạng riêng |
| `PTT_META_GD3_API_INTERNAL_URL` | URL phía Nest gọi sang |
| `PTT_META_GD3_API_SIGNING_KEY` | Khoá HMAC dùng chung giữa Nest và Python (đề xuất; không dùng lại khoá studio) |
| `PTT_META_GD3_API_DATABASE_URL` (hoặc `DATABASE_URL`) | Kết nối bằng role ứng dụng, không BYPASSRLS |
| `PTT_META_GD3_API_TEST_MODE` + `PTT_META_TENANT_TEST_DATABASE_URL` | Chỉ dùng cho test; `assert_test_database_url` từ chối cổng 5432/5433 |

**Bước deploy cần nhớ:** hàm D3 `ptt_meta_k0_active()` đã bị REVOKE khỏi PUBLIC. Khi deploy phải `GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO <role ứng dụng>`, đúng như header migration D3 đã ghi. Test Postgres D13 cấp quyền này trong `setUpClass` và thu hồi lại khi xong.

**Những chỗ production còn thiếu** (API trả mã ổn định, không đoán):
- Chưa có nguồn fresh facts thật → kiểm lại policy cho ra `ON_HOLD`.
- Chưa có reader đọc lại Meta cho rollback → 503 `reader_unavailable`.
- `write_gate` là None → CR bị giữ lại, không ghi Meta.
- Recommendation chỉ nằm trong bộ nhớ (xem A2).

### 4.2 Nhóm vai trò (đề xuất)

| Nhóm | Vai trò |
|---|---|
| VIEW | admin_tenant, approver, media_buyer, account_manager |
| DECIDE | admin_tenant, approver, media_buyer |
| PROMOTE | admin_tenant, approver |
| ADMIN | admin_tenant |

Ký duyệt vẫn theo `role_code` của D6: người tạo không tự duyệt; R4 cần hai người khác nhau; tenant thiếu admin_tenant / approver thì không bật ghi (FR-8.10).

### 4.3 Bảng route

Đường dẫn Nest có tiền tố `api/v1/meta-agent` (staff, `StaffOnlyGuard`) hoặc `api/v1/portal/meta` (khách, `PortalJwtGuard`). Cột "cờ" ghi tên rút gọn của cờ `PTT_META_AGENT_*`.

| Route Nest | Hàm Python | Cờ | Vai trò | Phạm vi |
|---|---|---|---|---|
| GET `change-requests` | `cr_list` → `list_crs` (lọc status / client / risk / source / ad account, con trỏ) | CR_CORE | VIEW | tenant + khách được phân công |
| GET `change-requests/:id` | `cr_get` (diff, policy từng bước + reason_codes, chữ ký, bước thiếu, SLA, `execute_after`, `undo_until`, rollback liên kết) | CR_CORE | VIEW | như trên |
| POST `change-requests/:id/approve` | `approve_change_request` | CR_CORE + CR_APPROVAL | DECIDE | như trên |
| POST `…/edit-approve` | `edit_and_approve_change_request` (kiểm lại policy) | CR_CORE + CR_APPROVAL | DECIDE | như trên |
| POST `…/reject` (bắt buộc lý do) | `reject_change_request` | CR_CORE + CR_APPROVAL | DECIDE | như trên |
| POST `…/cancel` | `PENDING_APPROVAL`: `cancel_change_request` (người tạo hoặc admin_tenant); `SCHEDULED` / `QUEUED` / `ON_HOLD`: `cancel_scheduled_change_request` (cần thêm EXECUTOR, tắt → 404 `gd3_executor_disabled`) | CR_CORE (+ EXECUTOR) | VIEW, rồi D6 / executor kiểm tiếp | như trên |
| POST `…/rollback` (bắt buộc lý do) | `request_rollback` (trigger manual) | CR_CORE + ROLLBACK | DECIDE | như trên |
| POST `…/undo` | `request_rollback` khi còn trong `undo_until`; quá hạn → 409 `undo_window_closed` | CR_CORE + ROLLBACK | DECIDE | như trên |
| GET `policy/effective` | `resolve_policy_params` trên các policy active (nền tảng / tenant / khách / ad account), `editable: false` | POLICY_LIVE | VIEW | như trên |
| GET `autonomy/accounts/:acc/l2-gate` | `evaluate_l2_gate` (12 điều kiện) | L2_AUTO | VIEW | như trên |
| GET `…/l3-gate` | `evaluate_l3_gate` (10 điều kiện, PB-01/07/08) | L3_PLAYBOOKS | VIEW | như trên |
| GET `…/ledger` | `ledger_records` (chỉ đọc) | L2_AUTO | VIEW | như trên |
| POST `…/promotions` | `request_promotion` | L2_AUTO | PROMOTE | như trên |
| POST `…/promotions/:pending/confirm` | `confirm_promotion` (người thứ hai) | L2_AUTO | PROMOTE | như trên |
| POST `…/l3` | `promote_playbook_l3` (hàm vẫn đòi admin_tenant) | L3_PLAYBOOKS | PROMOTE | như trên |
| POST `…/facts` | `record_fact` (bắt buộc bằng chứng) | L2_AUTO | ADMIN | như trên |
| POST `…/demote` (bắt buộc lý do) | `demote` | L2_AUTO | DECIDE | như trên |
| POST `…/lift-freeze` (bắt buộc lý do) | `lift_freeze` | L3_PLAYBOOKS | PROMOTE | như trên |
| GET `kill-switches` | trạng thái K0–K5 (K0 chỉ trả `engaged`) | KILL_SWITCH | VIEW | tenant |
| POST `kill-switches/activate` | `activate_kill_switch` (K1: PROMOTE; K2–K5: DECIDE; K0 → 403 `k0_not_via_api`) | KILL_SWITCH | DECIDE / PROMOTE | tenant |
| POST `kill-switches/deactivate` | `deactivate_kill_switch` (K1: ADMIN; K2–K5: PROMOTE) | KILL_SWITCH | PROMOTE / ADMIN | tenant |
| GET `breakers` | trạng thái CB-01..CB-11 | BREAKERS | VIEW | tenant |
| POST `breakers/reset` (bắt buộc lý do) | `manual_reset` | BREAKERS | PROMOTE | tenant |
| GET `gd3-audit` | audit GĐ3 (lọc CR / hành động / thời gian) | CR_CORE | PROMOTE | tenant (RLS) |
| GET `tokens/decrypt-log` | sự kiện `token_vault.decrypt` / `gateway.decrypt` (không bao giờ có token) | TOKEN_ROTATION | PROMOTE | tenant |
| GET `tokens` | metadata write-token (có token mã hoá hay không, key_id, `classify_token_scopes`); không giải mã | TOKEN_ROTATION | PROMOTE | tenant |
| GET `tokens/full-access` | `full_access_progress` (500 lệnh gọi / 15 ngày) | TOKEN_ROTATION | PROMOTE | tenant |
| GET `portal/meta/changes` | `portal_changes` (chỉ các trạng thái đã thực hiện, chỉ cột an toàn) | PORTAL_SUMMARY + CR_CORE + `meta_tenant_portal_settings.portal_summary_enabled` | khách | `client_id` của portal JWT |

Quy tắc chung:
- ID trong URL phải là UUID hợp lệ.
- CR, autonomy, kill switch, breaker, audit của tenant khác → 404, không lộ sự tồn tại.
- Body có `actor`, `tenant_id`, `role`, `autonomy_level`, `grant` → 400 `unknown_field`.
- Lỗi luôn là mã ổn định, không kèm stack trace.
- Không trả token, blob mã hoá hay `credential_ref`.

### 4.4 `request_id`

- Nest nhận `X-Request-Id` nếu đúng dạng `[A-Za-z0-9._:-]{8,64}`, nếu không thì sinh UUID mới.
- Giá trị này nằm trong phần ký gửi sang Python (`x-gd3-request-id`) và được đặt vào ContextVar `audit_request`.
- Mọi dòng audit ghi trong request mang `meta_agent_audit_log.request_id` này.
- Nest trả lại `X-Request-Id` trong header phản hồi (kèm `Cache-Control: no-store`).

### 4.5 Audit

- Python ghi audit qua sink B4 sẵn có (`PgAuditSink` / `audit_log.py`), nên chuỗi hash không bị đứt.
- Mỗi POST thành công ghi thêm một sự kiện `gd3_api.<route>` (ví dụ `gd3_api.cr.reject`), ngoài các sự kiện mà hàm D2–D10 tự ghi.
- `ACTION_RE` của bộ lọc audit được sửa để nhận tên có chữ số (`gd3_api.*`); trước đó bộ lọc trả 400.
- Test Postgres: `request_id` có trong chuỗi, `verify_audit_chain` vẫn `ok`, và tenant B không thấy dòng nào.

### 4.6 Thông báo và chống trùng

- `ptt_meta/gd3_notify.py` ghi `notification_outbox` với `group_key = dedupe_key = gd3:<sự kiện>:<đối tượng>`.
- Các sự kiện: CR được duyệt / bị từ chối / chạy xong (SUCCESS, PARTIAL, FAILED) / rollback, breaker mở, tự hạ cấp, và CR còn thiếu chữ ký (báo admin_tenant, theo D6).
- Kênh: `in_app_ops`. Zalo chỉ khi cờ Zalo bật **và** mức độ là high. Chưa ghi `client_notifications` cho khách (xem Q6).
- Thông báo được ghi trong một giao dịch riêng sau khi thao tác chính đã commit. Nếu ghi thông báo lỗi thì chỉ ghi log, kết quả nghiệp vụ không đổi.
- `run_notification_pass` quét các sự kiện xảy ra ngoài API (breaker, hạ cấp, chạy xong) và cũng dùng cùng `dedupe_key`.
- Cờ tắt thì không ghi gì. Không nối dispatcher mới và không gửi thật; test chỉ đọc bảng outbox.
- Test Postgres: gọi lại ghi đúng một dòng; breaker pass chạy hai lần vẫn một dòng; tenant B không thấy dòng nào.

### 4.7 Những gì cố ý chưa làm

- **Sửa hoặc kích hoạt policy qua API.** Chưa có cơ chế an toàn; xem Q3.
- **Duyệt CR phía khách.** FR-12.4 / FR-9.5 là duyệt trần tháng, ngoài GĐ3a.
- **Chạy executor ghi Meta từ API.** Việc thực thi vẫn thuộc worker / executor sau cờ.
- **Bật / tắt K0 qua API.** K0 là biến môi trường; API trả 403 `k0_not_via_api`.
- **Spec Jest chạy trên Postgres cho Nest.** Nest chỉ kiểm cờ, phiên, vai trò và chuyển tiếp. Phần đó có Jest HTTP spec (`meta-gd3.http.spec.ts`, mock DB). Logic chạm DB nằm ở Python và được test Postgres D13 kiểm.

## 5. Phần C — UI, AC-29, test (commit 3)

### 5.1 Ops-Web (chỉ hiện khi `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED` bật)

- **Hàng duyệt (tab `cr` của `ApprovalsScreen`):**
  - Cờ bật → hiện `CrQueue`; cờ tắt → giữ nguyên placeholder cũ, giao diện GĐ1/GĐ2 không đổi.
  - Bảng có trạng thái, mức rủi ro, nguồn, khách, đối tượng và SLA còn lại, kèm bộ lọc trạng thái.
- **Chi tiết CR (`CrDetailView`):**
  - Hiện diff cũ / mới (`old = null` → "Chưa chốt"), lý do policy, chữ ký đã có và bước còn thiếu.
  - Đếm ngược tới `execute_after` (trễ 15 phút) và `undo_until` (hoàn tác 24 giờ).
  - CR rollback đang chờ vì guard C6 có banner riêng.
  - Nút Duyệt / Sửa & duyệt / Từ chối / Huỷ / Rollback / Hoàn tác chỉ hiện khi vai trò trong `access.roles` cho phép. Từ chối và rollback không gửi được khi thiếu lý do (`reasonReady`).
- **Policy & Autonomy (trang mới `/meta/agent/autonomy`):**
  - Hiện policy và tham số đã resolve, bảng 12 điều kiện L1→L2 và 10 điều kiện L3 với đạt / trượt và lý do (kể cả `token_unknown` và trust score quá 1 ngày).
  - Luồng gửi yêu cầu nâng mức, rồi người thứ hai xác nhận; nâng L3; hạ cấp và gỡ đóng băng (bắt buộc lý do).
  - Form ghi fact không gửi được khi thiếu bằng chứng (`evidenceReady`).
  - Xem sổ grant.
- **An toàn & quản trị (trang mới `/meta/agent/safety`):**
  - Kill switch K0–K5: K0 chỉ xem. Bật hoặc tắt cần hai bước: gõ đúng mã cấp và nhập lý do (`killConfirmReady`).
  - Breaker CB-01..CB-11, kèm đặt lại thủ công.
  - Write-token dạng metadata; `token_scopes` rỗng có ghi chú fail-closed.
  - Tiến độ 500 lệnh gọi / 15 ngày, audit GĐ3 và log giải mã.
- **Khi cờ tắt:**
  - Hai mục menu `maa-gd3-autonomy` / `maa-gd3-safety` ẩn; trang hiện "Tính năng đang tắt".
  - API trả 404 `gd3_*_disabled` → UI hiện trạng thái cờ tắt (`GD3_FLAG_OFF_CODES`), không báo lỗi đỏ.
- Dùng lại `consoleCall`, `ConsoleApiError`, `MetaAgentPageShell` và kiểu nút / thẻ sẵn có. Trình duyệt không gửi quyền hay tenant.

### 5.2 Portal-Web (chỉ đọc)

- Thêm `ChangesSection` trong `/meta/agent-summary`, gọi `api/v1/portal/meta/changes`.
- **Chọn cờ:**
  - Phía UI: `NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` **và** `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED`.
  - Phía server: `PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` + CR_CORE + cài đặt tenant `portal_summary_enabled`.
  - API trả 404 disabled thì ẩn sạch.
- Chỉ hiện các thay đổi đã thực hiện của `client_id` trong JWT. Không có ghi chú nội bộ, audit, metadata token, kill switch, policy hay lý do nội bộ, và không có nút thao tác.

### 5.3 AC-29 (0 LLM)

`tests/test_meta_agent_gd3_d0_no_llm.py`:
- Thêm `cr_api*.py`, `gd3_notify*.py`, `budget_recommend_job*.py` vào `PY_PATTERNS`.
- `assertIn` cho từng mô-đun (`cr_api`, `cr_api_signature`, `cr_api_views`, `gd3_notify`, `budget_recommend_job`).
- Thêm 4 file `meta-gd3*` vào phần quét TS.

Kết quả: `llm_paths == []`, không có import bắc cầu nào kéo LLM vào.

### 5.4 Test Postgres tạm (`tests/test_meta_agent_gd3_d13_db.py`, 15 test)

- **Môi trường:**
  - Chỉ chạy khi có `PTT_META_GD3_D13_TEST_DATABASE_URL`, tên DB chứa "test", cổng khác 5432/5433; thiếu biến thì skip.
  - Role ứng dụng: LOGIN NOSUPERUSER NOBYPASSRLS.
  - DB dựng như D10: migration dự án → `seed-old-crs.sql` → D1 → D2 → D3.
- **Phần A:** A1, A2 (gồm cả GET không ghi), A3 (breaker ghi một lần; kill switch không ghi sổ).
- **API:**
  - Cờ tắt → 404 mà không cần DB.
  - Duyệt qua API cho ra đúng trạng thái như gọi hàm Python trực tiếp:
    - R2: duyệt một bước là xong.
    - R3: cần hai người.
    - R4: media_buyer bị từ chối với `role_not_allowed`, sau đó admin_tenant duyệt xong.
    - So khớp kết quả, trạng thái và số chữ ký ở từng bước.
  - Tenant B bị chặn; staff ngoài phân công bị chặn; portal khách B và portal của tenant B không thấy gì của khách A.
  - Audit có `request_id`, chuỗi hash vẫn đúng.
  - Outbox ghi đúng một lần và cách ly theo tenant.
  - View không trả `credential_ref` hay token.
  - Chế độ test của `build_deps` từ chối cổng 5432.
- **Schema / role:** không có role BYPASSRLS; schema và RLS giống hệt D10; không có file SQL gd3-d13.
- **Kết quả:** chạy hai lần liên tiếp, cả hai lần **15 passed**.

### 5.5 Lệnh đã chạy (lần lượt từng lệnh, không song song)

```bash
# Postgres tạm (initdb trust, chỉ 127.0.0.1, cổng 55458)
initdb -D /tmp/pgd13 -A trust -U postgres -E UTF8 --no-locale
pg_ctl -D /tmp/pgd13 -o "-p 55458 -c listen_addresses=127.0.0.1" -w start
# dựng rnosai_base_test (239/243 migration; 4 file lỗi giống mọi lần trước:
# rnos25-orders-invoices, market-research-p20, market-research-p36, ad-insights-index), seed, D1→D2→D3

PTT_META_GD3_D13_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55458/rnosai_d13_test \
  /tmp/d10venv/bin/python -m pytest -q tests/test_meta_agent_gd3_d13_db.py      # 15 passed (2 lần)
python3 -m pytest -q tests/test_meta_agent_gd3_d13_api.py tests/test_meta_agent_gd3_d13_review_d10.py \
  tests/test_meta_agent_gd3_d0_no_llm.py
cd services/ops-web && npx vitest run && npx tsc --noEmit -p .
cd services/portal-web && ../ops-web/node_modules/.bin/vitest run --config ../ops-web/vitest.config.ts --root . \
  src/lib/portal/meta-changes.spec.ts                                            # 4 passed
cd services/portal-web && npx tsc --noEmit -p .
cd services/ptt-crm-api && npx jest --maxWorkers=4 && npx tsc --noEmit -p .
```

portal-web chưa cài Vitest, nên spec portal được chạy bằng Vitest của ops-web.

### 5.6 So sánh với D10 (chạy tuần tự trên cùng Postgres tạm)

| Bộ | D10 `bce8f081` | D13 |
|---|---|---|
| pytest `test_meta_agent*` có DB (venv có cryptography) | 7 failed / 875 passed / 1 skipped | 7 failed / 930 passed / 1 skipped |
| pytest `test_meta_agent*` có DB (python3 hệ thống) | 7 failed / 843 passed / 33 skipped | 7 failed / 898 passed / 33 skipped |
| pytest `test_meta_agent*` không DB | 2 failed / 718 passed / 163 skipped | 2 failed / 759 passed / 177 skipped |
| pytest `test_meta_studio*` | 49 passed | 49 passed |
| Token (python3 hệ thống) | 3 failed / 24 passed / 1 skipped | 3 failed / 24 passed / 1 skipped |
| Token (venv) | 27 passed / 1 skipped | 27 passed / 1 skipped |
| GĐ2 autonomy / trust / backtest / shadow / agent-loop | 29 passed / 17 skipped | 29 passed / 17 skipped |
| Jest ptt-crm-api (`--maxWorkers=4`, có DB) | 32 failed / 6311 passed / 10 skipped | 32 failed / 6322 passed / 10 skipped |
| Vitest ops-web | 9 failed / 1771 passed | 9 failed / 1787 passed |
| Vitest portal-web (spec mới) | — | 4 passed |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 lỗi | 37 / 0 / 0 lỗi |

- **Danh sách lỗi giống hệt D10 ở mọi bộ.** Không có lỗi mới. Các lỗi có sẵn: `test_meta_agent_audit_stub` (sink mặc định), `test_meta_agent_gd2_c9` PDF (`unicode_font_missing`), audit_log / brand_kb / sac / tenant_scope khi chạy có DB, và ba test token khi chạy bằng python3 hệ thống.
- **Test mới:**
  - pytest +55: review D10 9, API 31, Postgres 15.
  - Jest +11 (`meta-gd3.http.spec.ts`).
  - Vitest ops-web +16 (`gd3.spec.ts`).
  - Vitest portal +4.
- **Test cũ đã sửa:** chỉ `tests/test_meta_agent_gd3_d0_no_llm.py` (AC-29), để thêm các mô-đun D13 vào danh sách quét. Không nới điều kiện nào.

### 5.7 Dọn dẹp

- Postgres tạm đã dừng (`pg_ctl stop`), cổng 55458 đã trống, thư mục dữ liệu `/tmp/pgd13` đã xoá.
- Còn lại log `/tmp/pgd13*.log` và venv `/tmp/d10venv` (có cryptography). Không có dữ liệu khách, không có khoá.

## 6. Đề xuất / câu hỏi cần anh duyệt

1. **Kiến trúc API.** Cách đang dùng cần một tiến trình Python mới (`ptt_meta/cr_api.py`) cùng các biến `PTT_META_GD3_API_HOST`, `_PORT` (5056), `_INTERNAL_URL`, `_SIGNING_KEY`, `_DATABASE_URL`, và bước `GRANT EXECUTE` cho `ptt_meta_k0_active()`. Anh đồng ý chạy thêm tiến trình này, hay muốn gộp vào một tiến trình Python sẵn có (không phải studio GĐ1)?
2. **Lưu recommendation vào `meta_recommendations`.** Hiện `RecommendationStore` chỉ nằm trong bộ nhớ, nên job theo tenant chạy được nhưng mất dữ liệu khi khởi động lại. Đề xuất: viết một store Postgres theo RLS tenant, giữ khoá idempotency hiện có, không cần migration nếu bảng đã đủ cột. Có làm ở D14 không?
3. **Đề xuất / sửa policy.** Đề xuất thêm một bảng riêng `meta_policy_proposals`, mặc định inactive, chờ hai người duyệt rồi mới chép sang `meta_policies` thành dòng active mới. Như vậy dòng đề xuất không bao giờ nằm chung `meta_policies`, không lẫn với sổ `meta_autonomy` và không bị đọc thành policy active. Bản nháp SQL **chỉ để thảo luận, không commit file `.sql`**:
   ```sql
   CREATE TABLE meta_policy_proposals (
     id uuid PRIMARY KEY, tenant_id uuid NOT NULL, scope text NOT NULL, scope_id text,
     body jsonb NOT NULL, proposed_by text NOT NULL, status text NOT NULL DEFAULT 'pending'
       CHECK (status IN ('pending','approved','rejected','withdrawn')),
     approved_by text, decided_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
     CHECK (approved_by IS NULL OR approved_by <> proposed_by)
   );
   -- RLS theo tenant như meta_policies; không trigger nào chép sang meta_policies, việc kích hoạt đi qua hàm Python có audit.
   ```
4. **K0 và K1.** K0 hiện chỉ là biến môi trường, API trả 403 `k0_not_via_api`. Có cần bật / tắt K0 qua API không, và nếu có thì ai được bật? K1 hiện: bật cần approver hoặc admin_tenant, tắt chỉ admin_tenant. Anh xác nhận giúp.
5. **Hoàn tác sau `undo_until`.** Hiện trả 409 `undo_window_closed`; người dùng phải dùng rollback thường (bắt buộc lý do, qua duyệt). Giữ như vậy, hay để undo tự chuyển thành rollback thường?
6. **Thông báo GĐ3 cho khách.** Hiện chỉ ghi `in_app_ops` (và Zalo nội bộ khi bật); chưa ghi `client_notifications`. Portal có cần xem thông báo GĐ3 không, và loại nào được chia sẻ (ví dụ chỉ "đã thực hiện thay đổi")?
7. **Tên route, nhóm vai trò và mã lỗi mới (đều là đề xuất).**
   - Route: `api/v1/meta-agent/change-requests…`, `policy/effective`, `autonomy/accounts/:acc/…`, `kill-switches…`, `breakers…`, `gd3-audit`, `tokens…`, `api/v1/portal/meta/changes`.
   - Nhóm vai trò: VIEW / DECIDE / PROMOTE / ADMIN.
   - Mã lỗi: `gd3_*_disabled`, `role_forbidden`, `k0_not_via_api`, `undo_window_closed`, `reader_unavailable`.
   - Biến môi trường mới `PTT_META_GD3_API_*`.
   - Không thêm cờ tính năng mới.
8. **Ghi fact chỉ dành cho admin_tenant.** Có cần mở cho approver không?
9. **Spec Jest chạy trên Postgres cho Nest.** Có cần thêm ở D14 không? Hiện phần chạm DB đã được test Postgres phía Python kiểm.

## 7. Xác nhận

- Không merge, không deploy, không đụng production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433).
- Mọi cờ `PTT_META_AGENT_*`, `NEXT_PUBLIC_PTT_META_AGENT_*` (16 cờ GĐ3 + `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED`) và `PTT_META_AGENT_KILL_K0` vẫn mặc định 0 / TẮT. Không thêm cờ tính năng mới.
- Không gọi Meta thật (chỉ `WriteQuotaGate` + `MetaWriteMock`, đọc lại qua reader mock D8), không gọi LLM, không gửi Zalo (chỉ ghi `notification_outbox` trên DB tạm, không chạy dispatcher), không có kết nối mạng ra ngoài trong test.
- Không dùng khoá hay token thật. Không đọc `PTT_TOKEN_VAULT_KEY`, `PTT_META_STUDIO_SIGNING_KEY` hay `.env` thật. Test dùng khoá giả sinh trong test.
- Không tạo role BYPASSRLS, không nới RLS, không tắt hay né trigger append-only.
- Không sửa migration D0–D3, GĐ0–GĐ2 hay file `.down.sql`. Không thêm file `.sql`.
- Snapshot D3 vẫn khớp từng byte khi cờ D5 TẮT (test D3/D5 có sẵn vẫn xanh).
- `meta_response.cr_edits` và `kill_switch_halt` không bao giờ bị ghi đè; `meta_response` chỉ ghi qua các hàm merge.
- GET budget-recommendations vẫn chỉ đọc (test Postgres đếm bảng trước / sau).
- Không nối worker, timer hay systemd. Không commit `html-templates*`, `.DS_Store`, `releases/`, `database.db` hay PDF khách.

DỪNG sau D13, chờ anh duyệt trước khi làm phần còn lại của D14 (NFR-R.5, Playwright 1440 / 390). GĐ3b D11–D12 làm sau.
