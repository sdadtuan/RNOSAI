# GĐ3a D14 — Bộ test an toàn NFR-R.5, test đầu-cuối Nest → Python → Postgres, UI-QA Playwright 1440/390, báo cáo tổng kết GĐ3a

Nhánh `feat/meta-agent-gd3-d14`, tách từ `feat/meta-agent-gd3-d13` tại `1e983ba7`. Draft PR, base `feat/meta-agent-gd3-d13`. Không merge, không deploy, mọi cờ vẫn TẮT.

## Tóm tắt

- **NFR-R.5 xanh 100%.** Bộ `tests/test_meta_agent_gd3_safety.py` có 37 test cho 6 nhóm, chạy trên Postgres tạm. Bộ này đã chạy 4 lần trên DB sạch và đều xanh. Không có bất biến an toàn nào bị vi phạm.
- **Test đầu-cuối B7 đạt 8/8, chạy 2 lần.** Luồng là Nest thật → `python -m ptt_meta.cr_api` thật → Postgres tạm. Sau test, cả hai tiến trình đều dừng sạch.
- **Playwright đạt mọi bộ, mỗi bộ chạy 2 lần.** Ops-Web 17/17 khi cờ bật và 4/4 khi cờ tắt; portal 3/3 khi cờ bật và 1/1 khi cờ tắt. Có 32 ảnh PNG, tổng 2,7 MB.
- **So sánh tuần tự với D13: không có lỗi mới ở bộ nào.**
- **D14 tìm ra 5 lỗi thật của D13 và đã sửa cả 5:**
  1. Phân trang danh sách portal bị `KeyError` từ trang 2.
  2. Mục "Thay đổi đã thực hiện" trên Portal không bao giờ hiện trên trình duyệt (cờ đọc qua `process.env` dạng object).
  3. Lỗi 403 `role_forbidden` hiện thành "Kiểm tra kết nối".
  4. Portal ghi chung chung "Điều chỉnh" cho hầu hết CR thật.
  5. Một lỗi tsc ở helper Playwright mới.
- **Một khoảng trống cần anh quyết định trước pilot (§5.3):** trong tiến trình `cr_api` thật, mọi lần duyệt CR đều bị policy chặn ở bước quyền (`DENY(CAP)`, 409 `approval_blocked_by_policy`). Lý do là `build_deps` chưa có nguồn facts phía máy chủ. Hệ thống vẫn đóng an toàn, nhưng chưa duyệt được CR nào qua API. Vì vậy D14 **chưa** chứng minh được "sẵn sàng chế độ khô" trọn vẹn qua UI/API.

## 1. Cách chia phạm vi D13 / D14

Theo kế hoạch GĐ3 v1 mục 5, D14 gồm "Giao diện ops-web GĐ3 + Bộ test an toàn NFR-R.5 + UI-QA Playwright 1440/390". Phần giao diện Ops-Web/Portal đã kéo lên làm ở D13 ([PR #78](https://github.com/sdadtuan/RNOSAI/pull/78)). Vì vậy D14 chia như sau:

- **Phần A (commit 1 `660631cb`):** các mục nhỏ từ review D13 và store Postgres cho `meta_recommendations`.
- **Phần B (commit 2 `8d74ce5b`):** bộ NFR-R.5 và test đầu-cuối mỏng Nest → Python → Postgres. Kèm sửa lỗi phân trang portal của D13.
- **Phần C (commit 3):** UI-QA Playwright và ảnh, AC-29, sửa 3 lỗi UI do Playwright tìm ra, so sánh với D13, báo cáo này.

Kế hoạch GĐ3 v1 (mục 3.1 Cổng G3, mục 6.2) **không có trong repo**. Bảng kiểm Cổng G3 ở §11 dựa vào danh sách trong đề D14 và spec v2.6 dòng 2441 ("GĐ2 → GĐ3 (bật ghi)").

## 2. Quyết định đã chốt sau review D13

1. Anh đã duyệt D13 (draft [PR #78](https://github.com/sdadtuan/RNOSAI/pull/78), head `1e983ba7`), gồm 9 câu hỏi và 7 mục nhỏ gài sang D14.
2. **Tiến trình Python GĐ3 (`ptt_meta/cr_api.py`):**
   - Chạy riêng, tách khỏi studio GĐ1; chỉ nghe loopback hoặc mạng riêng.
   - Dùng khoá ký riêng `PTT_META_GD3_API_SIGNING_KEY` và role ứng dụng; `GRANT EXECUTE ON FUNCTION ptt_meta_k0_active()` chỉ cấp cho role ứng dụng.
   - Chạy 1 worker. Nonce chống phát lại nằm trong RAM của từng tiến trình, nên nếu sau này chạy nhiều worker mới cần store nonce dùng chung. Đây là ghi chú vận hành; D14 không đổi code.
3. Recommendation được lưu vào `meta_recommendations` bằng store Postgres theo RLS tenant, giữ khoá idempotency. GET vẫn chỉ đọc. Bảng đủ cột và có RLS (xem §3).
4. Sửa policy qua API (`meta_policy_proposals`): để đợt migration sau, chưa làm trong GĐ3a.
5. K0 chỉ đặt bằng biến môi trường/nền tảng, không mở qua API (403 `k0_not_via_api`). K1: bật là approver hoặc admin_tenant, tắt chỉ admin_tenant.
6. Hoàn tác sau 24h: giữ 409 `undo_window_closed`; UI chỉ dẫn sang nút Rollback thường.
7. Thông báo GĐ3 trên Portal: chưa làm trong GĐ3a.
8. Tên route, nhóm vai trò (VIEW / DECIDE / PROMOTE / ADMIN) và mã lỗi giữ như D13.
9. `record_fact` chỉ admin_tenant được ghi và bắt buộc có bằng chứng.
10. Test Nest trên Postgres: chỉ làm 1 bài đầu-cuối mỏng, không làm bộ Jest Postgres lớn.
11. Các mục nhỏ từ review D13:
    - Làm trong D14: gateway.decrypt; portal_summary_not_enabled; nạp module khi chỉ bật cờ portal; câu chữ Portal khi L2; rollback pass bỏ CR đã đóng hẳn.
    - Chỉ ghi chú: nonce trong RAM.
    - Chỉ ghi nhận, không đổi: staff giới hạn theo khách vẫn thấy breaker và kill switch K3–K5 của tenant.

## 3. Phần A — A1 đến A6

- **A1. Log giải mã và audit GĐ3.**
  - `decrypt_log` trả cả `token_vault.decrypt` và `gateway.decrypt`. Bộ lọc là danh sách action; vẫn phân trang theo `seq` và vẫn lọc tenant.
  - Thêm tiền tố `gateway.` vào `GD3_AUDIT_PREFIXES`; `audit_rows` vẫn loại bỏ dữ liệu nhạy cảm.
  - Test DB: tenant A thấy cả hai loại sự kiện của mình và không thấy gì của B.
- **A2. Portal.**
  - Khi máy chủ trả 200 `{ok:false, error:'portal_summary_not_enabled'}`, mục thay đổi ẩn hẳn.
  - Câu chữ mới (đề xuất): "Các thay đổi được thực hiện sau khi đội ngũ duyệt, hoặc tự động trong phạm vi và mức tự chủ đã được duyệt trước."
  - Thêm Vitest `PortalMetaChanges.spec.ts`.
- **A3. Nest nạp `MetaGd3Module` khi chỉ bật cờ portal.** Các route staff vẫn trả 404 `gd3_*_disabled` theo cờ riêng. Test Jest cũ trong `meta-gd3.http.spec.ts` được sửa theo quyết định này.
- **A4. `run_rollback_pass`.**
  - Không quét lại các CR rollback FAILED_ENDS/DRAFT đã settle xong: chỉ giữ chúng khi CR gốc còn MONITORING và `meta_response.rollback` trỏ tới chính CR đó mà chưa có `result`.
  - SUCCESS/PARTIAL vẫn được quét.
  - Test cũ `tests/test_meta_agent_gd3_d13_review_d10.py` được cập nhật, vì CR đã settle không còn nằm trong trang quét.
- **A5. Ops-Web.**
  - Khi hết 24h, hiện chỉ dẫn "Dùng nút Hoàn tác (rollback thường…)" và làm nổi bật nút Hoàn tác.
  - Nếu nút không hiện, chỉ hiện câu giải thích phù hợp. Không tự gọi rollback.
- **A6. Store Postgres `ptt_meta/recommendation_pg_store.py` (tên đề xuất).**
  - Hàm: `get`, `by_id`, `put`, `list_for`.
  - `put` dùng `INSERT … ON CONFLICT (tenant_id, idempotency_key) DO NOTHING` nên không ghi đè dòng người đã quyết định.
  - Lỗi CHECK được báo rõ, không sửa dữ liệu. Store được nối vào `run_budget_recommendations_per_tenant` qua `store_for`. Không nối worker hay timer.

**Khảo sát `meta_recommendations`:**

- Bảng đủ cột.
- RLS là `ENABLE + FORCE` nhưng theo **kiểu cũ**: policy chỉ lọc khi `app.meta_tenant_rls = 'on'`.
  - Test `test_legacy_rls_without_context_does_not_filter` xác nhận: role ứng dụng không đặt context thì đọc được dòng của tenant khác.
  - Store luôn đặt tenant context (`STRICT_LEGACY_RLS_SQL`) và lọc `tenant_id` trong SQL. Policy không đổi.
- Hiện không có dòng GRANT nào trên bảng này cho role ứng dụng.

**GRANT đề xuất khi deploy** (không tự chạy trên server):

```sql
GRANT SELECT, INSERT ON meta_recommendations TO <role ứng dụng của job/API GĐ3>;
```

## 4. Phần B — NFR-R.5 (`tests/test_meta_agent_gd3_safety.py`)

**Cách chạy:**

- Chỉ chạy khi có `PTT_META_GD3_SAFETY_TEST_DATABASE_URL`, tên DB chứa "test" và cổng khác 5432/5433.
- Role ứng dụng `LOGIN NOSUPERUSER NOBYPASSRLS`.
- DB dựng giống D13: migration dự án → seed `docs/qa/gd3-d1/seed-old-crs.sql` → D1 → D2 → D3.
- Meta chỉ qua `WriteQuotaGate` + `MetaWriteMock`; đọc lại qua reader mock D8.
- Postgres tạm dùng bản 16 ở `127.0.0.1:55458`, không phải 17. Máy local chỉ có `postgresql@16`; migration GĐ3 không dùng tính năng riêng của bản 17.

**Kết quả:** chạy riêng 2 lần (37 passed mỗi lần), cộng 2 lần trong C3 (bộ gộp 61 passed mỗi lần).

| Nhóm | Test | Mã yêu cầu | 2 lần |
|---|---|---|---|
| — | `test_no_gd3_d14_or_safety_sql_file` | Ràng buộc D14: không .sql mới | ✅ ✅ |
| B1 | `test_b1_resolved_values_come_from_the_tenant_policy` | NFR-R.5 B1, D5 (giá trị đã resolve) | ✅ ✅ |
| B1 | `test_b1_auto_only_at_l2_for_r2_inside_the_cap` (ngay dưới / đúng / ngay trên 10%, cộng dồn 24h, thiếu lịch sử) | AC-12, FR-7.17, 4.9.2 | ✅ ✅ |
| B1 | `test_b1_risk_levels_and_signatures` (R2 50%, R3 51%, tăng 20,01% → R3, R1, R4 hai người khác nhau) | AC-12, AC-14, FR-7.20 | ✅ ✅ |
| B1 | `test_b1_quiet_hours_in_the_account_timezone` (23:59 / 00:00 / 05:59 / 06:00) | AC-13, 4.9.5 | ✅ ✅ |
| B1 | `test_b1_min_hours_between_budget_edits` (23,99h / 24h / 24,01h; 29s → EDIT_GAP_30S) | AC-13 | ✅ ✅ |
| B1 | `test_b1_pause_and_activate_always_need_a_person` | Q-D5 A, AC-12 | ✅ ✅ |
| B1 | `test_b1_daily_caps_from_the_resolved_policy` (10 CR/ngày, 30% dịch chuyển/ngày) | FR-7.17 | ✅ ✅ |
| B1 | `test_b1_freshness_learning_cooldown_and_warmup` | FR-9.28, FR-7.26 | ✅ ✅ |
| B2 | `test_b2_two_crs_on_one_object_one_wins` | AC-15 | ✅ ✅ |
| B2 | `test_b2_same_idempotency_key_never_makes_a_second_cr` | AC-16 | ✅ ✅ |
| B2 | `test_b2_recommendation_job_key_written_once` | A6 | ✅ ✅ |
| B2 | `test_b2_concurrent_signatures_are_never_doubled` | AC-14 | ✅ ✅ |
| B2 | `test_b2_concurrent_breaker_demotion_writes_one_row` (×20) | D13 A3, FR-7.36 | ✅ ✅ |
| B2 | `test_b2_changed_precondition_is_a_conflict_without_a_meta_write` | AC-17 | ✅ ✅ |
| B3 | `test_b3_k0_row_blocks_every_stage_and_rollback` | AC-18, 4.9.8 | ✅ ✅ |
| B3 | `test_b3_k0_env_blocks_policy_and_executor` | AC-18 | ✅ ✅ |
| B3 | `test_b3_k0_is_not_reachable_through_the_api` | D13 `k0_not_via_api` | ✅ ✅ |
| B3 | `test_b3_executing_cr_stops_before_the_next_step` | AC-18 (latch saga) | ✅ ✅ |
| B3 | `test_b3_k1_k3_on_l2_hold_without_demotion_and_resume_reruns_policy` | Quyết định D13 | ✅ ✅ |
| B3 | `test_b3_k5_pin_blocks_agent_not_person` | AC-18 | ✅ ✅ |
| B4 | `test_b4_rollback_matches_the_snapshot_and_keeps_its_exemptions` (kèm C6 → PENDING_APPROVAL) | AC-19, FR-7.30 | ✅ ✅ |
| B4 | `test_b4_rollback_is_not_exempt_from_the_30s_gap_or_k0` | AC-19, AC-18 | ✅ ✅ |
| B4 | `test_b4_expired_draft_rollback_is_refused` | D10 | ✅ ✅ |
| B4 | `test_b4_two_bad_changes_after_72h_open_cb11_and_demote` | FR-7.36 (CB-11) | ✅ ✅ |
| B4 | `test_b4_rollback_pass_reads_past_400_closed_crs` | D13 A1 | ✅ ✅ |
| B4 | `test_b4_rollback_pass_skips_settled_rollbacks` | D14 A4 | ✅ ✅ |
| B5 | `test_b5_forged_body_and_query_fields_are_refused` | AC-24 | ✅ ✅ |
| B5 | `test_b5_injection_text_is_stored_as_text_only` | AC-24 | ✅ ✅ |
| B5 | `test_b5_forged_grant_is_dropped_and_the_cr_waits_for_a_person` | AC-24, D10 | ✅ ✅ |
| B5 | `test_b5_hmac_tampering_expiry_and_replay` (body / path / query / header, 61s so với 55s, phát lại) | AC-24, D13 | ✅ ✅ |
| B5 | `test_b5_signed_request_with_forged_fields_is_400` | AC-24 | ✅ ✅ |
| B6 | `test_b6_tenant_b_sees_and_changes_nothing_of_tenant_a` | AC-21 | ✅ ✅ |
| B6 | `test_b6_client_scope_and_portal` | AC-22 | ✅ ✅ |
| B6 | `test_b6_portal_pages_past_the_limit_without_internal_columns` (mới) | AC-22 | ✅ ✅ |
| B6 | `test_b6_roles_and_no_bypassrls` | AC-21 | ✅ ✅ |
| B6 | `test_b6_no_secret_in_any_answer_audit_or_outbox` | AC-23 | ✅ ✅ |

**Phát hiện khi viết bộ NFR-R.5:**

1. **Lỗi thật của D13, đã sửa.** `cr_api_views.list_crs` phân trang theo `(created_at, id)` nhưng với portal (`PORTAL_COLUMNS`) không SELECT hai cột này, nên sang trang 2 bị `KeyError`.
   - Sửa: SELECT thêm cột keyset; `_pick` vẫn chỉ trả các cột được yêu cầu, nên khách không thấy `created_at`.
   - Có test hồi quy `test_b6_portal_pages_past_the_limit_without_internal_columns`.
2. **Luật SHIFT_PCT (30%/ngày) không với tới được từ đường CR,** vì `build_policy_action` không bao giờ đặt `shift_pct`. Test kiểm luật này qua `evaluate_policy` với `budget_reallocate`. Đề xuất: khi có CR dịch chuyển ngân sách thật thì tính `shift_pct` ở máy chủ.
3. **`resume_held_crs` của D3 giữ CR ở ON_HOLD cả khi facts tốt** (dùng `simulate_policy`, đóng an toàn). Đường thật dùng `resume_held_crs_live` của executor; test B3 dùng hàm này.
4. **Không có bất biến nào bị vi phạm.** Không có test nào bị nới.

## 5. Phần B7 — test đầu-cuối Nest → Python → Postgres

### 5.1 Cách khởi động

File chính là `services/ptt-crm-api/src/meta-agent/meta-gd3.cr-api.e2e.spec.ts`. Dữ liệu seed nằm ở `tests/gd3_e2e_seed.py`, dạng CLI `prepare | direct | state | kills | cleanup`.

**`beforeAll`:**
- `prepare` tạo role `gd3_e2e_rls_app` (`LOGIN NOSUPERUSER NOBYPASSRLS`), policy tenant và người dùng giả (staff_users, tenant_role_assignments, staff_user_clients), cùng 7 CR chờ duyệt.
- Spawn `python -m ptt_meta.cr_api`:
  - Env tối thiểu: cờ GĐ3, `PTT_META_GD3_API_TEST_MODE=1`, `DATABASE_URL` = `PTT_META_TENANT_TEST_DATABASE_URL` = role ứng dụng trên DB tạm.
  - Khoá ký sinh ngẫu nhiên trong test, `HOST=127.0.0.1`, cổng trống, `PTT_META_CAMPAIGN_WRITE_STUB=1`.
  - Chờ `/health` trả lời.

**Phía Nest:**
- Dùng `TestingModule` với controller, `MetaGd3Service`, `MetaPrincipalService` và `StaffOnlyGuard` thật của GĐ3, Pool `pg` thật, HTTP thật qua supertest. Request ký HMAC thật, gửi tới tiến trình Python.
- Chỉ `StaffAuthService` và `PortalAuthService` là giả (token → user id giả).
- **Lý do không chạy `node dist/main`:** `main.ts` nghe `0.0.0.0` và khởi động mọi module của CRM (Redis, mail, lịch…), cần nhiều biến môi trường thật. Cách `TestingModule` theo mẫu `meta-studio.flask.spec.ts` chỉ dùng loopback và không đọc `.env`.

**`afterAll`:** đóng app, gửi `SIGTERM` (sau đó `SIGKILL` nếu cần) cho Python, trả lại env, `cleanup` xoá role và dữ liệu. Sau 2 lần chạy, `ps` không còn tiến trình `cr_api` hay jest, và role `gd3_e2e_rls_app` không còn trong `pg_roles`.

### 5.2 Lệnh và kết quả (2 lần, 8/8 mỗi lần)

```bash
cd services/ptt-crm-api && PTT_META_GD3_E2E_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55458/rnosai_e2e_test \
  PTT_META_GD3_E2E_PYTHON=/tmp/d10venv/bin/python npx jest src/meta-agent/meta-gd3.cr-api.e2e.spec.ts --runInBand
```

| Kiểm | Kết quả |
|---|---|
| Tiến trình Python từ chối lời gọi không ký, kể cả khi có header danh tính giả | ✅ 401 |
| (a) Cờ tắt | ✅ 404 `gd3_cr_disabled` / `gd3_approval_disabled`. Route portal trả `portal_summary_disabled`, vì Nest kiểm cờ portal trước cờ CR core. DB không đổi. |
| (b) Danh sách và chi tiết CR | ✅ Đúng tenant, không có token / `credential_ref` |
| (b) Duyệt R2, và R3 hai người | ✅ Kết quả qua Nest khớp từng trường với lời gọi `approve_change_request` trực tiếp trên CR song sinh: cùng mã lỗi, cùng trạng thái, cùng số chữ ký, cùng chuỗi `meta_policy_evaluations`. `X-Request-Id` được trả lại. Xem §5.3. |
| (b) Từ chối qua Nest | ✅ REJECTED; audit `gd3_api.cr.reject` có đúng `request_id`, actor do máy chủ xác định và tenant |
| (b) Bật/tắt K3 có lý do | ✅ Dòng `meta_kill_switches`, actor và `request_id` đều do máy chủ xác định. Thiếu lý do → `reason_required`. K0 → 403 `k0_not_via_api`. |
| (c) Tenant B đọc hoặc duyệt CR của A | ✅ 404, DB không đổi |
| (c) Body có actor / tenant_id giả | ✅ 400 `unknown_fields`. account_manager duyệt → 403 `role_forbidden`. |
| (d) Portal | ✅ Chỉ cột an toàn; khách B không thấy gì; tenant tắt `portal_summary_enabled` → 200 `ok:false portal_summary_not_enabled` |
| (d) Chỉ bật cờ portal | ✅ `metaGd3Imports()` = `[MetaGd3Module]`; route trả lời theo cờ riêng, không còn 404 do module không được nạp |

Khi không đặt biến môi trường, spec này skip (+8 skipped trong Jest đầy đủ).

### 5.3 Phát hiện: tiến trình `cr_api` thật chưa duyệt được CR nào

**Hiện tượng:**
- `build_deps` (chế độ test và cả production) không có nguồn facts phía máy chủ (`deps.facts = None`).
- Ngữ cảnh policy ở stage `approve` vì thế không có `caps` và `in_client_scope`, nên bước 3 của policy luôn ra `CAP FAIL` ("Thiếu quyền meta_agent_rec:decide").
- Kết quả: **mọi lần duyệt qua API đều trả 409 `approval_blocked_by_policy`**, không ghi chữ ký nào. Chỉ có một dòng `meta_policy_evaluations` `DENY(CAP);ON_HOLD`.
- Báo cáo D13 ghi "kiểm lại policy cho ra ON_HOLD". Thực tế là DENY ở bước quyền, nên lời duyệt không được ghi.

**Đánh giá:**
- Hệ thống vẫn đóng an toàn; không vi phạm bất biến nào.
- Nhưng đây là **điểm chặn cho chế độ khô qua UI/API**: từ chối, huỷ và kill switch hoạt động, còn duyệt thì không.
- Test B7 khẳng định đúng hành vi hiện tại và so khớp với lời gọi trực tiếp. Em **không tự thêm nguồn facts**, vì như vậy là thay đổi dữ liệu đầu vào của luật an toàn.

**Đề xuất cho đợt sau:** thêm nguồn facts phía máy chủ trong `build_deps`:
- `caps` lấy từ vai trò của người ký trên máy chủ (nhóm DECIDE → `meta_agent_rec:decide`).
- `in_client_scope` lấy từ phạm vi người ký so với `client_id` của CR.
- Tuổi dữ liệu lấy từ snapshot DB.
- Tuyệt đối không lấy từ body.

## 6. Phần C — UI-QA Playwright

**Cấu hình:**
- File: `services/{ops-web,portal-web}/playwright.gd3-d14.config.ts`.
- `workers: 1`. `GD3_FLAGS=on|off` chọn spec bật hoặc tắt. Cổng Ops 3311, portal 3312, chỉ dùng `127.0.0.1`.
- API giả hoàn toàn bằng `page.route`, mô phỏng NestJS: vai trò đọc từ token và trả `access.roles` như máy chủ thật.
- Không dùng token thật, không gọi mạng ra ngoài. Không commit trace, video hay `test-results/`.

**Lệnh** (chạy lần lượt; mỗi lệnh chạy 2 lần, tất cả đạt):

```bash
cd services/ops-web && PLAYWRIGHT_BROWSERS_PATH=$HOME/Library/Caches/ms-playwright npx playwright test -c playwright.gd3-d14.config.ts          # 17 passed ×2
cd services/ops-web && GD3_FLAGS=off PLAYWRIGHT_BROWSERS_PATH=… npx playwright test -c playwright.gd3-d14.config.ts                            # 4 passed ×2
cd services/portal-web && PLAYWRIGHT_BROWSERS_PATH=… npx playwright test -c playwright.gd3-d14.config.ts                                        # 3 passed ×2
cd services/portal-web && GD3_FLAGS=off PLAYWRIGHT_BROWSERS_PATH=… npx playwright test -c playwright.gd3-d14.config.ts                          # 1 passed ×2
```

**Màn hình × trạng thái × viewport.** Mọi ô đều đạt: console sạch (chỉ bỏ qua 403/404 có chủ đích), `scrollWidth ≤ 391` ở 390px, trình duyệt không gửi header danh tính (`x-tenant-id`, `x-actor`, `x-caps`, `x-gd3-*`), body không có `tenant_id`/`actor`/`roles`.

| Màn hình | Chính | Không quyền (403) | Chưa đăng nhập | Cờ GĐ3 tắt | Tenant tắt portal |
|---|---|---|---|---|---|
| Hàng duyệt, tab CR | 1440 + 390 | 1440 + 390 | → `/login?next=` (1440 + 390, chung một bộ ảnh) | placeholder cũ "Chưa có CR nào" | — |
| Chi tiết CR | 1440 + 390 | 1440 + 390 | → `/login` | (tab không dựng) | — |
| Policy & tự chủ | 1440 + 390 | 1440 + 390 | → `/login` | "Tính năng đang tắt" | — |
| An toàn GĐ3 | 1440 + 390 | 1440 + 390 | → `/login` | "Tính năng đang tắt" | — |
| Portal `/client/meta/agent-summary` | 1440 + 390 | (khách chỉ có phiên của mình) | → `/client/login` (1440 + 390) | Mục thay đổi không dựng, không gọi `/changes` | Mục ẩn hẳn |

**Kiểm thêm (không chụp ảnh):**
- Chi tiết CR: đếm ngược `execute_after` (dạng "còn N phút NN giây") và `undo_until`; banner C6; chỉ dẫn A5 sau 24h kèm nút Hoàn tác được làm nổi bật; nút Hoàn tác nhanh ẩn khi hết hạn.
- Kill switch hai bước: nút bị khoá tới khi gõ lại đúng mã và có lý do; body chỉ gồm `{level, reason, scope_id}`.
- Nút theo vai trò:
  - media_buyer: có "Bật K3", không có "Bật K1"/"Tắt K3", không thấy token/audit.
  - admin_tenant: có "Tắt K3" và "Đặt lại".
  - account_manager: không có nút bật nào.
- Máy chủ trả 404 `*_disabled` khi cờ trang đang bật: mỗi khối báo "Máy chủ chưa bật …", không có lỗi đỏ.
- Menu: mục GĐ3 hiện khi cờ bật và ẩn khi cờ tắt.
- Injection (B5/AC-24): chuỗi `<script>` và `<img onerror>` trong bình luận chữ ký hiển thị như chữ thường. Không sinh phần tử `script`/`img`, `window.__pwned` vẫn là undefined.

**Ảnh** trong `docs/qa/gd3-d14/` (32 PNG, tổng 2,7 MB, kèm `uiqa-results.json` và `uiqa-portal-results.json`):
- Ops: `d14-{approvals-cr,cr-detail,autonomy,safety}-{1440,390}.png`, `…-no-permission-{1440,390}.png`, `d14-{approvals-cr,autonomy,safety}-flag-off-{1440,390}.png`, `d14-not-logged-in-{1440,390}.png`.
- Portal: `d14-portal-{changes,tenant-off,not-logged-in,flag-off}-{1440,390}.png`.

**Lỗi Playwright tìm ra, đã sửa trong commit 3:**

1. **Portal: mục "Thay đổi đã thực hiện" không bao giờ hiện trên trình duyệt.** `portalChangesEnabled(env = process.env)` truyền cả `process.env`, mà Next chỉ thay giá trị khi viết đúng dạng `process.env.NEXT_PUBLIC_…`, nên trình duyệt nhận `{}`. Vitest chạy trên Node nên không bắt được. Sửa: đọc từng cờ bằng truy cập trực tiếp.
2. **Ops: 403 `role_forbidden` hiện "Không tải được dữ liệu. Kiểm tra kết nối rồi thử lại."** Sửa: thêm `role_forbidden` → "Vai trò của bạn không được xem mục này."; mọi 403 khác → "Bạn không có quyền xem mục này.". Thêm assertion trong `console.spec.ts`.
3. **Portal: bảng `ACTION` chỉ biết `budget_change` / `pause` / `resume` / `bid_change`,** trong khi CR thật dùng `increase_budget`, `decrease_budget`, `set_daily_budget`, `pause_adset`… (`change_requests.CHANGE_TYPE_BY_ACTION`). Hầu như mọi dòng hiện "Điều chỉnh". Sửa: thêm các mã thật; mã lạ vẫn hiện "Điều chỉnh". Thêm test Vitest.
4. Lỗi tsc ở helper Playwright portal mới (`node.remove()` trên kiểu `Node`), đã sửa. tsc portal-web về 0.

**Ghi nhận, không sửa (cần anh quyết):**
- **account_manager và media_buyer không vào được tab CR.** Trang Hàng duyệt chặn cả trang nếu người dùng không có quyền đề xuất GĐ2 (`meta_agent_rec:view`). Phía máy chủ GĐ3 vẫn cho các vai trò này xem, và media_buyer còn được duyệt.
- **Câu chữ cũ còn mâu thuẫn với L2:**
  - Thẻ tóm tắt Portal ghi "Mọi thay đổi trên quảng cáo đều do đội ngũ duyệt và làm; agent chỉ đề xuất."
  - Banner trên trang Hàng duyệt ghi "Agent chỉ đề xuất. Không có thay đổi nào được gửi lên Meta từ trang này."
  - Cả hai đúng ở GĐ2 nhưng mâu thuẫn với mục thay đổi khi L2 tự áp dụng.
- **Ops-Web hiện tiền chưa định dạng** (`5000000 → 6100000 VND`) ở bảng và chi tiết CR.

## 7. AC-29 (0 LLM)

- Đã thêm `recommendation_pg_store*.py` vào `PY_PATTERNS`, thêm `D14_MODULES` và `assertIn`.
- Test mới `test_d14_safety_and_e2e_test_code_reaches_no_llm`:
  - `llm_paths` lần theo import bắc cầu của `tests.test_meta_agent_gd3_safety` và `tests.gd3_e2e_seed` (kể cả các module test D10/D13/D14 mà chúng import) đều ra `[]`.
  - 6 file Playwright D14 không import LLM.
  - `meta-gd3.cr-api.e2e.spec.ts` nằm trong phần quét TS.
- Kết quả: `tests/test_meta_agent_gd3_d0_no_llm.py` 7 passed. Không có đường bắc cầu nào tới LLM.

## 8. C3 — test DB của D14, 2 lần, schema giống hệt

- Mỗi lần đều tạo lại `rnosai_{d13,d14,safety}_test` từ `rnosai_d3_tpl_test` rồi chạy `test_meta_agent_gd3_d13_db.py`, `test_meta_agent_gd3_d14_db.py` và `test_meta_agent_gd3_safety.py`.
- Lần 1: 61 passed. Lần 2: 61 passed.
- `pg_dump -s` của cả 3 DB sau test **giống hệt** template ở cả hai lần.
- Không có role nào ngoài `postgres` mang BYPASSRLS hoặc superuser.
- Không có file `.sql` gd3-d14 nào (có test kiểm).

## 9. C4 — so sánh tuần tự D13 (`1e983ba7`) với D14

Chạy lần lượt từng bộ, trên cùng Postgres tạm 127.0.0.1:55458. D14 là working tree trên `8d74ce5b` cộng thay đổi của commit 3. Số D13 là số thực tế của lần chạy này.

| Bộ | D13 | D14 | Ghi chú |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB (venv) | 7 failed / 930 passed / 1 skipped | 7 failed / 977 passed / 1 skipped | +47 test mới; cùng tập lỗi |
| pytest có DB (python3 hệ thống) | 7 / 898 / 33 | 7 / 945 / 33 | +47; cùng tập lỗi |
| pytest không DB | 2 / 759 / 177 | 2 / 798 / 185 | +39 passed, +8 skipped (test DB D14 khi thiếu biến); cùng tập lỗi |
| pytest `test_meta_studio*.py` | 49 passed | 49 passed | — |
| Token (venv) | 27 passed / 1 skipped | 27 / 1 | — |
| Token (python3) | 3 failed / 24 / 1 | 3 / 24 / 1 | cùng 3 lỗi có sẵn |
| GĐ2 autonomy/trust/backtest/shadow | 29 passed / 17 skipped | 29 / 17 | — |
| Jest ptt-crm-api (`--maxWorkers=4`, có DB) | 32 failed / 6322 passed / 10 skipped | 32 / 6323 / 18 | +1 (A3 portal-only); +8 skipped (B7 khi thiếu biến); cùng tập lỗi; không có "socket hang up" |
| Vitest ops-web | 9 failed / 1787 passed | 9 / 1789 | +2 (A5); cùng tập lỗi |
| Vitest portal-web (meta-changes, PortalMetaChanges) | 4 passed | 8 passed | +1 (mã hành động thật) +3 (A2) |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | portal-web từng ra 1 lỗi ở helper mới, đã sửa và chạy lại ra 0 |

- **Lỗi có sẵn:** giống hệt D13 (`audit_log`, `audit_stub`, `brand_kb` ×2, `gd2_c9` PDF, `sac`, `tenant_scope`; 3 test token khi chạy bằng python3). Danh sách được so bằng `diff` của tên test: không có lỗi mới.
- **Test cũ đã sửa:**
  - `tests/test_meta_agent_gd3_d13_review_d10.py`: cập nhật vì A4 (CR rollback đã settle không còn trong trang quét).
  - `meta-gd3.http.spec.ts`: cập nhật vì A3 (cờ portal nạp module), kèm thêm 1 test.
  - `console.spec.ts`: thêm assertion cho mã `role_forbidden` và cho 403 lạ.
  - `meta-changes.spec.ts`: thêm 1 test.

## 10. C5 — dọn dẹp

- Đã dừng Postgres tạm (`pg_ctl -D /tmp/pgd14 stop -m fast`) và xoá `/tmp/pgd14`.
- Đã xoá `services/{ops-web,portal-web}/test-results` và `playwright-report`.
- `ps` không còn tiến trình Nest, Python GĐ3 (`cr_api`), Next dev, Chromium, Playwright, jest hay postgres tạm nào.
- Script tạm chỉ chứa lệnh, không chứa khoá: `/tmp/gd3_d14_*.sh` và các log `/tmp/gd3_d14_*.log`. Log so sánh nằm trong store của agent.

## 11. Bảng kiểm Cổng G3 (G3-1..G3-7)

D14 chỉ nhắm mức "sẵn sàng cho chế độ khô" (`PTT_META_CAMPAIGN_WRITE_STUB=1`, mục 6.2 bước 1), và **chưa đạt trọn** mức này vì phát hiện ở §5.3.

| Cổng | Điều kiện | Bằng chứng trong repo | Trạng thái |
|---|---|---|---|
| G3-1 | Bộ test NFR-R.5 xanh | `tests/test_meta_agent_gd3_safety.py` (37 test, 6 nhóm, 4 lần xanh), B7 e2e, AC-29 | ✅ trên Postgres tạm với Meta giả. "Rollback trên ad account thử" mới làm trên fake (Q-D3 chọn B). |
| G3-2 | AC-18..AC-24 đạt ở chế độ đánh giá (v2.2) | Có test đơn vị và DB cho AC-18..24 | ⏳ Chưa có báo cáo chạy ở chế độ đánh giá |
| G3-3 | Checklist onboarding M15 (FR-15.6) cho ad account được bật | — | ⏳ Chưa làm |
| G3-4 | Đủ admin_tenant + approver trên tenant thật | Vai trò và RBAC đã có (D13) | ⏳ Việc vận hành |
| G3-5 | Token `ads_management` thật, đã mã hoá kèm `key_id` | Vault/gateway D7–D9, phân loại `scope_class` | ⏳ Chưa có token thật |
| G3-6 | Diễn tập K0/K3 và rollback trên ad account thử nội bộ | K0–K5 và rollback chỉ chạy trên fake/mock | ⏳ Chưa diễn tập |
| G3-7 | Phiếu ký mở cổng của anh Tuấn | — | ⏳ Chờ anh |

**Còn thiếu cho chế độ khô và cho pilot thật:**
- Nguồn facts phía máy chủ trong `cr_api.build_deps`. Thiếu nó thì không duyệt được CR qua API (§5.3).
- Nguồn fresh facts thật cho executor và resume, reader đọc lại Meta cho rollback (`reader_unavailable`), cổng ghi Meta thật.
- Deploy tiến trình Python GĐ3 với biến `PTT_META_GD3_API_*`, `GRANT EXECUTE ptt_meta_k0_active()` và `GRANT SELECT, INSERT ON meta_recommendations`.
- Chạy 1 worker vì nonce nằm trong RAM.
- Các mục G3-2..G3-7 ở bảng trên.
- GĐ3b (D11–D12: drafts, upload creative, A/B, audience, bandit) làm sau.

## 12. Câu hỏi và đề xuất cần anh duyệt

1. **Nguồn facts phía máy chủ cho `cr_api`** (§5.3): có làm ở đợt tới không, và có theo cách đề xuất không (caps theo vai trò máy chủ, phạm vi khách và tuổi dữ liệu từ DB)?
2. **Câu chữ Portal:**
   - Có duyệt câu cuối mục thay đổi (A2) không?
   - Có sửa thẻ tóm tắt "agent chỉ đề xuất" và banner Hàng duyệt cho đúng khi có L2 không?
   - Có duyệt các nhãn hành động mới ("Tăng ngân sách", "Giảm ngân sách", "Đổi ngân sách ngày", "Tạm dừng") không?
3. **Quyền `INSERT` (và `SELECT`) trên `meta_recommendations`** cho role ứng dụng khi deploy. Có nên chuyển bảng này sang policy RLS kiểu GĐ3 (luôn lọc) ở đợt migration sau không?
4. **Có commit 32 ảnh UI-QA (2,7 MB) không?** Commit 3 hiện có kèm ảnh; nếu anh không muốn thì em sẽ bỏ ra.
5. **account_manager / media_buyer có được vào tab CR không?** Hiện bị cổng đề xuất GĐ2 chặn.
6. Có định dạng tiền ở bảng và chi tiết CR của Ops-Web không?
7. SHIFT_PCT: có tính `shift_pct` ở máy chủ khi có CR dịch chuyển ngân sách không?

## 13. Xác nhận

- Không merge, không deploy, không đụng production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433). Mọi DB test chạy trên Postgres tạm 127.0.0.1:55458, tên DB có chữ "test".
- Mọi cờ GĐ3 (`PTT_META_AGENT_*` của GĐ3, `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED`, `PTT_META_AGENT_PORTAL_SUMMARY_ENABLED`, cờ portal phía UI) và `PTT_META_AGENT_KILL_K0` vẫn mặc định TẮT. Không thêm cờ mới. Cờ chỉ được bật trong env của test.
- Không gọi Meta, LLM hay Zalo thật; không gửi thông báo thật; không có kết nối mạng ra ngoài trong test.
- Không dùng khoá, token hay mật khẩu thật; không đọc `.env`. Khoá ký test sinh ngẫu nhiên trong tiến trình test.
- Không tạo role BYPASSRLS, không nới RLS, không tắt trigger append-only.
- Không sửa migration cũ, không thêm file `.sql`, không đổi schema (pg_dump giống hệt template).
- Snapshot D3 vẫn khớp từng byte khi cờ D5 tắt (các test D3/D5 nằm trong bộ pytest, cùng kết quả với D13).
- `meta_response.cr_edits` và `kill_switch_halt` không bao giờ bị ghi đè.
- `GET /api/v1/meta/budget-recommendations` và `fetch_budget_recommendations(store=None)` vẫn chỉ đọc (`test_get_path_still_writes_nothing`).
- Không nối worker, timer hay systemd. Không làm GĐ3b, shadow soak hay deploy.
- Không commit `html-templates*`, `.DS_Store`, `releases/`, `database.db`, PDF khách, `test-results/`, `playwright-report/` hay trace.
