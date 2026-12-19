# GĐ3a D2 — Core ChangeRequest, state machine, idempotency, khoá 1 CR/đối tượng, nối Recommendation → CR

Nhánh `feat/meta-agent-gd3-d2`, tách từ `feat/meta-agent-gd3-d1` (0cdd0674). Draft PR base `feat/meta-agent-gd3-d1`.
Không merge, không deploy, không chạy migration trên production. Mọi cờ GĐ3 vẫn TẮT.

Tóm tắt: D2 thêm một migration (bảng bước workflow, bảng khoá đối tượng, chặn TRUNCATE approvals, meta_call_key
không được rỗng), WorkflowPort theo tenant với adapter Postgres thật cho state và job, hàm worker chạy theo từng
tenant, lõi ChangeRequest ở cả Python và TypeScript. Khi bật cờ `PTT_META_AGENT_CR_CORE_ENABLED`, chấp nhận một
recommendation sẽ tạo thêm một CR ở trạng thái DRAFT trong cùng transaction. Khi cờ TẮT, hành vi và câu SQL giữ nguyên
100%. So với D1 không có lỗi test mới.

## Ba quyết định đã chốt sau review D1 và cách áp dụng

1. **K0 dùng cờ env `PTT_META_AGENT_KILL_K0`.** Hàm SECURITY DEFINER `ptt_meta_k0_active()` để D3; D2 không tạo hàm
   này. Test `test_catalog` kiểm trong catalog không có `ptt_meta_k0_active`, test tĩnh kiểm migration D2 không có
   `SECURITY DEFINER` và không có `BYPASSRLS`.
2. **Worker lặp theo tenant đang active.** Mỗi tenant một transaction:
   `BEGIN; set_config('app.tenant_id', tenant, true); REAP; CLAIM; DUE_TIMERS; COMMIT`. Không dùng BYPASSRLS.
   Code ở `ptt_meta/workflow_worker.py` (mục A4).
3. **Duyệt toàn bộ đề xuất D1**: unique idempotency_key theo tenant; CHECK decision, UNIQUE (tenant_id, cr_id,
   approver_id) và append-only trên `change_request_approvals`; một kill switch active mỗi phạm vi; unique breaker.
   Bảng `meta_workflow_steps` được thêm ở D2 (mục A1). Các ràng buộc D1 giữ nguyên, không sửa 3 file D1.

## Phần A

### A0. Khảo sát

- Lược đồ D1 trên DB tạm đúng như prompt mô tả: `campaign_write_requests` có 21 cột GĐ3 nullable, CHECK status gồm
  6 giá trị cũ cộng 18 trạng thái, `UNIQUE (tenant_id, id)`, unique một phần `idx_cwr_gd3_tenant_idempotency`, RLS kiểu
  B3. `change_request_approvals` có trigger `ptt_meta_cr_approvals_block` (UPDATE/DELETE) nhưng chưa chặn TRUNCATE.
- CHECK meta_call_key của D1 tên là `meta_workflow_jobs_check`
  (`CHECK (((NOT writes_meta) OR (meta_call_key IS NOT NULL)))`).
- `meta_workflow_jobs.workflow_id` là NOT NULL, trong khi `enqueue` của adapter vẫn khai báo `workflow_id` là tuỳ chọn
  (xem đề xuất 8).
- `tenants`: **không bật RLS** (relrowsecurity = false). Role ứng dụng chỉ cần `GRANT SELECT ON tenants`, nên vòng
  worker đọc được danh sách tenant active. Không đổi gì trên tenants.
- Recommendation (B0): `RecommendationsService.feedback` khoá dòng bằng `FOR UPDATE`, kiểm policy DENY, UPDATE status,
  INSERT feedback, rồi trả về `{ ok, status }`. `meta_recommendations` không lưu cấp đối tượng, `action` là JSONB có
  dạng `{old, new, children}`, `risk_level` nhận `chua_cau_hinh`/R2/R3/R4. Python `decide_feedback` chỉ chạy trong bộ
  nhớ, không có nơi nào gọi; D2 không nối vào nó.
- `withMetaTenantTransaction` chỉ gọi set_config khi `PTT_META_AGENT_TENANT_RLS_ENABLED` bật, vì vậy code D2 tự đặt
  `app.tenant_id` trước khi ghi bảng GĐ3.

### A1. Migration `docs/specs/2026-12-19-meta-agent-gd3-d2-cr-workflow.sql` và `.down.sql`

Version `gd3-d2-cr-workflow`, độ dài 18 (≤ 32). Đầu file kiểm 3 version D1, thiếu thì RAISE.

| Mục | Dòng | Nội dung |
|---|---|---|
| A1.1 `meta_workflow_steps` | 34–71 | Cột đúng như prompt; `UNIQUE (tenant_id, id)`, `UNIQUE (tenant_id, workflow_id, idempotency_key)`; index lịch sử; hàm `ptt_meta_workflow_steps_no_change()`; trigger chặn UPDATE/DELETE (theo dòng) và TRUNCATE (theo câu lệnh) |
| A1.4 `meta_cr_object_locks` | 74–84 | PK (tenant_id, object_level, object_id); CHECK object_level; FK ghép (tenant_id, cr_id) → campaign_write_requests ON DELETE CASCADE; index (tenant_id, cr_id) |
| RLS nghiêm cho 2 bảng mới | 86–102 | ENABLE + FORCE, policy `ptt_meta_tenant_<bảng>` theo `app.tenant_id` |
| A1.2 TRUNCATE approvals | 104–109 | `ptt_meta_cr_approvals_block_truncate` BEFORE TRUNCATE FOR EACH STATEMENT, dùng lại hàm D1 (`EXECUTE PROCEDURE` chạy được trên PG 16) |
| A1.3 meta_call_key | 111–136 | Nếu đã có thì bỏ qua (idempotent). Nếu có dòng vi phạm thì RAISE, không sửa dữ liệu. Bỏ CHECK cũ theo định nghĩa (không theo tên), thêm `meta_workflow_jobs_meta_call_key_check CHECK (NOT writes_meta OR (meta_call_key IS NOT NULL AND btrim(meta_call_key) <> ''))` |

Down chỉ gỡ đối tượng D2: 2 bảng, hàm steps, trigger truncate của approvals. Down trả CHECK về đúng dạng D1 dưới tên
`meta_workflow_jobs_check` rồi xoá dòng schema_migrations. Không đụng bảng/cột D1 hay GĐ0–GĐ2.

**Thiết kế bảng khoá (đề xuất).** Mỗi đối tượng Meta có tối đa một dòng khoá, nhờ PK (tenant_id, object_level,
object_id). Hai transaction cùng chèn khoá thì transaction sau phải chờ transaction trước. Nếu transaction trước
commit, `ON CONFLICT DO NOTHING` trả rỗng và code đọc ra CR đang giữ. Nếu transaction trước rollback, transaction sau
lấy được khoá. Cách này tránh được race mà một unique index trên `campaign_write_requests` không làm được, vì một CR
có nhiều mục, còn trạng thái "đang chạy" lại thay đổi theo thời gian. CR sang trạng thái kết thúc thì xoá khoá trong
cùng transaction. Xoá CR thì khoá bị xoá theo (CASCADE).

### A2. WorkflowPort theo tenant (`ptt_meta/workflow_port.py`)

- Protocol (dòng 168–230): `transition`, `current_state`, `history`, `claim`, `complete`, `fail` nhận keyword
  `tenant_id`. `transition` nhận thêm `actor_id`, `reason`. `start` nhận `detail`, ghi vào `metadata` của bước start.
  `WorkflowStep` có thêm `actor_id`, `reason`.
- In-memory (dòng 254–470): state được khoá theo `(tenant, workflow_id)`. Nếu `tenant_id=None`, `_tenant_of`
  (dòng 301) chỉ chấp nhận khi workflow_id thuộc đúng một tenant; workflow_id có ở nhiều tenant thì raise `WorkflowError`
  ("exists in N tenants; pass tenant_id"); không có thì `WorkflowNotFound`. `claim`, `complete`, `fail` lọc theo tenant
  khi được truyền tenant.
- Phát lại một bước (cùng key): `_replay` (dòng 111) trả về bước đã ghi nếu from/to khớp. Nếu khác thì raise
  `WorkflowIdempotencyConflict`.
- Test D0 `test_skeleton_refuses_until_d2` được đổi thành `test_timers_refuse_until_d7_and_calls_need_a_tenant`, vì
  adapter Postgres giờ đã có state/job. Timer vẫn NotImplementedError; gọi adapter Postgres mà không có tenant thì raise
  `WorkflowError`.

### A3. `PostgresWorkflowAdapter` (dòng 685–955)

- `PgWorkflowState(cur, tenant)` gồm `find_step`, `start`, `transition`, `current_state`, `history`, chạy trên một cursor
  đã đặt tenant, để repository CR dùng chung transaction.
- Transition gồm 4 bước: tìm bước theo key (nếu có thì phát lại); `UPDATE meta_workflow_state ... WHERE state = from`
  (CAS); nếu 0 dòng thì `WorkflowConflict` hoặc `WorkflowNotFound`; INSERT bước.
- `tenant_transaction(connect, tenant)` (dòng 791): connect, `set_config('app.tenant_id', …, true)`, rồi commit, hoặc
  rollback khi có lỗi.
- Adapter Postgres **luôn cần tenant_id**, vì dưới RLS nghiêm nó không thể tự tìm tenant của một workflow_id.
- Job: `enqueue` (khi trùng key thì đọc lại job cũ), `claim` = REAP rồi CLAIM, `complete`, `fail` (`failed`, hoặc
  `dead` khi hết lượt). Timer: `NotImplementedError("... D7")`.

### A4. Vòng worker (`ptt_meta/workflow_worker.py`)

`run_worker_pass_per_tenant(connect, worker_id, tenants=None, job_types=None, lease, timer_limit)`: lấy danh sách
tenant active (`ACTIVE_TENANTS_SQL`) hoặc dùng danh sách truyền vào. Với mỗi tenant: một transaction, REAP, CLAIM,
DUE_TIMERS. Lỗi ở một tenant chỉ rollback tenant đó và được ghi vào `errors`; các tenant khác vẫn chạy. Không nơi nào
gọi hàm này: không có vòng nền, không nối vào ptt-worker. Ghi chú: khoá dòng của DUE_TIMERS được nhả khi commit, việc
xử lý timer thuộc D7.

### A5. Ghi quyết định: xem mục đầu báo cáo.

**Test Phần A:** `tests/test_meta_agent_gd3_d2_workflow.py` (state theo tenant, phát lại, claim/complete/fail theo
tenant, worker với kết nối giả: thứ tự SET → REAP → CLAIM, ROLLBACK riêng tenant lỗi). Phần Postgres nằm trong
`tests/test_meta_agent_gd3_d2_db.py`.

## Phần B

### B1. State machine (`ptt_meta/change_requests.py` dòng 38–100, TS `campaign-writes/change-requests.ts`)

| Từ | Được sang |
|---|---|
| DRAFT | POLICY_CHECK |
| POLICY_CHECK | REJECTED_BY_POLICY, PENDING_APPROVAL, SCHEDULED |
| PENDING_APPROVAL | APPROVED, REJECTED, EXPIRED, CANCELLED |
| APPROVED | SCHEDULED |
| SCHEDULED | ON_HOLD, QUEUED, CANCELLED |
| ON_HOLD | SCHEDULED, QUEUED, CANCELLED, EXPIRED |
| QUEUED | EXECUTING, ON_HOLD, CANCELLED |
| EXECUTING | SUCCESS, PARTIAL, FAILED, DRAFT |
| SUCCESS / PARTIAL | MONITORING |
| MONITORING | VERIFIED, ROLLED_BACK |

- Trạng thái kết thúc (không có cạnh ra): REJECTED_BY_POLICY, REJECTED, EXPIRED, CANCELLED, FAILED, VERIFIED,
  ROLLED_BACK.
- **ACTIVE_STATES (đề xuất)** = 11 trạng thái còn lại, gồm cả SUCCESS, PARTIAL và MONITORING, để giữ khoá trong cửa sổ
  theo dõi 24–72h.
- `LEGACY_STATUS_MAP` đúng comment của D1, chỉ dùng để đọc/so sánh.
- `InvalidTransitionError` được raise trước mọi câu SQL.

### B2. `create_change_request` và `transition_change_request`

- Cờ TẮT thì raise `ChangeRequestCoreDisabled`, không ghi gì. Không gọi LLM, không gọi mạng; AC-29 quét file này.
- **Idempotency theo (tenant, key).** Fingerprint là sha256 của JSON chuẩn hoá (sort_keys, không khoảng trắng, giữ
  nguyên UTF-8) gồm client_id, source, action, các item đã sắp xếp (object_level, object_id, old, new),
  recommendation_id, parent_cr_id, precondition, diff. Fingerprint lưu ở `metadata.fingerprint` của bước start
  (`cr:start`), vì `change_request_items` không có cột object_level.
  - Cùng key, cùng fingerprint: trả CR cũ với `created=False`, không ghi thêm dòng hay bước nào.
  - Cùng key, khác fingerprint: `IdempotencyConflictError`.
  - Đua nhau INSERT: unique_violation trên `idx_cwr_gd3_tenant_idempotency` (bắt bằng SAVEPOINT), rồi đọc lại và áp
    quy tắc trên. Unique violation khác thì không nuốt.
  - Python và TS cho cùng một digest. Cả hai test cùng khẳng định
    `db33779b…b85875` cho cùng một input. Hạn chế đã biết: Python in `1.0`, JS in `1`.
- **Một transaction** gồm: dòng CR (status `DRAFT`, `channel='meta'`), items, kiểm dòng cũ, khoá (đã sắp xếp, bỏ trùng,
  gồm đối tượng ở header và mọi item), workflow start (`'cr:'+id`). Bất kỳ `ObjectLockedError` nào cũng rollback toàn
  bộ (test kiểm không còn dòng CR, item hay khoá nào).
- **Dòng cũ:** dòng `channel='meta'` có status `pending_approval`/`approved` trên cùng `external_campaign_id` sẽ chặn CR
  mới. Điều này áp dụng cho campaign ở header, campaign ở các item, và campaign cha nếu truyền `campaign_id`. Kiểm bằng
  SELECT trong cùng transaction; không tạo khoá cho dòng cũ.
- **Transition:** kiểm `ALLOWED_TRANSITIONS`; nếu key đã có thì phát lại (không ghi gì); nếu chưa thì cập nhật
  workflow state và ghi bước, CAS status trên `campaign_write_requests` (sai from thì `status_conflict`), và xoá khoá
  khi sang trạng thái kết thúc.
- **Ánh xạ change_type (đề xuất, không nới CHECK):** set_daily_budget, increase_budget, decrease_budget, daily_budget,
  budget → `daily_budget`; pause, resume, pause_campaign, pause_adset, pause_ad, status → `status`; rename, name →
  `name`. Action khác thì `change_type_unknown`, không đoán. Action thật được lưu ở cột `action`.
- **external_campaign_id:** cấp campaign thì lấy chính object_id; cấp khác thì lấy `campaign_id` (campaign cha) nếu có,
  không có thì lấy object_id.
- Audit `change_request.created`: TS ghi chuỗi audit trong cùng transaction khi `PTT_META_AGENT_AUDIT_LOG_ENABLED` bật
  (TẮT thì ghi vào sink stub). Python ghi sau commit qua `record_audit` (xem đề xuất 6).

### B3. TypeScript

- `campaign-writes.types.ts`: `ChangeRequestStatus` (18) và `CampaignWriteAnyStatus`. Kiểu `CampaignWriteRow.status`
  cũ giữ nguyên.
- `campaign-writes/change-requests.ts`: các bảng luật, `crCoreEnabled` (đọc cờ qua `agentFlagEnabled`),
  `canonicalJson`, `crFingerprint`.
- `campaign-writes/change-requests.repository.ts`: `createChangeRequestInTx`, `transitionChangeRequestInTx`,
  `findChangeRequestByKey`, `findObjectHolder` (chạy trong transaction của người gọi, đặt `app.tenant_id` trước) và
  class `ChangeRequestsRepository` (mỗi lệnh một transaction).
- `campaign-writes.repository.ts` cũ không đổi một dòng nào. Không có route mới, không đăng ký module mới.

### B4. `RecommendationsService.feedback`

- **Cờ TẮT:** code trả `{ ok: true, status }` ngay sau INSERT feedback, giống hệt trước D2. Test so đúng 6 câu SQL
  (BEGIN … COMMIT) với cờ chưa đặt, `0` và `false`. Không câu nào chạm bảng GĐ3 hay set_config. Các spec cũ
  `recommendations.service.spec.ts`, `.http.spec.ts` và `.pg.spec.ts` vẫn đạt.
- **Cờ BẬT, accept hoặc edit_accept:** trong cùng transaction, sau INSERT feedback, đọc lại recommendation rồi tạo CR
  DRAFT với các giá trị sau:
  - `source='human'`, `submitted_by` = user của phiên, `idempotency_key='rec:'+id`;
  - `risk_level` chỉ khi là R2/R3/R4 (`chua_cau_hinh` thành NULL);
  - một item với old/new lấy từ `action`; `precondition` = old; `diff` = action đã lưu; `action` của CR = `type` của
    recommendation.
  - Phản hồi có thêm `change_request_id` và `created`.
  - **edit_accept dùng action đã lưu**, vì body chưa có giá trị đã sửa (test kiểm giá trị trong body bị bỏ qua).
  - Bấm lại thì nhận 409 `not_pending`, không có CR thứ hai.
- **object_level (đề xuất):** suy theo `type`, rồi đến `playbook_code`:

  | type / playbook_code | Cấp |
  |---|---|
  | pause_adset, PB-02 | adset |
  | pause_ad, PB-03 | ad |
  | increase_budget, decrease_budget, budget, FR-6.1 | campaign |

  Không suy ra được (ví dụ PB-04 allocate_budget) thì không tạo CR, vẫn ghi `accepted_manual` và trả
  `change_request_skipped: 'object_level_unknown'`. Nếu có cấp nhưng action không có trong bảng change_type (ví dụ
  `pause_review`) thì trả `change_request_skipped: 'action_unknown'`.
- **Đối tượng đang bị khoá (đề xuất):** rollback toàn bộ (recommendation vẫn `chờ duyệt`, không có dòng feedback) và trả
  409 `{ error: 'object_locked', cr_id }`.
- reject và postpone: không đổi.

## Phần C — lệnh đã chạy và kết quả

Postgres 16 tạm ở `/tmp/pgd2`, cổng **55447** (initdb `-A trust`, chỉ nghe socket và localhost). Có các DB sau:

- `rnosai_d2_test`: migration hiện có 240/243 như D1, cộng 3 file D1, seed D1, D2;
- `rnosai_d1_test`: trạng thái sau D1, được nhân bản rồi down D2, sau đó dọn về đúng snapshot sau D1;
- `rnosai_d1_tpl_test`: template của `rnosai_d1_test`;
- `rnosai_d2_pytest_test`: DB rỗng cho các test cũ dùng `PTT_META_TENANT_TEST_DATABASE_URL`, dựng lại trước mỗi lần
  chạy.

Không trỏ tới production, không dùng cổng 5432/5433. Các bộ test chạy lần lượt; trước Jest đã kiểm dung lượng trống
(21–23 GiB).

1. **Test đơn vị Python** (`tests/test_meta_agent_gd3_d2_change_requests.py`, 29 test):
   - ma trận 18×18 đầy đủ; trạng thái kết thúc không có cạnh ra; mọi trạng thái đi tới được từ DRAFT;
   - cờ TẮT không ghi gì;
   - tạo CR gồm items, khoá, bước start, audit;
   - phát lại (đảo thứ tự item vẫn ra cùng CR); 6 kiểu khác nội dung đều bị `IdempotencyConflictError`; key theo tenant;
   - khoá ở **từng trạng thái trong 18**: ở trạng thái active thì CR thứ hai bị chặn, ở trạng thái kết thúc thì tạo
     được; CR nhiều mục bị chặn khi trùng một mục và rollback sạch; hai tenant không chặn nhau;
   - dòng cũ pending_approval/approved chặn CR mới (kể cả qua campaign cha), dòng cũ đã đóng thì không chặn;
   - transition: CAS, phát lại, key dùng cho bước khác bị chặn, stale from bị chặn, tenant khác không thấy CR,
     EXECUTING → DRAFT vẫn giữ khoá.
2. **Jest:**
   - `change-requests.spec.ts` (23): ma trận, tập trạng thái, kiểu, cờ, fingerprint khớp Python, thứ tự SQL (set_config
     đứng đầu), khoá sắp xếp, phát lại, xung đột, race unique_violation, khoá bị giữ, dòng cũ, transition, hàm tra
     cứu, commit/rollback;
   - `recommendations.cr.spec.ts` (7): cờ TẮT so đúng SQL; cờ BẬT accept; R2, adset, edit_accept; reject/postpone;
     bỏ qua khi không rõ cấp; 409 object_locked kèm ROLLBACK.
3. **AC-29:** thêm mẫu `change_request*.py`; TS quét thêm thư mục `campaign-writes` với mẫu `change-request`. Test khẳng
   định có `ptt_meta.change_requests`, `ptt_meta.workflow_worker`, `change-requests.ts` và
   `change-requests.repository.ts` trong tập quét. Vẫn xanh.
4. **Postgres tạm** (`tests/test_meta_agent_gd3_d2_db.py`, 20 test: 4 tĩnh luôn chạy, 16 chạy khi có
   `PTT_META_GD3_D2_TEST_DATABASE_URL`, tên DB phải chứa "test" và cổng phải khác 5432/5433):
   - `setUpClass` chạy down → up → up → down → up và chụp snapshot theo `docs/qa/gd3-d1/snapshot.sql`. Kết quả: down
     trả về đúng trạng thái trước; up lần hai không đổi gì; khác biệt duy nhất ngoài các dòng mới là CHECK
     `meta_workflow_jobs_check` cũ được thay. Ngoài ra, sau khi chạy hết test, lược đồ sau down D2 trùng khít (12.210
     dòng, bỏ dòng đếm row) với snapshot sau D1 chụp trước khi áp D2.
   - 6 dòng CR cũ giống từng byte (`row_to_json`) trước và sau chu kỳ.
   - Catalog: 2 bảng có RLS ENABLE + FORCE và đúng policy; 4 trigger; CHECK mới; FK CASCADE của bảng khoá; version; không
     có `ptt_meta_k0_active`.
   - UPDATE, DELETE, TRUNCATE `meta_workflow_steps` và TRUNCATE `change_request_approvals` đều bị chặn.
     `meta_call_key` `''`, `'   '` và NULL bị CheckViolation; `' call-1 '` được.
   - RLS bằng role `gd3_d2_rls_app` LOGIN NOSUPERUSER NOBYPASSRLS: tenant A không chèn được dòng tenant B; tenant B
     không thấy dòng của A; không đặt hoặc đặt rỗng `app.tenant_id` thì thấy 0 dòng.
   - Repository Python thật (chạy dưới role đó):
     - tạo CR nhiều mục, phát lại, xung đột; khoá bị giữ thì rollback toàn bộ;
     - nhả khoá khi CANCELLED, rồi tạo CR mới được; lịch sử 4 bước có actor;
     - hai tenant cùng key, cùng đối tượng; dòng cũ chặn CR, sau khi chuyển dòng cũ sang `withdrawn` thì hết chặn;
     - **hai kết nối đồng thời**: transaction A bị giữ trước COMMIT, B được xác nhận đang chờ lock qua
       `pg_stat_activity`. Kết quả: khác key cùng đối tượng thì B nhận ObjectLockedError; cùng key cùng nội dung thì B
       phát lại CR của A; cùng key khác nội dung thì IdempotencyConflictError.
   - `PostgresWorkflowAdapter`: state, bước và lịch sử theo tenant, phát lại, CAS, timer NotImplementedError; enqueue
     idempotent; vòng worker chỉ lấy job của từng tenant; vòng thứ hai không lấy lại; complete/fail đúng người giữ.
   - Jest `change-requests.pg.spec.ts` (3, cùng biến env): SQL thật của repository TS; hai create đồng thời thì đúng một
     thắng; `RecommendationsService.feedback` thật với cờ TẮT (không có CR) và BẬT (CR DRAFT `rec:<id>`, R2,
     precondition 100; bấm lại thì 409 `not_pending`; đối tượng bị khoá thì 409 `object_locked`, recommendation vẫn
     `chờ duyệt` và không có feedback).
   - Chạy lại hai lần liên tiếp đều xanh (dữ liệu mỗi lần dùng id và key mới, vì `meta_workflow_steps` chỉ cho phép
     thêm).

   ```
   PTT_META_GD3_D2_TEST_DATABASE_URL=postgresql://postgres@localhost:55447/rnosai_d2_test \
     python3 -m pytest tests/test_meta_agent_gd3_d2_db.py -v
   PTT_META_GD3_D2_TEST_DATABASE_URL=… npx jest src/campaign-writes/change-requests.pg.spec.ts
   ```

5. **So sánh với D1.** Cùng máy, chạy lần lượt trên worktree D1 (0cdd0674) và D2. "Có DB" nghĩa là đặt
   `PTT_META_TENANT_TEST_DATABASE_URL` (DB rỗng dựng mới), `PTT_META_GD3_D1_TEST_DATABASE_URL` (`rnosai_d1_test`) và,
   với D2, `PTT_META_GD3_D2_TEST_DATABASE_URL`.

| Bộ | D1 | D2 | Ghi chú |
|---|---|---|---|
| `pytest tests/test_meta_agent*.py` có DB | 7 failed / 307 passed / 1 skipped | 7 failed / 363 passed / 1 skipped | Danh sách 7 lỗi trùng khít (audit_log, audit_stub, brand_kb ×2, gd2_c9, sac, tenant_scope; có sẵn từ D0). +56 test mới |
| `pytest tests/test_meta_agent*.py` không DB | 2 failed / 266 passed / 47 skipped | 2 failed / 306 passed / 63 skipped | 2 lỗi trùng (audit_stub, gd2_c9). +40 chạy, +16 skip (test DB D2) |
| `pytest tests/test_meta_studio*.py` | 45 passed / 4 skipped | 45 passed / 4 skipped | D1 báo cáo 49 passed; lần chạy lại hôm nay trên chính worktree D1 cho 45/4 (môi trường), D2 giống hệt |
| Jest `services/ptt-crm-api` (`--maxWorkers=4`, có DB) | 28 suite / 32 test lỗi, 6259 đạt, 10 skip | 28 suite / 32 test lỗi, 6291 đạt, 10 skip | Tên từng test lỗi trùng khít. +33 test mới (23 + 7 + 3) |
| Vitest `services/ops-web` | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | Danh sách file lỗi trùng khít |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi | Nội dung lỗi trùng khít, không lỗi nào ở file D2 |
| `tsc --noEmit` ops-web / portal-web | 0 / 0 | 0 / 0 | |

Ghi chú Jest: lần chạy đầy đủ cuối cùng của D2, `meta-insights.http.spec.ts` lỗi một test vì "socket hang up" (29 suite /
33 test). Chạy riêng suite đó thì đạt 28/28; lần chạy đầy đủ trước đó của D2 cũng đạt. Đây là lỗi chập chờn đã biết từ
D1. Hai file `tsconfig.tsbuildinfo` bị tsc ghi đè đã được revert.

6. **Dừng Postgres tạm.** Đã dừng (`pg_ctl stop -m fast`); cổng 55447 không còn tiến trình nghe; `/tmp/pgd2` đã xoá.

## Đề xuất cần anh duyệt

1. Bảng khoá riêng `meta_cr_object_locks` (thiết kế ở A1) thay cho unique index trên `campaign_write_requests`.
2. ACTIVE_STATES gồm cả SUCCESS, PARTIAL và MONITORING (giữ khoá trong cửa sổ theo dõi).
3. Ánh xạ action → change_type (không nới CHECK), và cách lấy external_campaign_id như mục B2.
4. Bảng ánh xạ recommendation → object_level ở B4. PB-04 chưa có cấp nên bỏ qua; `pause_review` chưa có change_type.
5. Đối tượng bị khoá khi chấp nhận recommendation: rollback cả quyết định và trả 409 `object_locked` (thay vì vẫn ghi
   `accepted_manual` mà không có CR).
6. Audit `change_request.created` của Python ghi sau commit (sink B4 mở kết nối riêng). Đề xuất D6/D7 đưa vào cùng
   transaction như phía TS.
7. Fingerprint lưu ở `metadata` của bước start thay vì thêm cột mới. Hạn chế: số thực `1.0` ở Python và `1` ở JS cho
   fingerprint khác nhau; hiện các giá trị đều là số nguyên.
8. `PostgresWorkflowAdapter.enqueue` nên bắt buộc `workflow_id` (cột NOT NULL); D2 chưa đổi chữ ký để không phá D0.
9. Dòng cũ được kiểm bằng SELECT, không khoá. Một luồng GĐ2 tạo dòng `pending_approval` cùng lúc với CR mới vẫn có thể
   lọt. Đề xuất D6 thêm advisory lock theo campaign nếu luồng cũ còn chạy song song.
10. Khi `tenant_id=None`, WorkflowPort in-memory tự tìm tenant nếu workflow_id chỉ thuộc một tenant, còn adapter
    Postgres luôn đòi tenant.

## Xác nhận

- Không merge, không deploy, không đụng server hay DB production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433).
- Không sửa, amend hay force-push `feat/meta-agent-gd3-d1`, `feat/meta-agent-gd3-d0`, `main` hay các nhánh C0–C24.
  Không sửa 3 migration D1 và file down của chúng. Chỉ nhánh D2 (chưa push) được gộp fixup bằng rebase.
- Mọi cờ `PTT_META_AGENT_*` / `NEXT_PUBLIC_PTT_META_AGENT_*` và `PTT_META_AGENT_KILL_K0` vẫn mặc định TẮT; D2 không đổi
  catalog cờ hay file env nào.
- Không gọi MetaGateway write, không gọi Meta API thật, không gọi LLM thật. Không có route/API mới. Không bật worker
  thật trên ptt-worker.
- Không in, log hay commit secret, `.env`, `database.db`, `html-templates*`, PDF khách.
