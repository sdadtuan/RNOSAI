# GĐ3a D7: Executor tất định qua WriteQuotaGate + MetaWriteMock, timer Postgres, đóng 3 điểm review D6

Nhánh `feat/meta-agent-gd3-d7`, tạo từ `feat/meta-agent-gd3-d6` tại `7fc8c5a9`. Có 3 commit:

1. `e9a6b19c`, Phần A: server inputs, giờ server cho create/pre_execute, merge `meta_response`, đóng lỗ hổng action trong `cr_approvals`, timer Postgres, kèm test.
2. `3a123ffe`, Phần B: `ptt_meta/executor.py` và test đơn vị.
3. Phần C: AC-29, test Postgres tạm và báo cáo này.

Không có migration mới, không thêm route hay controller, không sửa `ptt_temporal/*`, không nối vòng chạy nền vào ptt-worker. Toàn bộ 16 cờ GĐ3 và `PTT_META_AGENT_KILL_K0` vẫn TẮT. Cờ mới `PTT_META_AGENT_EXECUTOR_ENABLED` mặc định cũng TẮT.

## 1. Quyết định đã chốt sau review D6

1. D6 (draft PR #73, head `7fc8c5a9`) đã được duyệt cùng cả 11 đề xuất. D7 giữ nguyên D6, không làm lại.
2. Q1: khi tenant không còn người duyệt hợp lệ và không có admin, báo AM phụ trách và chặn bật ghi. Việc gửi thông báo thuộc D13; D7 không gửi gì. Executor của D7 chỉ nhận CR đã qua luồng duyệt D6 (`SCHEDULED` trở đi), nên không có đường ghi nào bỏ qua `tenant_write_readiness`. Ghi chú cho D13: khi nối thông báo, giữ nguyên điều kiện này.
3. Q2: giữ hành vi D6 (người có chữ ký bị huỷ do Sửa & Duyệt không ký lại). Hướng chuẩn về sau là CR thay thế qua `parent_cr_id`. D7 không đổi.
4. Q3: dùng `server_policy_context` (giờ server + `account_timezone` của CR) cho cả stage create và pre_execute.
5. Q4: SLA duyệt giữ cố định (R2 4 giờ, R3/R4 24 giờ, `workflow_port.APPROVAL_SLA`).
6. Review D6 #1: action, params và context của policy được dựng phía server (mục 2.1).
7. Review D6 #2: executor chỉ MERGE vào `meta_response` (mục 2.4).
8. Review D6 #3: giờ server cho create và pre_execute (mục 2.3).

## 2. Phần A: nền thực thi phía server và timer Postgres

### 2.0 Khảo sát (A0)

- **CR do D2 tạo từ recommendation:**
  - `precondition` = `action.old`, là một giá trị vô hướng (ví dụ `100000` hoặc `'active'`).
  - `old_value` / `new_value` bọc dạng `{"value": ...}`.
  - `change_request_items.old_value` / `new_value` là giá trị thô. Với status là `'active'` / `'pause'`; executor chuẩn hoá thành `ACTIVE` / `PAUSED`.
  - Test D2 có dùng dạng dict `{"daily_budget": 100000}`.
- **Phân biệt trường cần ghi** (`cr_server_inputs.write_field`):
  1. Tra `FIELD_BY_ACTION` theo `campaign_write_requests.action`: `*_budget` → `daily_budget`; `set_lifetime_budget` / `lifetime_budget` → `lifetime_budget`; `pause_*` / `resume_*` / `activate*` / `status` → `status`; `rename` / `name` → `name`; `url_tags` → `url_tags`.
  2. Nếu không có, dùng `diff.field`.
  3. Không xác định được thì báo `write_field_unknown`.
- **Khoá context mà policy live đọc:**
  - Dữ liệu tươi do server cấp qua `fresh_facts`: `data_age_minutes`, `learning_status`, `hours_since_edit`, `seconds_since_edit`, `days_since_significant_edit`, `batches_this_week`, `days_since_last_scale_step`, `cr_count_today`, `shift_pct_today`, `budget_changes_24h`, `prior_pct_24h`, `caps`, `in_client_scope`, preflight…
  - Lấy từ CR: `tenant_id`, `client_id`, `source`, `ad_account_id`, `object_id`, `campaign_id`, `account_timezone`, `currency`.
  - Store do executor gắn: `kill_switch_store`, `breaker_store`, `write_gate`.
  - Bị loại kể cả khi nằm trong `fresh_facts` (`FORBIDDEN_FACT_KEYS`): `local_time`, `timezone`, `now`, `account_timezone`, và mọi khoá danh tính hoặc store.
- **Hai test cũ chờ `NotImplementedError`:** xem mục 2.5.

### 2.1 Dựng action / params / context phía server (review D6 #1)

Mô-đun mới `ptt_meta/cr_server_inputs.py`:

- **`build_policy_action(cr_row, items, *, edits=None)`**
  - `code` lấy từ `campaign_write_requests.action` qua bảng ánh xạ có sẵn. Với action chung (`set_daily_budget`, `daily_budget`), chiều tăng/giảm tính từ old/new đã lưu; old = new thì coi là tăng (đề xuất, an toàn hơn).
  - `pct` là trị tuyệt đối tính từ old/new (sau Sửa & Duyệt thì dùng giá trị đã sửa).
  - `currency` lấy từ cột `currency`; `playbook_code` từ diff; `daily_budget` (cho activate) từ diff; `rollback` khi `source = 'rollback'`.
  - Không nhận action từ người gọi.
- **`build_policy_context(cr_row, items, *, fresh_facts, stores, now, environ)`**
  - Danh tính lấy từ CR, giờ lấy qua `server_policy_context`, dữ liệu tươi lấy từ provider phía server.
  - Trả kèm audit `dropped_fact_keys` (các khoá giả đã bị bỏ).
- **`server_params`:** luôn là `unit.active_policies()` + `resolve_policy_params`. Params do người gọi truyền bị bỏ và ghi `caller_params_ignored` (đề xuất).
- **`conditions_clearly_worse`:** điểm cắm phía server, hiện luôn trả `False` vì spec chưa có quy tắc (câu hỏi số 3).
- **Đóng lỗ hổng approve:** `cr_approvals._policy_inputs` dùng action/ctx/params do server dựng khi cờ D7 BẬT, và ghi `caller_action_ignored` + `server_action` vào `context_audit`. Chữ ký `approve_change_request` / `edit_and_approve_change_request` giữ nguyên; chỉ thêm kwarg tuỳ chọn `stores`.
- **Khác biệt cần anh biết:** em đã thử đóng lỗ hổng vô điều kiện thì 19/31 test duyệt của D6 đỏ (2 failed + 17 errors).
  - Phần lớn là `DENY(CURRENCY)`, vì CR trong test D6 không có `currency`.
  - Số còn lại là test truyền `ACT_R4` lên CR giảm ngân sách.

  Theo prompt ("nếu làm test D6 đỏ thì DỪNG phần đó, không sửa test D6"), lỗ hổng chỉ được đóng khi cờ D7 BẬT. Khi cờ D7 TẮT, approve giữ nguyên D6. Test `test_d7_flag_off_keeps_the_d6_caller_action` khoá hành vi này. Đề xuất: khi bật D7 ở môi trường thật thì cờ D7 phải bật cùng D6.
- **Test bắt buộc** (`test_increase_cr_with_a_decrease_action_is_checked_as_an_increase`): CR tăng ngân sách, người gọi truyền action giảm 5%. Lúc duyệt, policy vẫn đánh giá là tăng. Ở pre_execute, executor không nhận action từ ngoài (`test_action_comes_from_the_cr` dùng spy).

### 2.2 Bảng ánh xạ không đổi

`lifetime_budget` / `url_tags` KHÔNG được thêm vào `CHANGE_TYPE_BY_ACTION`. Lý do: thêm vào sẽ đổi hành vi create và phá parity Python/TS, vì test hai phía đều khẳng định tập giá trị là {daily_budget, status, name}. Test executor tạo CR rồi gán `action` trên dòng đã lưu; executor đọc trường qua `FIELD_BY_ACTION` / `diff.field` (câu hỏi số 1).

### 2.3 Giờ server cho create và pre_execute (Q3, review D6 #3)

- **Create:** không đổi chữ ký hay hành vi của `run_policy_check`, nên test D5 truyền `local_time` vẫn xanh. Em thêm hàm bọc `run_policy_check_server(repo, *, tenant_id, cr_id, fresh_facts, stores, actor_id, environ, now)`. Hàm này cần cờ D7 và cờ CR core, dựng action/ctx/params phía server rồi gọi `run_policy_check` gốc.
- **Pre_execute và kiểm lại ON_HOLD:** luôn đi qua `build_policy_context`, tức `server_policy_context`.
- **Test:**
  - Người gọi khai `local_time "12:00"` lúc thật là 03:00 HCM: kết quả vẫn ON_HOLD.
  - Cùng một `now`: CR múi giờ HCM bị giữ, CR múi giờ Los Angeles thì không.
  - Biên giờ cấm: 05:59 → ON_HOLD, 06:00 → EXECUTING.

### 2.4 Merge `meta_response` (review D6 #2)

- **Helper duy nhất:**
  - `merge_cr_meta_response(cur, *, tenant_id, cr_id, patch)` chạy `UPDATE campaign_write_requests SET meta_response = COALESCE(meta_response,'{}'::jsonb) || patch WHERE tenant_id AND id`, sau `STRICT_LEGACY_RLS_SQL`.
  - Bản chung `merge_meta_response(unit, …)` dùng cho cả Postgres lẫn bộ nhớ.
- **Khoá được bảo vệ:** patch chứa `cr_edits` hoặc `kill_switch_halt` bị từ chối (`ValueError`); patch rỗng cũng bị từ chối.
- **Lọc bí mật:** `scrub` bỏ mọi khoá chứa token / secret / password / authorization / appsecret.
- **Khoá của executor:** mọi kết quả nằm dưới `meta_response.execution` (đề xuất). Các khoá con:
  - `cycle`, `owner`, `lease_until`;
  - `items.{object_id}`: `field`, `value`, `expected`, `meta_call_key`, `state`, `attempts`, `gateway_status`, `error`, `code`/`subcode`, `retry_at`, `before`/`after`, `replayed`, `verify_required`;
  - `hold`, `waiting`, `pilot`, `outcome`, `outcome_reason`, `verify_required`.
- **Test:**
  - CR R3: m1 duyệt, p1 Sửa & Duyệt, m2 duyệt, rồi chạy executor. `cr_edits` và `kill_switch_halt` còn nguyên; chữ ký đã huỷ không được tính (chữ ký được tính là m2 và p1).
  - Test DB làm lại điều này trên Postgres thật.

### 2.5 Timer bền vững trên Postgres

- **Hàm:** `PostgresWorkflowAdapter.schedule_timer` / `due_timers(limit, tenant_id=None, now=None)` / `fire_timer(timer_id, tenant_id=None)` / `cancel_timer(...)`.
  - Mỗi lời gọi chạy trong một `tenant_transaction`, lọc `tenant_id` trong SQL, không dùng BYPASSRLS.
  - Thiếu tenant thì báo `WorkflowError` trước khi mở kết nối, giống `claim`.
- **Biến thể chạy trên cursor của caller** (đề xuất): `schedule_timer_in_transaction`, `due_timers_in_transaction`, `set_timer_in_transaction`, `cancel_workflow_timers_in_transaction`. Nhờ vậy timer được ghi cùng transaction với bước chuyển trạng thái CR.
- **Ngữ nghĩa giống bản in-memory:**
  - Trùng (tenant, idempotency_key) trả về timer đã có (`ON CONFLICT DO NOTHING` + đọc lại).
  - Datetime naive, hoặc `deadline_at < run_at`, báo `ValueError` trước mọi SQL. Thời gian lưu theo UTC.
  - `due` lấy các timer `pending` có `run_at <= COALESCE(now, NOW())`, sắp theo `(run_at, id)`, dùng `FOR UPDATE SKIP LOCKED`.
  - fire/cancel chỉ đổi timer đang `pending`; gọi lại thì trả nguyên trạng.
  - id không phải UUID, hoặc không có trong tenant, báo `WorkflowNotFound` (đề xuất).
- **Tham số `now` của `due_timers`:** chỉ dùng cho test (đề xuất); mặc định vẫn là `NOW()` của DB. `DUE_TIMERS_SQL` của worker không đổi. `fire_timer` bản in-memory với id lạ vẫn báo `KeyError` như cũ.
- **Test cũ đã đổi kỳ vọng** (chỉ 2 test này):
  - `tests/test_meta_agent_gd3_d0_workflow_port.py`: đổi tên thành `test_timers_and_calls_need_a_tenant`. Trước đây test chờ `NotImplementedError`; nay due/fire/cancel thiếu tenant thì báo `WorkflowError`. Phần kiểm claim/current_state giữ nguyên.
  - `tests/test_meta_agent_gd3_d2_db.py`: `due_timers(limit=1)` thiếu tenant thì báo `WorkflowError`; có `tenant_id=TENANT_A` thì trả về danh sách.
- **`workflow_worker.run_worker_pass_per_tenant`:** không đổi.

### 2.6 Loại timer (đề xuất)

Khoá idempotency có dạng `timer:<kind>:<cr_id>:<mốc>`. Timer còn pending bị huỷ khi CR bị huỷ hoặc chuyển sang trạng thái kết thúc.

| kind | run_at | Khi đến hạn |
|---|---|---|
| `approval_sla` | hạn duyệt của D6 | `expire_overdue_approvals` của D6 |
| `execute_after` | `execute_after` của CR | đưa CR vào hàng chạy |
| `blackout_end` | 06:00 theo múi giờ CR | kiểm lại pre_execute (`resume_held_crs_live`) |
| `on_hold_expiry` | lúc vào ON_HOLD + 24h | EXPIRED, nhả khoá |
| `edit_gap_retry` | `retry_at` của gate | chạy tiếp item đang chờ |

`run_executor_pass` (chỉ khi cờ D7 bật; trong D7 chỉ test gọi) làm theo thứ tự: bắn timer đến hạn theo kind, kiểm lại các CR ON_HOLD, rồi chạy các CR SCHEDULED/QUEUED/EXECUTING.

## 3. Phần B: Executor (`ptt_meta/executor.py`)

### 3.1 Tổ hợp cờ và ranh giới transaction

- **Cờ bắt buộc:** `PTT_META_AGENT_CR_CORE_ENABLED`, `PTT_META_AGENT_EXECUTOR_ENABLED`, `PTT_META_AGENT_WRITE_GATEWAY_ENABLED`, `PTT_META_AGENT_POLICY_LIVE_ENABLED`.
  - Thiếu một cờ thì báo `ExecutorDisabled` (code `executor_disabled`, kèm `.missing`): không đổi trạng thái, `mock.calls` rỗng.
  - Huỷ CR chỉ cần cờ CR core + D7.
- **Cờ breaker/kill switch của D3/D4 TẮT:** các bước đó theo hành vi hiện có của policy/gateway. K0 env luôn chặn.
- **Gate:** chỉ nhận gate dựng trên `MetaWriteMock`. Gate có transport bị từ chối (`write_transport_not_allowed`).
- **Ranh giới transaction:** mỗi bước là một `repo.unit(tenant)` ngắn, khoá dòng CR bằng `SELECT … FOR UPDATE` (sau `STRICT_LEGACY_RLS_SQL` và lọc `tenant_id`). Không giữ transaction mở lúc gọi mock. Các bước:
  1. SCHEDULED → QUEUED (khoá `exec:<cr>:queued:<n>`).
  2. Claim: pre_execute + pilot, rồi QUEUED → EXECUTING (`exec:<cr>:executing:<n>`), ghi kế hoạch, `meta_call_key` và lease.
  3. Với mỗi item:
     - transaction đánh dấu `dispatching`;
     - gửi qua `gate.write` ngoài transaction;
     - transaction ghi kết quả item.
  4. Transaction kết thúc: chuyển trạng thái, đặt `executed_at` / `execution_error`, huỷ timer.
- **Tuần tự hoá theo ad account** (đề xuất): một `threading.Lock` trong tiến trình cho mỗi (tenant, ad_account) bao quanh lần gửi, cộng `pg_advisory_xact_lock(hashtextextended(...))` trong transaction claim/dispatch. Tuần tự hoá trọn vẹn giữa nhiều worker (hàng bền qua `meta_workflow_jobs`) để sau.
- **Lease:** 5 phút (`DEFAULT_LEASE`, đề xuất). Worker khác gặp lease còn hạn thì trả `busy`; lease hết hạn thì worker mới tiếp quản với cùng `meta_call_key`.

### 3.2 Lập lịch, pre_execute và trạng thái

| Tình huống | Chuyển trạng thái |
|---|---|
| SCHEDULED, `execute_after` ở tương lai | giữ SCHEDULED, `not_due`, timer `execute_after` |
| SCHEDULED đến hạn | SCHEDULED → QUEUED |
| pre_execute `["EXECUTING"]`, pilot cho qua | QUEUED → EXECUTING |
| pre_execute `["ON_HOLD"]` (DENY hoặc on_hold: kill switch, breaker, quota không đọc được, giờ cấm, E_STALE_DATA, K0…) | QUEUED → ON_HOLD, ghi `execution.hold`, timer `on_hold_expiry` (+ `blackout_end` nếu do giờ cấm) |
| Gate báo trước còn trong 30s/đối tượng (EDIT_GAP) | chờ `retry_at`, không ON_HOLD (đề xuất) |
| Cờ D5 tắt | `ExecutorDisabled` (fail-closed, không chạy mù) |

- Mọi lần pre_execute đều ghi `record_live_evaluation(..., stage="pre_execute", cr_id=...)`.
- pre_execute không gọi `attach_policy`, nên `policy_evaluation_id` trên CR vẫn là của lần duyệt (đề xuất).
- Rollback được miễn giờ cấm.

### 3.3 Cổng pilot (FR-8.6)

- Trước khi giành CR, executor gọi `campaign_write.campaign_write_allowed(client_id, external_campaign_id)`. Hàm cũ giữ nguyên, vẫn đọc `os.environ`; test đặt rồi khôi phục biến môi trường.
- Không được phép thì không gửi gì và CR chuyển QUEUED → ON_HOLD (đề xuất). Lý do (`pilot_mode_disabled` / `client_not_in_pilot` / `campaign_not_in_pilot`) được merge vào `meta_response.execution.pilot`.
- Mặc định stub và pilot đều TẮT, nên mặc định bị chặn.

### 3.4 Tiền điều kiện (E_CONFLICT, AC-9)

- **Giá trị kỳ vọng** (`item_expected`):
  - CR một item: dùng `precondition` của CR. Dạng dict thì lấy theo trường; dạng vô hướng thì dùng trực tiếp.
  - Không có precondition, hoặc CR nhiều item: dùng `old_value` của item.
- **Kiểm tra:** ngay trước khi gửi, đọc lại `mock.objects[object_id][field]`. Khác giá trị kỳ vọng thì báo `E_CONFLICT`: không gửi, item `failed`. Executor cũng truyền `expected`/`check_expected=True` để mock chặn được trường hợp tranh chấp giữa lúc đọc và lúc gửi.
- **Kết quả:** E_CONFLICT khi chưa có item nào áp dụng thì EXECUTING → DRAFT (khoá vẫn giữ). Nếu đã có item áp dụng thì PARTIAL (đề xuất). D7 không tự tạo diff mới và không tự chạy lại.
- **CR agent/playbook không có giá trị kỳ vọng nào:** báo `E_PRECONDITION_MISSING`, fail-closed về DRAFT (đề xuất).

### 3.5 WriteOutcome → trạng thái CR / item

| WriteOutcome | Item | CR |
|---|---|---|
| `sent` ok | `applied` | tiếp item sau; hết item → SUCCESS, đặt `executed_at` |
| `refused` E_EDIT_TOO_SOON / E_QUOTA_EXHAUSTED | `waiting` | giữ EXECUTING, nhả lease, timer `edit_gap_retry`; hết `max_attempts` → `E_DEAD_LETTER` |
| `dead_letter` | `failed` | FAILED nếu chưa item nào áp dụng, ngược lại PARTIAL |
| `refused` E_KILL_SWITCH / E_BREAKER_OPEN / E_KILL_K0 | item đó và các item sau `skipped` | FAILED nếu chưa gửi gì, PARTIAL nếu đã gửi một phần (đề xuất) |
| E_CONFLICT | `failed` | DRAFT nếu chưa gì áp dụng, ngược lại PARTIAL |
| E_META_VALIDATION / E_AUTH / E_NOT_FOUND / E_INVALID | `failed` | FAILED (+ `execution_error`, không có token), nhả khoá; PARTIAL nếu đã áp dụng một phần |
| `unknown` (timeout/5xx) | `unknown` | dừng item sau, PARTIAL + `verify_required = true`, không tự retry (đề xuất) |

- `executed_at` được đặt khi có ít nhất 1 item áp dụng.
- SUCCESS/PARTIAL giữ khoá; FAILED/CANCELLED/EXPIRED nhả khoá.
- Mỗi sự kiện thực thi ghi audit qua `audit_stub.record_audit`, không có token.
- Mock timeout với `applied=True` và `applied=False` cho cùng một cách xử lý. Lần chạy lại dùng cùng `meta_call_key`, nên mock trả replay và không ghi lần hai.

### 3.6 Saga và kill switch

Trước mỗi item (trừ item đầu), executor gọi `kill_switches.should_stop_before_next_step(..., cr_id=cr)`. `stop=True` thì không chạy các item sau (đánh dấu `skipped`) và CR thành PARTIAL nếu đã có item áp dụng, FAILED nếu chưa (đề xuất). Lệnh đang gửi luôn được hoàn tất. Test: CR 3 item, bật K0 sau item 1 → PARTIAL, item 2 và 3 không gửi.

### 3.7 Huỷ, ON_HOLD, hết hạn

- **`cancel_scheduled_change_request(..., actor_id, reason=None)`:**
  - Người được huỷ: người tạo hoặc `admin_tenant` (vai trò đọc từ `tenant_role_assignments`, như D6).
  - SCHEDULED / QUEUED / ON_HOLD → CANCELLED (khoá `exec:<cr>:cancelled`), nhả khoá, huỷ timer pending.
  - EXECUTING trở đi báo `status_conflict`.
- **`resume_held_crs_live`:**
  - ON_HOLD ≥ 24h (`HOLD_MAX_DURATION`) → EXPIRED, nhả khoá.
  - Dưới 24h: kiểm lại pre_execute (A1/A2) và cổng pilot. Qua thì ON_HOLD → SCHEDULED (đề xuất; lượt sau sẽ QUEUED → EXECUTING và pre_execute lại). Không qua thì giữ ON_HOLD.
  - `resume_held_crs` của D3 không sửa.

### 3.8 Idempotency theo `meta_call_key`

- **Định dạng:** `meta_call_key = cr:<cr_id>:<object_id>:<field>:<cycle>` (đề xuất).
- **Chạy lại CR đã kết thúc:** SUCCESS/PARTIAL/MONITORING và các trạng thái kết thúc (FAILED, CANCELLED, EXPIRED…) trả kết quả đã lưu (`replayed`) và không gửi lại. CR ở DRAFT (sau E_CONFLICT) trả trạng thái hiện có và cũng không gửi.
- **Worker chết giữa lúc gửi và lúc ghi kết quả:** lần chạy sau (sau khi lease hết hạn) gửi lại cùng key, mock trả replay và chỉ có một lần ghi.
- **Hai worker giành cùng một CR:** chỉ một bước QUEUED → EXECUTING được ghi (FOR UPDATE + CAS + khoá bước); worker còn lại trả `busy` hoặc kết quả đã lưu.
- **`meta_workflow_jobs`:** chưa dùng cho hàng ghi bền (đề xuất để D8/D9).

## 4. Phần C: AC-29, test, Postgres tạm, so sánh

### 4.1 AC-29

- Thêm `"cr_server_inputs*.py"` vào `PY_PATTERNS` (`executor*.py` vốn đã khớp).
- `assertIn` cho `ptt_meta.cr_server_inputs` và `ptt_meta.executor`, kèm `llm_paths(...) == []` cho cả hai.
- `tests/test_meta_agent_gd3_d0_no_llm.py`: 6 test đạt. Không mô-đun D7 nào kéo LLM qua import bắc cầu.

### 4.2 Test mới (72 test)

| File | Số test | Phạm vi |
|---|---|---|
| `tests/test_meta_agent_gd3_d7_server_inputs.py` | 20 | dựng action/context/params, đóng lỗ hổng approve, giờ server, merge |
| `tests/test_meta_agent_gd3_d7_timers.py` | 7 | timer Postgres với cursor giả, đối chiếu ngữ nghĩa in-memory |
| `tests/test_meta_agent_gd3_d7_executor.py` | 34 | cờ, 6 trường ghi, pre_execute, pilot, precondition, 30s/dead letter, saga, lỗi, idempotency, merge, huỷ/ON_HOLD/pass |
| `tests/test_meta_agent_gd3_d7_db.py` | 11 (1 chạy không cần DB) | timer, luồng đầy đủ, khoá theo trạng thái cuối, RLS, merge, hai worker, schema |

`tests/meta_agent_gd3_d7_support.py` là fixture dùng chung (InMemoryChangeRequestStore, MetaWriteMock, FakeClock).

### 4.3 Postgres tạm và lệnh đã chạy

- **Dựng DB:**
  - Postgres 16 tại `127.0.0.1:55452`, thư mục dữ liệu `/tmp/pgd7`, `initdb -A trust`.
  - Migration dự án: 239/243 file áp được (giống D6; 4 file còn lại là các file vốn không áp được ở D6).
  - Seed `docs/qa/gd3-d1/seed-old-crs.sql`, rồi D1 → D2 → D3.
  - Các DB `rnosai_*_test`: base, d1, d2_tpl, d3_tpl, d2…d7, pytest.
- **Test DB D7:** `PTT_META_GD3_D7_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55452/rnosai_d7_test python3 -m pytest tests/test_meta_agent_gd3_d7_db.py`. Chạy 2 lần liên tiếp, cả hai lần 11 passed.
- **Role ứng dụng:** `gd3_d7_rls_app` (LOGIN NOSUPERUSER NOBYPASSRLS); test khẳng định không có role BYPASSRLS nào ngoài superuser.
- **Dọn dẹp:** `pg_ctl stop` rồi `rm -rf /tmp/pgd7` đều xong; cổng 55452 không còn lắng nghe.

### 4.4 So sánh với D6

Chạy lần lượt từng bộ, không song song, trên worktree D6 (`7fc8c5a9`) và D7, cùng DB tạm. Trước khi chạy còn trống 15 GiB.

| Bộ | D6 (lần chạy này) | D7 | Ghi chú |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` có DB | 7 failed / 591 passed / 1 skipped | 7 failed / 663 passed / 1 skipped | +72 test mới; danh sách lỗi giống hệt |
| pytest `tests/test_meta_agent*.py` không DB | 2 failed / 500 passed / 97 skipped | 2 failed / 562 passed / 107 skipped | +62 đạt, +10 skip (test DB); danh sách lỗi giống hệt |
| pytest `tests/test_meta_studio*.py` | 49 passed | 49 passed | |
| Jest ptt-crm-api (`--maxWorkers=4`, có DB) | 28 suite / 32 test lỗi, 6304 đạt, 10 skip | như D6 | danh sách test lỗi giống hệt |
| Vitest ops-web | 6 file / 9 test lỗi, 1771 đạt | như D6 | danh sách file lỗi giống hệt |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | lỗi giống hệt |

- Hai lỗi pytest có sẵn từ trước:
  - `test_meta_agent_audit_stub … test_default_sink_is_null_and_does_not_log`;
  - `test_meta_agent_gd2_c9 … test_pdf_drops_phone_email_and_lead_name`.
- D7 không đổi file nào trong `services/`.
- `meta-insights.http.spec.ts` không lỗi "socket hang up" ở lần chạy này.

## 5. Đề xuất và câu hỏi cần anh duyệt

**Câu hỏi**

1. **lifetime_budget / url_tags và change_type.** `create_change_request` chưa tạo được CR cho hai trường này (`change_type_unknown`), và CHECK `change_type` chỉ có daily_budget/status/name. Em không sửa CHECK và không thêm ánh xạ, vì thêm sẽ đổi hành vi create và phá parity Python/TS. Anh muốn mở rộng CHECK bằng migration, hay ánh xạ `lifetime_budget → daily_budget` / `url_tags → name` cả hai phía?
2. **Định dạng precondition.** D2 lưu giá trị vô hướng (`action.old`), test D2 dùng dict. Em đọc được cả hai dạng; CR nhiều item thì dùng `old_value` của từng item. Có cần chuẩn hoá thành dict `{field: value}` không?
   - Riêng recommendation ngân sách của D2 đặt `old = current_daily_spend_vnd` (là chi tiêu, không phải ngân sách), nên executor sẽ báo E_CONFLICT với các CR đó. Đề xuất: sửa nguồn ở luồng tạo CR (D8+).
3. **"Điều kiện xấu hơn rõ rệt".** Spec chưa định nghĩa cách đo. `conditions_clearly_worse` hiện luôn trả False, nghĩa là chặn 24h sau EXPIRED vẫn áp dụng. Cần quy tắc được duyệt.
4. **Đóng lỗ hổng approve vô điều kiện.** Hiện lỗ hổng chỉ đóng khi cờ D7 bật, vì đóng vô điều kiện làm 19/31 test D6 đỏ. Anh có muốn ở D8 sửa dữ liệu test D6 (thêm `currency`, sửa `ACT_R4`) rồi đóng vô điều kiện không?

**Đề xuất (đều chờ duyệt)**

- Định dạng `meta_call_key` và các khoá dưới `meta_response.execution` (mục 2.4, 3.8).
- Kind và khoá timer (mục 2.6). `due_timers(now=...)` chỉ dùng cho test.
- EDIT_GAP_30S và E_QUOTA_EXHAUSTED: chờ `retry_at`, không ON_HOLD; quá `max_attempts` → `E_DEAD_LETTER`.
- Cổng pilot chặn: QUEUED → ON_HOLD kèm lý do.
- Kill switch, breaker hoặc saga dừng: chưa gửi gì → FAILED, đã gửi một phần → PARTIAL.
- `unknown`: PARTIAL + `verify_required`, dừng các item sau, không retry; D8 xác minh.
- E_CONFLICT sau khi đã áp dụng một phần: PARTIAL.
- Agent/playbook thiếu giá trị kỳ vọng: DRAFT với `E_PRECONDITION_MISSING`.
- ON_HOLD qua kiểm lại: → SCHEDULED.
- `executed_at` đặt khi có ít nhất 1 item áp dụng.
- pre_execute không gọi `attach_policy`.
- Lease 5 phút.
- Tuần tự hoá theo ad account bằng khoá trong tiến trình + advisory xact lock; hàng bền đa worker để sau.
- Chuẩn hoá status: `pause` → PAUSED, `active`/`resume` → ACTIVE.
- Action ngân sách chung có old = new thì coi là tăng.
- Params do người gọi truyền luôn bị bỏ; chỉ dùng `active_policies` + `resolve_policy_params`.
- Khi cờ gateway bật, create và approve cần `stores={"write_gate": gate}`; thiếu thì bước quota giữ CR (ON_HOLD), đúng hành vi D5.
- Quyền huỷ: người tạo hoặc `admin_tenant`.

## 6. Xác nhận

- Không merge, không deploy, không đụng production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433). DB chỉ là Postgres tạm ở cổng 55452, tên DB chứa "test".
- Mọi cờ GĐ3 (16 cờ + `PTT_META_AGENT_KILL_K0`) và cờ mới `PTT_META_AGENT_EXECUTOR_ENABLED` vẫn TẮT.
- Không gọi Meta thật, LLM thật hay Meta sandbox; chỉ dùng `WriteQuotaGate` + `MetaWriteMock`. Không dùng `campaign_write.apply_daily_budget`. AC-29: 0 LLM.
- Không tạo role BYPASSRLS, không nới RLS, không tắt hay né trigger append-only.
- Không sửa migration D0–D3, các file `.down.sql` hay migration GĐ2; không có file SQL `gd3-d7`; schema không đổi (test so snapshot).
- Không thêm route hay controller, không sửa `ptt_temporal/*`, không nối vòng chạy nền vào ptt-worker.
- Khi cờ D5 TẮT, `simulate_policy` vẫn khớp `tests/fixtures/gd3_d4_policy_snapshot_d3.json` từng byte, kể cả khi chỉ bật cờ D7. Khi cờ D7 TẮT, hành vi D2–D6 không đổi.
- `meta_response.cr_edits` và `kill_switch_halt` không bao giờ bị ghi đè: chỉ ghi qua merge, và helper từ chối patch chạm hai khoá này.
- Không in, log hay commit secret, token, `.env`, `database.db`, `html-templates*` hay PDF khách.
- D7 dừng tại đây; D8 (verify / MONITORING / rollback), D9, D10 và D13 chưa làm.
