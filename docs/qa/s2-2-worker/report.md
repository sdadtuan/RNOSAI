# S2-1b + S2-2: currency/timezone phía server, trạng thái stub dùng chung, worker GĐ3

Nhánh `feat/meta-agent-s2-2-worker`, tách từ `origin/main` tại `b6a6f88b`. Kết thúc ở Draft PR vào `main`: không merge, không deploy, không bật cờ trên server, không cài systemd.

## Bước 0

- Đã merge [PR #84](https://github.com/sdadtuan/RNOSAI/pull/84) (S2-1). Merge commit là `b6a6f88b`, cha `e2342ce2` + `026c8175`. Đã kiểm `git merge-base --is-ancestor 026c8175 origin/main`.
- Số dòng thực tế trên `b6a6f88b` khớp với prompt, chỉ lệch vài dòng:
  - `run_policy_check_server` ~370, `lock_cr_row` 306, `build_policy_action` 162 (currency 188–189);
  - `cr_api.cr_policy_check` 430–449, `meta_policy._step_money` 399–402;
  - `draft_campaigns.ACCOUNT_SQL` 188–195, `account_locale` 54–76;
  - executor `_run_items`: kiểm AC-9 ở 689–690, `_mock_of` ở 158–162;
  - `write_gateway`: `QuotaLedger` 254, `precheck_slot` 454–480, ghi POST ~616–620;
  - `workflow_worker.list_active_tenants` 40.
- Nest không bị sửa. `recommendations.service.ts` (`draftChangeRequest` 411–449) giữ nguyên.

## Thay đổi

```
deploy/systemd/ptt-meta-gd3-worker.service | 12 +    (mới, chỉ là file mẫu)
deploy/systemd/ptt-meta-gd3-worker.timer   | 13 +    (mới, chỉ là file mẫu)
ptt_meta/agent_flags.py                    | 11 +
ptt_meta/change_requests.py                |  2 +
ptt_meta/cr_api_runtime.py                 | 101 ++-
ptt_meta/cr_server_inputs.py               | 74 +
ptt_meta/executor.py                       | 28 +
ptt_meta/gd3_worker.py                     | 296 +   (mới)
.../meta-gd3.cr-api.e2e.spec.ts            | 15 +-   (14 thêm, 1 đổi: tiêu đề ca s1b)
tests/gd3_e2e_seed.py                      | 21 +-   (19 thêm, 2 đổi: tham số tuỳ chọn + docstring)
tests/test_meta_agent_s2_2_db.py           | 383 +   (mới)
tests/test_meta_agent_s2_2_worker.py       | 418 +   (mới)
```

Ngoài ra có báo cáo này. **Không có file `.sql` nào.** Không có migration, không đổi schema hay GRANT.

### Mục tiêu 1: S2-1b, currency/timezone của DRAFT lấy từ tài khoản quảng cáo

Hàm mới là `cr_server_inputs.fill_account_locale`, được gọi trong `run_policy_check_server` ngay sau `lock_cr_row` và `refuse_expired_rollback`, trong cùng transaction.

- Chỉ chạy khi cả ba điều kiện đúng:
  - CR đang ở DRAFT;
  - thiếu `currency` hoặc `account_timezone`;
  - có `client_id` và `external_account_id`.
- Đọc `client_channel_accounts` bằng `draft_campaigns.ACCOUNT_SQL` (không đọc cột token), có `legacy_rls`, lọc theo tenant + client, chỉ lấy tài khoản Meta đang active. Lỗi đọc thì rollback về savepoint và coi như không có tài khoản.
- Chuẩn hoá bằng `account_currency_code` / `account_timezone_name`.
- Chỉ ghi cột còn trống: `UPDATE ... WHERE tenant AND id AND status='DRAFT'`, và trong SQL cũng có `CASE` để không đè giá trị có sẵn. Repo memory cập nhật dòng trong store (`InMemoryChangeRequestStore.accounts` là trường mới). Policy đọc dòng đã điền.
- Fail closed: không có dòng tài khoản, không có tiền tệ, hoặc tiền tệ sai định dạng thì CR giữ nguyên trống, và policy vẫn `DENY(CURRENCY)`. Không đoán VND hay HCM.
- Áp dụng cho mọi đường gọi: route policy-check của cr_api lẫn worker.

### Mục tiêu 2: trạng thái stub dùng chung

**Executor (AC-9).** Chỉ khi `stub_runtime_enabled(environ)`, executor đọc giá trị hiện tại qua `TenantStubReader`, tức các lần ghi stub đã lưu trong DB của tenant, rồi nạp vào `MetaWriteMock` của tiến trình trước khi kiểm AC-9 và trước khi ghi.

- Có dữ liệu trong DB: dùng giá trị đó. Một gate mới vẫn phát hiện được giá trị đã đổi, và CR sẽ về DRAFT `E_CONFLICT`.
- Không có dữ liệu: giữ hành vi cũ. Đối tượng được seed bằng `expected`, nên lần ghi đầu vẫn chạy như trước.
- Lỗi đọc: fail closed. Không ghi gì, item dừng với `E_STUB_READ_FAILED` và CR chờ lượt sau.
- Cờ tắt: đường cũ giữ nguyên, không đọc DB. Test chặn `TenantStubReader.read` để chứng minh.

**Quota.** Khi có `repo`, `stub_write_gate(..., repo=...)` dùng `SharedQuotaLedger`. Cả cr_api (`runtime_deps`) và worker đều truyền `repo`.

- Tier vẫn là `limited`.
- Lỗi đọc thì cửa sổ coi như đã hết (`E_QUOTA_EXHAUSTED`).

### Nguồn đếm quota đã chọn: item stub đã áp dụng, không dùng `meta_api_calls`

- **Đã kiểm chứng trên DB test:** role ứng dụng chỉ có `SELECT` trên `meta_api_calls`. Đây là GRANT của D10 và seed E2E; S2 không được đổi GRANT. Test `test_meta_api_calls_is_not_writable_by_the_application_role` đặt `DATABASE_URL` là URL role app, ghi qua gate với `persist_calls=True`, rồi kiểm:
  - log `meta_api_calls write failed: InsufficientPrivilege`;
  - số dòng `meta_api_calls` không đổi.
- Vì vậy, quota đếm `WRITE_POINTS` (3) cho mỗi item có `state='applied'` trong `meta_response.execution.items`. Lọc theo tenant + `external_account_id`, có `legacy_rls`. Mốc thời gian là `finished_at`, hoặc `started_at` nếu CR còn đang chạy; cửa sổ 300 giây.
- **Lấy giá trị lớn hơn, không cộng** (khác chữ "cộng" trong prompt). Một lần ghi của chính tiến trình nằm ở cả hai nơi: `gate.write` tính điểm vào RAM, rồi executor ghi item là applied vào DB. Nếu cộng thì lần ghi đó bị đếm hai lần, và hai gate sẽ thấy hai mức khác nhau. Với cách lấy max, hai gate cùng tenant + tài khoản thấy cùng một mức (test memory + DB). Tenant khác thì không bị tính.
- Giới hạn còn lại: điểm đã ghi trong RAM nhưng chưa lưu vào DB (trong cùng một lượt) có thể bị đếm thiếu một lần ghi. Xem câu hỏi mở.

### Mục tiêu 3: worker `ptt_meta/gd3_worker.py`

- Lệnh chạy: `python -m ptt_meta.gd3_worker --once`. Cờ mới `PTT_META_AGENT_GD3_WORKER_ENABLED` mặc định 0, nằm ngoài `CATALOG`, nên vẫn chỉ có 16 cờ GĐ3.
- Worker cần cả cờ này lẫn `stub_runtime_enabled` (tức `PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED=1` và `PTT_META_CAMPAIGN_WRITE_STUB=1`). Thiếu một trong hai thì log `disabled` và thoát 0, không import psycopg2.
- Khoá: `pg_try_advisory_lock` ở mức session, trên connection riêng, giữ suốt lượt chạy. Không lấy được khoá thì log `locked` và thoát 0.
- Kiểm K0 ở ba chỗ: trước lượt, trước mỗi tenant, và trước mỗi bước.
- Duyệt tenant theo `list_active_tenants`. Lỗi của một tenant được ghi vào `errors` rồi chuyển sang tenant kế. Mã thoát là 1 nếu có tenant lỗi.
- Mỗi tenant dùng `gate = stub_write_gate(repo=...)` và `reader = TenantStubReader`, rồi chạy sáu bước theo thứ tự:
  1. policy check các DRAFT;
  2. `expire_overdue_approvals`;
  3. `resume_held_crs_live`;
  4. `run_executor_pass`;
  5. `run_verify_pass(reader)`;
  6. `expire_rollback_proposals`, sau đó `run_rollback_pass(gate, reader)`.
- Bước nào thiếu cờ thì bỏ qua và ghi log `step_skipped` kèm mã `*_disabled`.
- Mỗi lượt có `run_id`; audit `request_id` = `run_id` (dùng contextvar `audit_request`). Log là JSON, chỉ có event / run_id / tenant_id / step / count / mã lỗi; không có token hay PII.
- Gate của worker chỉ ghi `meta_api_calls` khi `DATABASE_URL` / `PTT_DATABASE_URL` được đặt tường minh. Lý do: `_persist` mở connection riêng và nếu thiếu biến này sẽ rơi về mặc định `127.0.0.1:5432`.
- Hai file mẫu `deploy/systemd/ptt-meta-gd3-worker.service` (Type=oneshot, `--once`) và `.timer` (30 giây) đều ghi "File only. Do not install". `ExecStart` vẫn là lệnh `echo`, giống mẫu hot-sync.

### Test

- `tests/test_meta_agent_s2_2_worker.py` (memory, 29 ca):
  - ma trận cờ, CLI khi tắt;
  - điền locale: có điền, không đè, không có tài khoản, tiền tệ sai, tenant/client/kênh/trạng thái khác;
  - executor đọc trạng thái stub, lỗi đọc thì không ghi, cờ tắt thì không đọc;
  - quota dùng chung (lấy max, fail closed);
  - vòng đời qua worker tới VERIFIED / ROLLED_BACK / EXPIRED (SLA và ON_HOLD quá 24 giờ);
  - K0 trước lượt và trước bước, khoá, tenant lỗi, bước bị bỏ qua, audit `request_id`.
- `tests/test_meta_agent_s2_2_db.py` (Postgres, role app NOBYPASSRLS, 19 ca):
  - phần locale, gồm tenant B không đọc được tài khoản của tenant A và không đè giá trị;
  - hai gate thấy cùng quota, tenant B tách riêng; gate mới thấy giá trị đã ghi;
  - `meta_api_calls` không ghi được bằng role app;
  - vòng đời: DRAFT từ đề xuất → worker → PENDING_APPROVAL → duyệt qua cr_api → worker → SUCCESS → MONITORING → các checkpoint (dịch `now`) → VERIFIED;
  - rollback qua cr_api → ROLLED_BACK; SLA → EXPIRED; ON_HOLD 24 giờ → EXPIRED;
  - hai worker cùng lúc thì một cái `locked` (advisory lock thật, hai connection);
  - K0 không ghi gì; tenant lỗi không chặn tenant khác; cờ tắt không đổi gì;
  - audit `request_id` = `run_id` trong `meta_agent_audit_log`;
  - `python -m ptt_meta.gd3_worker --once` chạy thật trên DB test: tắt cờ thì `disabled`, bật cờ thì `done`;
  - không có BYPASSRLS, schema không đổi, không có file `.sql` S2-2.
- E2E: đổi đúng ca (s1b) thành hai ca.
  - (s1b): tài khoản không có dòng nào → REJECTED_BY_POLICY `DENY(CURRENCY)`, CR vẫn không có currency/timezone.
  - (s1b-2): tài khoản có `currency` + `timezone_name` → PENDING_APPROVAL, DB lưu `VND` / `Asia/Ho_Chi_Minh`.
  - Seed chỉ thêm: tham số tuỳ chọn `locale` của `recommendation()` (chèn tài khoản giả của client A) và lệnh đọc `cr_locale`.

## Kết quả test

Postgres tạm `127.0.0.1:55480`. Mọi DB đều có chữ `test` và được dựng từ migration của repo. Mỗi bộ DB dùng một bản sao mới. Tất cả chạy **tuần tự**, mỗi bộ 2 lượt.

| Bộ | Lượt 1 | Lượt 2 |
|---|---|---|
| S2-2 memory `test_meta_agent_s2_2_worker.py` | 29 passed | 29 passed |
| S2-2 DB `test_meta_agent_s2_2_db.py` | 19 passed | 19 passed |
| S2-1 memory `test_meta_agent_s2_1_stub_wiring.py` | 23 passed | 23 passed |
| S2-1 DB `test_meta_agent_s2_1_db.py` | 13 passed | 13 passed |
| E2E `meta-gd3.cr-api.e2e.spec.ts` (22 cũ + 5 S2-1 + 1 mới) | 28/28 | 28/28 |
| NFR-R.5 `test_meta_agent_gd3_safety.py` | 37 passed | 37 passed |
| AC-29 `test_meta_agent_gd3_d0_no_llm.py` | 7 passed | 7 passed |
| Snapshot D3 (`-k snapshot`, 5 file) | 6 passed | 6 passed |
| `d13_api` / `d13_db` | 31 / 15 passed | 31 / 15 passed |
| `d8_*` (db, review_d7, rollback, verify) | 67 passed | 67 passed |
| Jest `recommendations.*` (kể cả `.pg.spec` có DB) | 64/64 | 64/64 |

Ở lượt 1, lần đầu tôi cho Jest `recommendations.pg.spec` chạy trên bản sao template migration và bị 11 lỗi `clients.code NOT NULL`. Spec này tự áp DDL C1/C4 nên cần một DB rỗng. Chạy lại trên DB rỗng thì được 64/64. Lượt 2 dùng DB rỗng ngay từ đầu.

### So với baseline `origin/main` (worktree tạm tách rời tại `b6a6f88b`, chạy tuần tự)

| Bộ | main | S2-2 | Danh sách lỗi |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB | 7 failed / 1126 passed | 7 failed / 1174 passed | giống hệt |
| pytest `test_meta_agent*.py` không DB | 2 failed / 927 passed | 2 failed / 957 passed | giống hệt |
| Jest (toàn bộ, 4 worker) | 32 failed / 6333 passed / 37 skipped | 32 failed / 6333 passed / 38 skipped | giống hệt |
| Vitest ops-web | 9 failed / 1793 passed | 9 failed / 1793 passed | giống hệt |
| portal test:unit | 103 passed | 103 passed | giống hệt |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | giống hệt |

- Các lỗi pytest đều có sẵn từ trước: audit_log, audit_stub, brand_kb ×2, gd2_c9 PDF, sac, tenant_scope. Khi không có DB, chỉ còn audit_stub và gd2_c9.
- Jest có thêm 1 ca skipped. Đó là ca E2E (s1b-2), tự skip khi không có DB E2E, giống các ca E2E khác.

## Xác nhận

- 0 file `.sql`, không migration, không đổi schema hay GRANT. Test DB kiểm schema trước/sau và kiểm `rolbypassrls = false`.
- 16 cờ GĐ3 và `PTT_META_AGENT_KILL_K0` giữ nguyên mặc định. Cờ mới `PTT_META_AGENT_GD3_WORKER_ENABLED` mặc định 0.
- Không có transport thật. Gate luôn dùng `MetaWriteMock`, và `executor._mock_of` vẫn chặn gate có transport.
- Không gọi Meta Graph API, LLM hay Zalo thật. Test Python mới dùng `block_outbound_network`. AC-29 xanh.
- Nest không bị sửa. Không cài systemd; hai file trong `deploy/systemd` chỉ là mẫu.
- Không đụng server hay DB production. Không đọc `.env`. Dữ liệu test đều giả và được đánh dấu FAKE.
- Test cũ không bị nới, xoá hay skip. Ngoại lệ duy nhất là ca E2E (s1b) theo đúng Mục tiêu 1.

## Câu hỏi mở

1. **Trạng thái còn nằm trong RAM của từng gate:** quy tắc 30 giây/đối tượng (`edit_stamps`) và `blocked_until` (rate limit). Hai tiến trình có thể cùng ghi một đối tượng trong vòng 30 giây. Có cần chia sẻ qua DB không? Nếu có thì cần thêm bảng hoặc GRANT, tức ngoài phạm vi S2.
2. **Quota lấy max thay vì cộng** (xem mục trên) có thể đếm thiếu điểm đang nằm trong RAM chưa lưu DB. Nếu muốn đếm chính xác bằng `meta_api_calls`, cần GRANT `INSERT` cho role app. Đây là thay đổi GRANT nên cần chủ dự án quyết.
3. **Verify không có metrics phía server.** `run_verify_pass` nhận `metrics=None`, nên checkpoint cuối ra `VERIFIED` với lý do `window_ended_without_full_data`. Có cần nguồn số liệu thật (daily_performance) trước khi bật không?
4. **Facts của worker** lấy từ role hiện tại của người tạo CR (`submitted_by`) và lấy chính client của CR làm phạm vi. Tuổi dữ liệu lấy từ snapshot mới nhất. Đề xuất đã qua kiểm phạm vi ở Nest khi tạo; cách này có chấp nhận được không?
5. **Phạm vi quét DRAFT** chỉ gồm DRAFT có `recommendation_id` và chưa có `policy_evaluation_id`, tức các CR Nest để "pending" khi cr_api không trả lời. Không đụng tới DRAFT của agent, của draft campaign, hay rollback bị trả về DRAFT sau conflict.
6. **Bước 2–3 chạy hai lần,** vì `run_executor_pass` cũng gọi chúng. Các hàm này idempotent nên an toàn. Executor có thể chạy CR rollback đã SCHEDULED trước bước rollback (bước 6). Khi đó AC-9 đọc giá trị từ DB thay cho `check_validity`, và test ROLLED_BACK vẫn xanh.
7. **Stub giả định đối tượng tồn tại** trong tài khoản của CR. Đối tượng chưa từng ghi được seed bằng `expected` của item; item không có `expected` thì được seed rỗng.
8. **Ghi chú triển khai:** nếu sau này bật worker, cần đặt `DATABASE_URL` tường minh. Nếu không, gate sẽ không ghi `meta_api_calls`, và đó là chủ ý.

## Rollback

- Tắt `PTT_META_AGENT_GD3_WORKER_ENABLED`, hoặc `PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED`. Mặc định cả hai đều tắt.
- Phần S2-1b (điền currency/timezone) chạy theo cờ của policy check hiện có. Muốn gỡ hẳn thì `git revert -m 1 <merge commit>`. Không có migration nên không cần bước DB nào.
