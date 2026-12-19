# GĐ3a D8 — Xác minh sau ghi, theo dõi 24–72h, Rollback 1 chạm / Tự rollback, CB-11

Nhánh `feat/meta-agent-gd3-d8`, tách từ `feat/meta-agent-gd3-d7` (`891cb511`, đã xác nhận trùng `origin`). Draft PR base `feat/meta-agent-gd3-d7`.

| Commit | Nội dung |
|---|---|
| `b2636222` | Phần A: các điểm chốt sau review D7 + test |
| `3baa02c0` | Phần B: `ptt_meta/cr_verify.py` (verify, checkpoint, drift, CB-11) + test đơn vị |
| `89d8cefa` | Phần C: `ptt_meta/cr_rollback.py`, AC-29, test Postgres tạm, sửa 1 spec Jest, báo cáo này |

Không có migration mới, route mới hay cờ mới. Mọi cờ vẫn TẮT.

## 1. Quyết định đã chốt sau review D7

1. Anh đã duyệt D7 ([PR #74](https://github.com/sdadtuan/RNOSAI/pull/74), head `891cb511`) và toàn bộ đề xuất ở mục 5 của `docs/qa/gd3-d7/report.md`.
2. Q1: không ánh xạ `lifetime_budget` / `url_tags`, D8 không có migration.
3. Q2: chấp nhận cả hai dạng precondition. CR mới tạo từ recommendation lưu dạng `{field: value}`. Giá trị cũ của recommendation ngân sách là ngân sách hiện tại, không phải chi tiêu.
4. Q3: `conditions_clearly_worse` giữ `False`.
5. Q4: đóng lỗ hổng action do người gọi truyền ở bước duyệt một cách vô điều kiện, và sửa fixture D6.
6. Timer: workflow phải thuộc đúng tenant; nhận-và-bắn timer giữ nguyên tử.

## 2. Khảo sát A0

- **`monitoring.*` và `blackout.allow_rollback`** chưa có trong `policy_params` / `GD3_POLICY_DEFAULTS` / `meta_policies`. `meta_policy_live` miễn giờ cấm cho rollback vô điều kiện (dòng 335), không đọc `blackout.allow_rollback`. `write_lock.consecutive_worsening_changes = 2` và `write_lock.evaluation_hours = 72` đã có (MĐ). `write_lock.worsen_threshold_pct` và `write_lock.min_results` vẫn `null`.
- **Chỉ số bảo vệ**: bảng `daily_performance` có `tenant_id`, `client_id` và id ngoài của campaign / adset / ad, nên tách được theo đối tượng ở mức ngày. Không có số liệu theo giờ, nên các mốc 6h/24h chỉ dùng được số liệu ngày. D8 **không** đọc thẳng DB: chỉ số do một provider phía server tiêm vào (`metrics_provider`). Việc nối provider với `daily_performance` để lại cho đợt sau (đề xuất).
- **Ngân sách hiện tại cho recommendation**: nguồn đáng tin duy nhất tìm được là `meta_entity_snapshots.body->>'daily_budget'` (snapshot cấu trúc mới nhất theo `captured_at`, lọc `tenant_id`). Độ phủ chỉ gồm các campaign đã được đồng bộ cấu trúc. Campaign dùng ngân sách cấp adset (CBO tắt) hoặc lifetime budget không có `daily_budget`, nên ra `None`.
- **CR giữ khoá ở SUCCESS / PARTIAL trên D7**: SUCCESS / PARTIAL / MONITORING giữ `meta_cr_object_locks`, chỉ trạng thái kết thúc mới nhả khoá. Executor D7 không xử lý riêng CR `source='rollback'` (chỉ có priority protective ở gateway). Trên D7 không tạo được CR rollback cho cùng đối tượng vì `create_change_request` gặp `object_locked`, nên D8 có cơ chế chuyển khoá (mục 5.4). Không khảo sát dữ liệu production (bị cấm).

## 3. Phần A — các điểm chốt sau review D7 (commit `b2636222`)

### A1. Đóng vô điều kiện lỗ hổng ở bước duyệt (Q4)

`cr_approvals._policy_inputs` bỏ điều kiện `if not server.executor_enabled(environ)`. Bất kể cờ D7, action / ctx / params luôn được dựng phía server từ dòng CR đã khoá, các item và phần sửa nếu là "Sửa & Duyệt". Action và params người gọi truyền chỉ ghi vào `context_audit` (`caller_action_ignored`, `server_action`, `caller_params_ignored`). Chữ ký hàm giữ nguyên, điều kiện cờ của chính bước duyệt (CR core + D6 + D5 live) giữ nguyên. Hàm `_resolve_params` không còn dùng nên bị xoá.

Các test cũ đã sửa (chỉ sửa fixture, không nới khẳng định an toàn):

| Test | Lý do | Cách sửa |
|---|---|---|
| `tests/test_meta_agent_gd3_d6_approvals.py` hàm `pending()` (17 test dùng chung) | CR không có `currency`, nên policy phía server trả DENY(CURRENCY) | Thêm `currency="VND"`; thêm tham số tuỳ chọn `action`, `diff` |
| `test_recheck_raises_r2_to_r4` | Trước đây `ACT_R4` / `R4_PARAMS` chỉ đến từ người gọi, giờ bị bỏ qua | CR tự là hành động kích hoạt: `action="resume"`, item `PAUSED → ACTIVE`, `diff={"daily_budget": 1_000_000}`. Ngưỡng R4 đặt trong policy active của tenant (`store.policies.append(...)`) |
| `tests/test_meta_agent_gd3_d7_server_inputs.py::test_d7_flag_off_keeps_the_d6_caller_action` | Hành vi cũ (cờ D7 tắt thì dùng action người gọi) chính là lỗ hổng | Đổi tên thành `test_d7_flag_off_still_ignores_the_caller_action`. Test khẳng định policy thấy `budget_increase` 20% và audit ghi action / params người gọi bị bỏ |

Test mới (`test_meta_agent_gd3_d8_review_d7.py`): cờ D7 tắt, CR tăng ngân sách, người gọi truyền action giảm 5%, policy vẫn đánh giá là tăng. Trên Postgres tạm cũng có `test_caller_action_is_ignored_with_the_d7_flag_off`.

### A2. Nguồn recommendation ngân sách và precondition (Q2)

- `build_budget_recommendation`: `action.old = budget_value(current_daily_budget)`, không còn là `current_daily_spend_vnd`. Chi tiêu vẫn nằm trong `evidence.numbers`.
- Nguồn: `pg_rows.load_snapshot_daily_budget(conn, tenant, external_id)` đọc snapshot mới nhất trong tenant. `publish_budget_source(..., budget_lookup=...)` nhận hàm tra cứu. Không có nguồn đáng tin thì `old = None`, không thay bằng chi tiêu và không bịa số. `budget_value` chỉ nhận số nguyên dương.
- **Tác động cần anh duyệt**: khi `old = None`, `actionSummary` của ops-web hiển thị "Chưa chốt" (không sửa ops-web).
- **Fingerprint / idempotency**: `data_fingerprint` không đổi vì chỉ tính từ evidence. Riêng `idempotency_key` có chứa `action`, nên một recommendation sinh lại từ cùng dữ liệu sau D8 sẽ có key khác với bản đã lưu trước D8 (một bản mới, một lần). Không viết lại recommendation đã lưu.
- TS `recommendations.service.ts`: hàm mới `recommendationPrecondition(type, old)` lưu precondition dạng `{field: old}`, trong đó field là `CHANGE_TYPE_BY_ACTION[type]` (daily_budget / status / name). Không có old hoặc loại hành động lạ thì `null`. Chỉ áp dụng cho CR mới; `item_expected` của executor vẫn đọc được cả dạng vô hướng cũ.
- Test cũ đã sửa: `services/ptt-crm-api/src/meta-agent/recommendations.cr.spec.ts` (precondition giờ là `'{"daily_budget":100000}'` / `'{"status":"active"}'`). Ở commit 3 còn sửa thêm `services/ptt-crm-api/src/campaign-writes/change-requests.pg.spec.ts` (`precondition: 100` → `{ daily_budget: 100 }`). Spec này chỉ chạy khi có DB nên lúc làm Phần A không thấy; lần chạy Jest có DB đầu tiên của D8 đã bắt được nó (mục 7).
- Không sửa test GĐ2 nào vì không test nào đỏ.

### A3. Timer: tenant của workflow, nhận-và-bắn nguyên tử

- `schedule_timer_in_transaction`: workflow dạng `cr:<uuid>` phải là CR của tenant (đặt legacy RLS và lọc `tenant_id`). Không thuộc tenant thì `WorkflowNotFound` và không tạo timer. In-memory unit làm tương tự.
- Workflow id dạng khác vẫn giữ hợp đồng D0: được đặt timer trước khi workflow bắt đầu (các test D0 đang dựa vào điều này). Đây là đề xuất; nếu anh muốn kiểm cả `meta_workflow_state` thì cần sửa các test D0.
- Hàm mới `claim_due_timers_in_transaction`: `FOR UPDATE SKIP LOCKED` rồi đánh dấu fired trong cùng transaction. Protocol không đổi. Executor vẫn nhận-và-bắn trong cùng unit.

## 4. Phần B — xác minh sau ghi và theo dõi (`ptt_meta/cr_verify.py`)

### Tổ hợp cờ (đề xuất)
Verify cần `PTT_META_AGENT_CR_CORE_ENABLED`, `PTT_META_AGENT_EXECUTOR_ENABLED` và `PTT_META_AGENT_ROLLBACK_ENABLED` cùng bật. Thiếu cờ nào thì `VerifyDisabled` (`verify_disabled`) và không đổi gì. Không có cờ "verify" riêng.

### Readback và đối soát item unknown
`verify_after_write` chạy qua ba bước:

1. Transaction 1: khoá dòng CR và lập kế hoạch item.
2. Đọc Meta **ngoài transaction** qua `Reader` tiêm vào. Mặc định là `MockReader` đọc `MetaWriteMock.objects`; không có đường HTTP.
3. Transaction 2: khoá lại, kiểm trạng thái chưa đổi, rồi ghi kết quả.

| Kết quả đọc lại | Item applied | Item unknown |
|---|---|---|
| = giá trị đích | match | → applied |
| = giá trị cũ | drift (ghi không ăn) | → failed (không được áp dụng) |
| khác cả hai | drift | drift (giữ unknown) |
| đối tượng không còn | missing | missing |

- SUCCESS khớp → MONITORING, `verification_status='pending'`.
- Có drift → MONITORING + `degraded` (đề xuất).
- PARTIAL (unknown, kill switch hay lỗi một phần) → MONITORING, kết quả đối soát ghi vào `meta_response.verification.readback`. Không có SUCCESS từ PARTIAL, và không gửi lại item unknown.
- FAILED không verify.
- `executed_at` được đặt nếu chưa có.
- Kết quả ghi qua `merge_meta_response` dưới khoá `verification`; `cr_edits` / `kill_switch_halt` / `execution` được giữ.

### Checkpoint và timer
- Hằng số MĐ trong `cr_verify` (**đề xuất** thêm vào `GD3_POLICY_DEFAULTS` dưới `monitoring.*`, không vào `POLICY_DEFAULTS`):
  - cửa sổ: ngân sách 24h, tạm dừng 24h, xoay creative 72h, phân bổ 48h; hành động khác (activate / rename) mặc định 24h (đề xuất);
  - mốc (6, 24, 48, 72), chỉ lấy các mốc nằm trong cửa sổ;
  - CR của agent / playbook thêm mốc `write_lock.evaluation_hours` (72) cho CB-11;
  - CR rollback không có checkpoint (đề xuất).
- Mỗi mốc có một timer kind `verify_checkpoint` (đề xuất), khoá `timer:verify_checkpoint:<cr>:<h>`, tính từ `executed_at`.
- **Thay đổi tối thiểu ở executor**: lượt chạy executor chỉ nhận các kind của D7 (`due_timers_in_unit(..., kinds=TIMER_KINDS)`), lượt verify chỉ nhận `verify_checkpoint`. Postgres dùng `TENANT_DUE_TIMERS_OF_KINDS_SQL` (`kind = ANY`). Nếu không lọc, executor sẽ "bắn" mất timer checkpoint.
- `meta_change_verifications`: mỗi (tenant, cr, checkpoint_hours) một dòng (`ON CONFLICT DO NOTHING`); chạy lại thì trả dòng đã có (`replayed`). `metrics_before` là baseline, `metrics_after` lấy từ provider phía server.

### Bảng verdict (đề xuất, cột không có CHECK)

| verdict | Khi nào | Tự rollback | Tính CB-11 |
|---|---|---|---|
| `stable` | Đủ dữ liệu, không vượt ngưỡng tự rollback MĐ | không | False (đứt chuỗi) |
| `worsened` | Vượt ngưỡng MĐ của `AUTO_ROLLBACK_RULES` (CPA tăng 25%, kết quả/ngày giảm 40%, kết quả campaign giảm 30%, CTR giảm 20% với tối thiểu 5000 impressions, CPA nhóm tăng 15%) | ứng viên (mục 5.3) | theo `write_lock.*` |
| `insufficient_data` | Thiếu chỉ số / thiếu dữ liệu tối thiểu / không có luật cho loại hành động | không | None (bỏ qua) |
| `noisy` | Drift: giá trị hiện tại khác giá trị đã ghi (người sửa tay) | không, chỉ đề xuất | None (bỏ qua, không đứt chuỗi) |
| `readback_mismatch` | Đối tượng không còn | không | None |

Hết cửa sổ:
- Mốc cuối không có worsened → MONITORING → VERIFIED, nhả khoá. `verified` nếu mọi mốc `stable`; nếu còn `insufficient_data` / `noisy` thì vẫn VERIFIED và ghi `verified_note` trong `meta_response.verification` (đề xuất, chờ duyệt).
- Đang có rollback hoặc `rollback_suggested` → giữ MONITORING (câu hỏi Q-3).

### Drift
Mỗi checkpoint đều đọc lại. Thấy khác giá trị đã ghi thì `degraded` + `noisy`, không tự rollback, không tính CB-11 (FR-7.37, AC-30). Không thêm trạng thái DRIFT_DETECTED.

### CB-11
- Ở mốc 72h (`write_lock.evaluation_hours`), thay đổi của agent được đánh giá bằng `write_lock.worsen_threshold_pct` và `write_lock.min_results`. Một trong hai là `null` (như hiện tại) thì `worsened=None`, `reason=param_missing` và không kết luận.
- Chuỗi đếm (đề xuất) lưu ở `meta_response.verification.cb11` của từng CR, không thêm bảng hay cột. Khi đếm, đọc các CR agent cùng ad account, mới nhất trước, cùng loại hành động: `None` (noisy / thiếu tham số) bị bỏ qua và không đứt chuỗi, `False` làm đứt chuỗi.
- Đạt `write_lock.consecutive_worsening_changes` (2): nếu cờ breaker bật thì `evaluate_breaker` rồi `open_breaker("CB-11", scope ad_account)`; nếu cờ tắt thì chỉ ghi `breakers_disabled_would_open` + audit. Không tự đóng CB-11 (chỉ Admin).
- Test: hai lần worsened liên tiếp mở breaker; worsened rồi stable không mở; noisy không tính; thiếu tham số không kết luận.

## 5. Phần C — rollback (`ptt_meta/cr_rollback.py`)

### 5.1 Tạo yêu cầu rollback (`request_rollback`)
- Cờ: CR core + executor + rollback + **policy live D5** (CR rollback luôn phải qua policy; đề xuất). Thiếu cờ thì `rollback_disabled`.
- Chỉ áp dụng cho CR gốc ở MONITORING (SUCCESS / PARTIAL phải verify trước). Trạng thái khác thì `status_conflict`.
- CR rollback:
  - `source='rollback'`, `parent_cr_id` là CR gốc;
  - mỗi item applied được đảo: `old_value` = giá trị đã ghi, `new_value` = giá trị trước thay đổi; CR một item có `precondition={field: giá trị đã ghi}`;
  - `diff={field, rollback_of, trigger}`;
  - `idempotency_key = rollback:<parent>:<lần>` (đề xuất);
  - action đảo ngược: tăng ↔ giảm ngân sách, `pause_*` → `resume`, `resume` → `pause_<level>`.
- **AC-4**: CR rollback được tạo và chạy policy create-stage ngay trong lời gọi; số lần yêu cầu và thời điểm ghi vào `meta_response.rollback` của CR gốc. Gọi lại trả đúng CR đã có (`replayed`). Hai worker cùng yêu cầu chỉ ra một CR (đã test trên Postgres).
- **Quyền (đề xuất)**: người tạo CR gốc, người đã ký duyệt được tính, hoặc `admin_tenant` (đọc từ `tenant_role_assignments` như D6). Người khác nhận `rollback_forbidden`.
- CR rollback đi qua policy create-stage và duyệt D6 như CR thường, không bỏ qua bước nào. **Sàn rủi ro (đề xuất)**: nếu CR gốc do người duyệt và có mức rủi ro cao hơn thì CR rollback được nâng lên đúng mức đó, để cần người duyệt cùng cấp (test R4).

### 5.2 Quyền và duyệt
Rollback của thay đổi do người duyệt cần người duyệt cùng cấp (nhờ sàn rủi ro + D6). Rollback của thay đổi agent duyệt theo mức của hành động đảo ngược; tự động L2 thuộc D10, hiện vẫn cần duyệt L1.

### 5.3 Tự rollback (`auto_rollback`, FR-7.12)
- Chỉ tạo CR rollback khi: checkpoint `worsened`, đủ dữ liệu, không noisy, và CR gốc là agent / playbook **không có chữ ký duyệt nào được tính**.
- Thay đổi do người duyệt thì chỉ ghi `meta_response.verification.rollback_suggested` + `degraded`.
- Tối đa 1 lần tự rollback mỗi đối tượng trong 72h (MĐ `max_auto_rollbacks_per_object_hours`). Lần thứ hai thì chỉ đề xuất.
- Actor là `system:auto_rollback`. K0 bật thì CR rollback bị giữ theo hành vi hold hiện có, không gửi.

### 5.4 Khoá đối tượng
- Lúc tạo: `create_change_request(..., transfer_parent_locks=True)` chuyển khoá của CR gốc sang CR rollback **trong cùng transaction tạo CR** (`UPDATE meta_cr_object_locks SET cr_id = <rollback> WHERE tenant_id AND cr_id = <gốc> AND ...`), nên không có khe hở. Chỉ CR `source='rollback'` có `parent_cr_id` mới được chuyển; trường hợp khác báo `lock_transfer_invalid`.
- Lúc kết thúc:
  - CR rollback thành công (đọc lại khớp snapshot) → CR rollback VERIFIED và CR gốc MONITORING → ROLLED_BACK trong cùng transaction; cả hai nhả khoá (về 0).
  - CR rollback FAILED / CANCELLED / EXPIRED / REJECTED / REJECTED_BY_POLICY → `transition_in_unit` trả khoá về CR gốc nếu CR gốc còn MONITORING (dùng UPDATE, không có khe hở). Sau đó có thể yêu cầu rollback lần 2 với key `:2` (đã test).
  - CR rollback dừng ở DRAFT vì xung đột executor → giữ khoá, CR gốc nhận đề xuất (đề xuất).
- "Khoá đối tượng với agent sau rollback" (FR-7.12): chưa làm, để D10.

### 5.5 Điều kiện hợp lệ 4.8.4
`check_validity` chạy ngay trước khi gửi (trong `run_rollback_pass`) và lúc yêu cầu:
- Đối tượng không còn trên reader → `object_missing`.
- Giá trị hiện tại khác giá trị CR gốc đã ghi → `value_changed`.

Không hợp lệ:
- Lúc yêu cầu → không tạo CR, chỉ đề xuất (`not_valid`).
- Sau khi đã tạo CR rollback → `cancel_invalid_rollback` chuyển SCHEDULED / QUEUED / ON_HOLD → CANCELLED (đề xuất; không chọn ON_HOLD để khỏi giữ khoá vô thời hạn). Khoá về CR gốc; CR gốc giữ MONITORING + `degraded` + `rollback_suggested`.

Trần ngân sách hiện tại do policy của chính CR rollback kiểm. Executor D7 được dùng lại nguyên vẹn (SCHEDULED → QUEUED → EXECUTING → SUCCESS…), không có đường ghi riêng.

### 5.6 Ngoại lệ có kiểm soát (đã test từng điểm)
- **Được miễn**: `min_hours_between_edits` và giờ cấm (policy live D5 sẵn có khi `source='rollback'`).
- **Không được miễn**: luật 30s/đối tượng (CR rollback vào ON_HOLD rồi chờ `retry_at`; bước duyệt cũng giữ ON_HOLD nếu chưa đủ 30s kể từ lần sửa trước), quota và K0 (không gửi).
- `priority_for(source="rollback") = PRIORITY_PROTECTIVE`.

### 5.7 Kết quả rollback → trạng thái CR gốc

| CR rollback | CR gốc |
|---|---|
| SUCCESS / PARTIAL, đọc lại = snapshot trước thay đổi | MONITORING → ROLLED_BACK, `verification_status='rolled_back'`, nhả khoá |
| PARTIAL / unknown chưa khớp | Chưa kết luận; đối soát bằng đọc lại như B1 |
| FAILED / bị từ chối / hết hạn / huỷ | Giữ MONITORING, nhận lại khoá, ghi `rollback.result` + lý do |
| Không hợp lệ (bị sửa tiếp / mất đối tượng) | Giữ MONITORING + `degraded` + `rollback_suggested` |

- `undo_until` không được đặt (đề xuất: để D13/D14 khi có nút hoàn tác).
- Audit (`audit_stub.record_audit`, không token) ghi các bước verify, checkpoint, drift, yêu cầu rollback, kết quả rollback và CB-11.
- Không gửi thông báo.

## 6. AC-29 (0 LLM)
`tests/test_meta_agent_gd3_d0_no_llm.py` thêm `cr_verify*.py` và `cr_rollback*.py` vào `PY_PATTERNS`, `assertIn` từng mô-đun, `llm_paths == []`: 6 passed. Không có import LLM bắc cầu.

## 7. Lệnh đã chạy và kết quả

Mọi bộ chạy **lần lượt**, đĩa trống 15Gi trước khi chạy. Postgres tạm: `/opt/homebrew/opt/postgresql@16`, cổng 55455, data dir `/tmp/pgd8`, mọi DB đều có tên chứa "test". DB nền có 239/243 migration dự án (4 file lỗi giống D7), sau đó seed `docs/qa/gd3-d1/seed-old-crs.sql`, rồi D1 → D2 → D3.

Test mới của D8 (không DB): `test_meta_agent_gd3_d8_verify.py` 26, `test_meta_agent_gd3_d8_rollback.py` 19, `test_meta_agent_gd3_d8_review_d7.py` 12, `test_meta_agent_gd3_d8_db.py` 10 (skip khi không có `PTT_META_GD3_D8_TEST_DATABASE_URL`), tổng 67. `test_meta_agent_gd3_d8_db.py` có DB: 10 passed, chạy 2 lần liên tiếp đều xanh. Role `gd3_d8_rls_app` là LOGIN NOSUPERUSER NOBYPASSRLS.

### Bảng so sánh với D7 (số D7 thực tế ở lần chạy này)

| Bộ | D7 `891cb511` | D8 | Ghi chú |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` có DB | 7 failed / 663 passed / 1 skipped | 7 failed / 730 passed / 1 skipped | +67 test mới; danh sách test lỗi giống hệt |
| pytest `tests/test_meta_agent*.py` không DB | 2 failed / 562 passed / 107 skipped | 2 failed / 620 passed / 116 skipped | +58 passed, +9 skipped (test DB D8 / review_d7 trên Postgres); danh sách lỗi giống hệt |
| pytest `tests/test_meta_studio*.py` | 49 passed | 49 passed | |
| Jest ptt-crm-api `--maxWorkers=4` có DB | 28 suite / 32 test lỗi, 6304 đạt, 10 skip | 28 suite / 32 test lỗi, 6305 đạt, 10 skip | Danh sách test lỗi giống hệt (sau khi sửa spec dưới đây) |
| Vitest ops-web | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | Giống hệt |
| tsc `--noEmit` ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | Danh sách lỗi ptt-crm-api giống hệt |

Lần chạy Jest có DB đầu tiên của D8 có thêm 1 test lỗi: `change-requests.pg.spec.ts › recommendation accept with the flag ON drafts a CR...`. Nguyên nhân là test còn kỳ vọng `precondition: 100`, đúng là thay đổi đã duyệt ở Q2. Em đã sửa thành `{ daily_budget: 100 }`, chạy lại suite đó (14/14 passed) rồi chạy lại toàn bộ Jest D8: kết quả như trong bảng, danh sách lỗi trùng D7. Các file `tsbuildinfo` đã được khôi phục bằng `git checkout`.

### Dọn dẹp Postgres tạm
`pg_ctl -D /tmp/pgd8 -m fast -w stop` đã dừng server. `rm -rf /tmp/pgd8` đã xoá xong; cổng 55455 không còn tiến trình nghe. Các file log `/tmp/pgd8*.log` chỉ chứa log Postgres tạm.

## 8. Đề xuất và câu hỏi cần anh duyệt

1. **Verdict** `stable / worsened / insufficient_data / noisy / readback_mismatch` (cột không CHECK); timer kind `verify_checkpoint`; khoá `meta_response.verification` / `meta_response.rollback`.
2. **`monitoring.*` chưa có trong `policy_params`**: hiện dùng hằng số MĐ trong `cr_verify` (cửa sổ, mốc, `AUTO_ROLLBACK_RULES`, 72h). Đề xuất thêm vào `GD3_POLICY_DEFAULTS`, đồng thời thêm `blackout.allow_rollback` (hiện policy live miễn vô điều kiện).
3. **Hết cửa sổ mà vẫn `insufficient_data` / `noisy`**: hiện VERIFIED kèm `verified_note`. Hay anh muốn giữ `pending` / `degraded`? Rollback được *đề xuất* cho thay đổi người duyệt thì CR giữ MONITORING và giữ khoá cho tới khi người xử lý: có cần hạn chót không?
4. **Câu hỏi: tự rollback trong GĐ3a thực tế chỉ là đề xuất.** Mọi CR GĐ3a đều qua duyệt L1 nên đều có chữ ký, mà FR-7.12 coi "người duyệt" là không tự rollback. Tự rollback chỉ thực sự chạy khi có L2 tự động ở D10. Test dùng CR agent không chữ ký. Có nên coi chữ ký L1 của CR do agent đề xuất là "agent tự làm" không?
5. **Rollback thành đề xuất khi không hợp lệ**: CR rollback đã tạo bị CANCELLED (không ON_HOLD) và khoá về CR gốc.
6. **CR rollback dừng ở DRAFT do xung đột executor**: giữ khoá, CR gốc nhận đề xuất.
7. **CR rollback không có checkpoint**: VERIFIED ngay khi đọc lại khớp snapshot. **`undo_until`** chưa đặt.
8. **Quyền rollback 1 chạm**: người tạo, người đã duyệt (được tính), `admin_tenant`. **Sàn rủi ro**: CR rollback được nâng lên mức rủi ro của CR gốc khi CR gốc do người duyệt.
9. **Chuỗi CB-11** lưu ở `meta_response.verification.cb11`; noisy / thiếu tham số không tính và không đứt chuỗi. `write_lock.worsen_threshold_pct` / `min_results` vẫn `null` nên CB-11 hiện không bao giờ kết luận.
10. **Khoá đối tượng với agent sau rollback** (FR-7.12): để D10.
11. **Recommendation `old = null`**: ops-web hiển thị "Chưa chốt" khi không có snapshot ngân sách. `idempotency_key` của recommendation sinh lại sẽ đổi một lần.
12. **Timer cho workflow không phải `cr:`** vẫn được đặt trước khi workflow tồn tại (hợp đồng D0).
13. **Provider chỉ số**: chưa nối `daily_performance` (chỉ có số liệu ngày; mốc 6h không có số liệu riêng).

## 9. Xác nhận
- Không merge, không deploy, không đụng production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433). DB chỉ là Postgres tạm cổng 55455, tên DB có "test", và đã dọn.
- Mọi cờ `PTT_META_AGENT_*` / `NEXT_PUBLIC_PTT_META_AGENT_*` và `PTT_META_AGENT_KILL_K0` vẫn TẮT mặc định.
- Không gọi Meta API thật hay LLM thật: ghi qua `WriteQuotaGate` + `MetaWriteMock`, đọc lại qua `MetaWriteMock.objects` / reader giả. Không dùng `campaign_write.apply_daily_budget`. Không mở mạng trong test.
- Không tạo role BYPASSRLS, không nới RLS, không tắt trigger append-only.
- Không sửa migration D0–D3 / GĐ2, không có file SQL gd3-d8, không có migration mới. Không thêm route / controller, không sửa `ptt_temporal/*`, không nối vòng lặp vào ptt-worker.
- Snapshot D3 vẫn khớp từng byte khi cờ D5 TẮT (`tests/test_meta_agent_gd3_d4*` xanh).
- `meta_response` chỉ ghi qua merge; `cr_edits`, `kill_switch_halt`, `execution` không bao giờ bị ghi đè (có test).
- Không commit secret, `.env`, `database.db`, `html-templates*` hay PDF khách.
