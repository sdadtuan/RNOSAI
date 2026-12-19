# GĐ3a D1 — sửa review D0 và schema ChangeRequest, kill switch, breaker, workflow

Nhánh `feat/meta-agent-gd3-d1`, tách từ `feat/meta-agent-gd3-d0` (3a76933c). D1 chỉ thêm schema và sửa code D0
chưa bật; không có code nào đọc bảng mới, không sửa route hay API, mọi cờ `PTT_META_AGENT_*`,
`NEXT_PUBLIC_PTT_META_AGENT_*` và `PTT_META_AGENT_KILL_K0` vẫn mặc định TẮT.

## Phần A — sửa theo review D0

| Mục | Sửa gì | File (dòng) |
|---|---|---|
| A1 | Ghi nguyên văn Q-D1..Q-D5 (bảng và giải thích, mặc định Q-D5: SLA R2 4h, R3 24h, R4 24h hai người; giờ yên lặng 00–06 theo múi giờ tài khoản; 24h giữa hai lần sửa; tối đa 10 CR tự động mỗi ngày; dịch ngân sách 30%/ngày; `pause_*` cần duyệt ở L2). Sửa mục "Lộ trình": D13 là API + audit + thông báo, D14 là ops-web + NFR-R.5 + UI-QA, M10 thuộc GĐ3b D11/D12. Cổng pilot vẫn để trống | `docs/qa/gd3-d0/baseline.md` (mục "Quyết định Q-D1..Q-D5" từ dòng 9, "Lộ trình" dòng 40, bảng đợt cờ dòng 46) |
| A2 | Đợt gắn hành vi của 16 cờ theo kế hoạch 6.1: CR_CORE D2, KILL_SWITCH D3, BREAKERS D4, WRITE_GATEWAY D4, POLICY_LIVE D5, CR_APPROVAL D6, EXECUTOR D7, ROLLBACK D8, TOKEN_ROTATION D9, L2_AUTO D10, L3_PLAYBOOKS D10, DRAFT_CAMPAIGNS D11, AUDIENCES D12, EXPERIMENTS D12, BANDIT D12, cờ trang NEXT_PUBLIC D14. Ngoài 5 điểm trong bảng sửa của prompt, EXPERIMENTS cũng đổi từ D11 sang D12 cho khớp kế hoạch 6.1 | `ptt_meta/agent_flags.py`, `services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts`, `docs/meta-agent-flags.md`; test `tests/test_meta_agent_gd3_d0_flags.py` kiểm toàn bộ bảng đợt |
| A3 | Mock ghi Meta: replay cùng `meta_call_key` nhưng nội dung khác trả `E_IDEMPOTENCY_CONFLICT`, không trả lại kết quả cũ. Dấu vân tay là JSON sắp khoá của ad_account_id, object_id, field, value, expected, check_expected. Docstring ghi thứ tự kiểm tra | `ptt_meta/meta_write_mock.py` (dòng 58, 101, 139, 168, 215) |
| A4 | WorkflowPort: khoá idempotency của step, job, timer theo tenant; cờ `writes_meta` thay cho việc đoán theo tiền tố `job_type` (writes_meta bắt buộc có `meta_call_key`); job hết lease ở lần thử cuối chuyển `dead` (`REAP_DEAD_JOBS_SQL`, chạy trước `CLAIM_JOB_SQL`); mọi thời điểm phải có múi giờ và được đổi về UTC; `deadline_at < run_at` hoặc `max_attempts < 1` bị từ chối; `TRANSITION_SQL` lọc thêm `tenant_id`, `ENQUEUE_JOB_SQL` ghi `writes_meta` | `ptt_meta/workflow_port.py` (dòng 107, 136, 175, 216–220, 295–324, 437, 461, 470) |
| A5 | Kiểm tĩnh AC-29: theo dõi mọi package nội bộ của repo (tự dò `*/__init__.py`), bắt `importlib.import_module`, `__import__` và bí danh của chúng | `tests/test_meta_agent_gd3_d0_no_llm.py` (dòng 38, 42, 80, 88, 162, 195) |

Test thêm cho Phần A: `tests/test_meta_agent_gd3_d1_review.py` (15 test) và 2 test mới trong
`test_meta_agent_gd3_d0_no_llm.py`. Một test D0 trong `test_meta_agent_gd3_d0_workflow_port.py` được sửa vì nó dựa
vào hành vi cũ (đoán ghi Meta theo tiền tố `meta_write`); nay dùng `writes_meta=True`.

## Phần B — migration

### B0 khảo sát

- 8 bảng `change_request_items`, `change_request_approvals`, `meta_change_verifications`, `meta_kill_switches`,
  `meta_circuit_breakers`, `meta_workflow_jobs`, `meta_workflow_state`, `meta_workflow_timers` chưa có trong
  `docs/specs`, `deploy/sql` hay mã API.
- Bảng đã có, không tạo lại: `meta_policies`/`meta_policy_evaluations` (gd2-policy), `meta_change_batches`,
  `meta_object_pins`, `meta_recommendations`, `meta_playbook_runs`, `meta_agent_audit_log`. Danh sách khớp prompt.
- `meta_recommendations`, `meta_playbook_runs`, `meta_policy_evaluations` đều có `id UUID` và `UNIQUE (tenant_id, id)`,
  nên cả `recommendation_id`, `playbook_run_id`, `policy_evaluation_id` đều nối được bằng FK ghép.
- `meta_policies.version` là INTEGER, nên `policy_version` là INTEGER.
- `campaign_write_requests`: CHECK status/change_type/channel không đặt tên (tên tự sinh
  `campaign_write_requests_status_check`); `tenant_id` do B3 thêm (NOT NULL), RLS kiểu B3 giữ nguyên.
- `schema_migrations.version` thực tế là VARCHAR(32) (file v2-leads tạo trước); 3 version D1 dài tối đa 20 ký tự.

### File

Chạy up theo thứ tự 1 → 2 → 3, down theo thứ tự 3 → 2 → 1.

| # | File | Version | Nội dung |
|---|---|---|---|
| 1 | `docs/specs/2026-12-19-meta-agent-gd3-cr-core.sql` (+ `.down.sql`) | `gd3-d1-cr-core` | Mở rộng `campaign_write_requests`; tạo `change_request_items`, `change_request_approvals`, `meta_change_verifications` |
| 2 | `docs/specs/2026-12-19-meta-agent-gd3-risk-controls.sql` (+ `.down.sql`) | `gd3-d1-risk-controls` | `meta_kill_switches`, `meta_circuit_breakers` |
| 3 | `docs/specs/2026-12-19-meta-agent-gd3-workflow.sql` (+ `.down.sql`) | `gd3-d1-workflow` | `meta_workflow_jobs`, `meta_workflow_state`, `meta_workflow_timers` |

Kết quả: 1 bảng mở rộng, 8 bảng mới, không có bảng M10.

### Quy ước chung (8 bảng mới)

`id UUID PRIMARY KEY DEFAULT gen_random_uuid()` (default cần cho `ENQUEUE_JOB_SQL` vốn không truyền id; thêm cho cả
8 bảng cho đồng nhất), `tenant_id UUID NOT NULL REFERENCES tenants (id)`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
`UNIQUE (tenant_id, id)`. RLS nghiêm: ENABLE + FORCE, policy `ptt_meta_tenant_<bảng>` với USING và WITH CHECK
`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`. DDL idempotent (IF NOT EXISTS, DROP POLICY IF
EXISTS, constraint thêm qua `DO $$` kiểm `pg_constraint`). Không seed, không ghi `meta_policies`, không đổi policy cũ.
Mỗi file kiểm bảng tiền đề và dừng với thông báo rõ nếu thiếu.

### 1. cr-core

- `campaign_write_requests` thêm 21 cột nullable: object_level VARCHAR(16), external_object_id VARCHAR(128),
  action VARCHAR(64), source VARCHAR(16), playbook_run_id UUID, recommendation_id UUID, risk_level VARCHAR(2),
  autonomy_level VARCHAR(2), policy_version INTEGER, policy_evaluation_id UUID, idempotency_key VARCHAR(255),
  precondition JSONB, diff JSONB, currency VARCHAR(3), account_timezone VARCHAR(64), execute_after, expires_at,
  undo_until (TIMESTAMPTZ), parent_cr_id UUID, verification_status VARCHAR(16), meta_response JSONB.
  Độ dài VARCHAR do spec không ghi.
- CHECK chỉ áp khi khác NULL: object_level, source, risk_level R0–R4, autonomy_level L0–L3, verification_status.
- CHECK status nhận 6 giá trị cũ cộng 18 trạng thái spec 3.8; default vẫn `'pending_approval'`; không đổi dữ liệu.
  Ánh xạ cũ → spec chỉ ghi trong comment. CHECK change_type giữ nguyên.
- `UNIQUE (tenant_id, id)` (tên `campaign_write_requests_tenant_id_id_key`) để làm đích FK ghép.
- FK ghép: `(tenant_id, recommendation_id)` → `meta_recommendations`, `(tenant_id, playbook_run_id)` →
  `meta_playbook_runs`, `(tenant_id, policy_evaluation_id)` → `meta_policy_evaluations`, `(tenant_id, parent_cr_id)` →
  `campaign_write_requests`.
- Index: unique một phần `(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL` (đề xuất); index thường
  `(tenant_id, object_level, external_object_id)`; không có unique "một CR đang chạy mỗi đối tượng".
- `change_request_items`: cr_id, object_id, old_value/new_value JSONB, status; FK ghép tới CR, ON DELETE CASCADE.
- `change_request_approvals`: cr_id, approver_id, role, decision, comment, decided_at; FK ghép tới CR (không cascade,
  để giữ dấu vết duyệt); CHECK decision IN ('approve','reject') (đề xuất); `UNIQUE (tenant_id, cr_id, approver_id)`
  (đề xuất); trigger `ptt_meta_cr_approvals_block` BEFORE UPDATE OR DELETE gọi `ptt_meta_cr_approvals_no_change()`
  (đề xuất, theo mẫu `ptt_meta_audit_log_block`).
- `meta_change_verifications`: cr_id, checkpoint_hours (> 0), metrics_before/after JSONB, verdict;
  `UNIQUE (tenant_id, cr_id, checkpoint_hours)`; FK ghép tới CR (không cascade).
- RLS của `campaign_write_requests` không đổi.

### 2. risk-controls

- `meta_kill_switches`: level K0–K5, scope_id, active (NOT NULL DEFAULT FALSE), reason, actor, activated_at,
  deactivated_at; unique một phần `(tenant_id, level, COALESCE(scope_id,'')) WHERE active` (đề xuất).
- `meta_circuit_breakers`: scope, scope_id, breaker_code CB-01..CB-11 (spec gọi cột là `type`), state
  closed/open/half_open (mặc định closed), opened_at, reason, meta JSONB, updated_at; unique
  `(tenant_id, scope, COALESCE(scope_id,''), breaker_code)` (đề xuất).

### 3. workflow

- `meta_workflow_jobs`: đúng các cột prompt; `UNIQUE (tenant_id, idempotency_key)`;
  `CHECK (NOT writes_meta OR meta_call_key IS NOT NULL)`; status pending/running/done/failed/dead; attempts >= 0,
  max_attempts >= 1; unique một phần `(tenant_id, meta_call_key)`; index `(status, run_at, id)` và
  `(tenant_id, status, run_at)`.
- `meta_workflow_state`: workflow_id, workflow_type, state, created_at, updated_at; `UNIQUE (tenant_id, workflow_id)`.
- `meta_workflow_timers`: workflow_id, kind, run_at, deadline_at, idempotency_key, status pending/fired/cancelled;
  `UNIQUE (tenant_id, idempotency_key)`; `CHECK (deadline_at >= run_at)`; index `(status, run_at, id)`.
- Tên cột khớp `REAP_DEAD_JOBS_SQL`, `CLAIM_JOB_SQL`, `ENQUEUE_JOB_SQL`, `TRANSITION_SQL`, `DUE_TIMERS_SQL`; không phải
  đổi tên trong SQL hợp đồng. Test chạy thật cả 5 câu SQL dưới role không bypass RLS.
- Không tạo bảng thứ 4 cho lịch sử bước.

### Down

- workflow và risk-controls: DROP 3/2 bảng của file, xoá đúng dòng `schema_migrations` của version đó.
- cr-core: nếu còn dòng `campaign_write_requests` mang trạng thái mới thì `RAISE EXCEPTION 'gd3-d1-cr-core down
  refused: …'` và không đổi gì. Nếu không, DROP 3 bảng con và hàm trigger, bỏ index/constraint/cột D1 đã thêm, trả CHECK
  status về đúng 6 giá trị cũ, xoá dòng `gd3-d1-cr-core`.
- Down không đụng bảng GĐ0–GĐ2, CRM, SEO và không xoá dòng `schema_migrations` khác.

## Phần C — kiểm tra trên Postgres tạm

Postgres 16 tạm ở `/tmp/pgd1`, cổng 55446, DB `rnosai_d1_test` (DB thứ hai `rnosai_d1_pytest_test` cho bộ pytest
hiện có). Không trỏ tới production, không dùng cổng 5432/5433.

Ghi chú: giữa chừng máy khởi động lại (khi chạy song song Jest, Vitest và 3 lần tsc), `/tmp` bị xoá sạch, gồm cả DB
tạm, kết quả baseline D0 cũ và các thư mục `/tmp/pgd0`, `/tmp/pgc24`. Toàn bộ Phần C và các bộ test bên dưới được chạy
lại từ đầu sau đó; số liệu dưới đây là của lần chạy lại.

1. **Migration hiện có.** Áp 243 file `docs/specs/*.sql` và `deploy/sql/*.sql` (bỏ `*.down.sql`, `*rollback*` và 3 file
   D1) theo thứ tự tên file, mỗi file một giao dịch với `ON_ERROR_STOP`, lặp nhiều vòng tới khi không tiến thêm, với
   `PGOPTIONS="-c app.default_tenant_id=…"` cho migration tenant B3. Kết quả 240/243.
   - Chỉ trên DB tạm: nới `schema_migrations.version` từ VARCHAR(32) lên VARCHAR(64), vì 7 file cũ ghi version dài hơn
     32 ký tự (lỗi có sẵn, không liên quan D1); sau đó 7 file này áp được.
   - 3 file không áp được, không liên quan D1: `2026-07-27-…-rnos25-orders-invoices.sql` (FK tới cột "id" không có),
     `2026-08-15-…-market-research-p20.sql` và `2026-08-16-…-market-research-p36.sql` (máy không có pgvector).
   - Có đủ C24 (`c24-studio-items`), 23 bảng SEO và các bảng tiền đề. Nạp `docs/qa/gd3-d1/seed-old-crs.sql`: 2 tenant,
     2 client, 6 CR mang đủ 6 trạng thái cũ.
2. **Áp D1.** 3 file chạy sạch; `schema_migrations` có `gd3-d1-cr-core`, `gd3-d1-risk-controls`, `gd3-d1-workflow`;
   6 dòng CR cũ giống hệt từng byte trước và sau (so cả created_at, updated_at), các cột mới đều NULL.
3. **Catalog.** Đủ 8 bảng; `relrowsecurity` và `relforcerowsecurity` đều true trên cả 8; mỗi bảng đúng một policy
   `ptt_meta_tenant_<bảng>`; `tenant_id` là uuid NOT NULL; đủ 4 FK ghép trên `campaign_write_requests`, 8 index có tên,
   trigger `ptt_meta_cr_approvals_block`.
4. **RLS** bằng role `gd3_d1_rls_app` LOGIN NOSUPERUSER NOBYPASSRLS, trên cả 8 bảng: với `app.tenant_id` = tenant A
   thì dòng của tenant B không SELECT được, UPDATE/DELETE ảnh hưởng 0 dòng, INSERT dòng tenant B bị lỗi RLS; INSERT dòng
   tenant A được. Đối chứng: đặt tenant B thì thấy dòng của B. Không đặt `app.tenant_id` hoặc đặt rỗng: SELECT 0 dòng,
   UPDATE 0 dòng, INSERT bị chặn.
5. **Ràng buộc** (đều đạt):
   - `meta_workflow_jobs`: writes_meta = true mà không có meta_call_key → lỗi; trùng (tenant, idempotency_key) → lỗi;
     cùng key ở tenant khác → được; trùng meta_call_key trong tenant → lỗi; status, attempts, max_attempts sai → lỗi.
   - Sai giá trị status, risk_level, object_level, source, autonomy_level, verification_status của CR, level K6,
     breaker_code CB-12, state sai → lỗi. 6 trạng thái cũ và 18 trạng thái spec đều chèn được; default vẫn
     `pending_approval`.
   - `campaign_write_requests`: trùng (tenant, idempotency_key) → lỗi; cùng key ở tenant khác → được.
   - `meta_workflow_timers`: deadline_at < run_at → lỗi. `meta_workflow_state`: trùng (tenant, workflow_id) → lỗi.
   - Kill switch: hai dòng active cùng phạm vi → lỗi (kể cả scope_id NULL); nhiều dòng không active → được.
   - `change_request_approvals`: UPDATE và DELETE bị trigger chặn (`change_request_approvals_append_only`); một người
     ký hai lần cùng CR → lỗi; decision ngoài approve/reject → lỗi.
   - FK ghép: cr_id của tenant khác trên 3 bảng con → lỗi; recommendation_id, playbook_run_id, policy_evaluation_id
     không tồn tại và parent_cr_id của tenant khác → lỗi. Xoá CR thì items bị xoá theo.
   - Down cr-core khi còn dòng mang trạng thái `DRAFT` → báo lỗi "down refused", không đổi gì.
   - Hợp đồng SQL của WorkflowPort chạy thật dưới role app: enqueue lặp lại không tạo dòng thứ hai, claim, reap
     chuyển `dead`, transition sai tenant ảnh hưởng 0 dòng, due timers.
6. **up → down → up.** Down 3 → 2 → 1 chạy sạch. Snapshot toàn schema (`docs/qa/gd3-d1/snapshot.sql`: bảng và cờ RLS,
   cột, constraint, index, policy, trigger, hàm, version migration, số dòng mọi bảng; 11.997 dòng) sau down giống hệt
   trước D1. Up lại, rồi up lần hai liên tiếp: snapshot giống hệt lần up đầu (idempotent). So với trước D1, up chỉ thay
   đúng CHECK status của `campaign_write_requests` và số dòng `schema_migrations`; còn lại là 215 dòng thêm mới.
7. **Test tự động.** Bước 3–6 nằm trong `tests/test_meta_agent_gd3_d1_migrations.py` (16 test). 5 test tĩnh luôn
   chạy. 11 test Postgres chỉ chạy khi có `PTT_META_GD3_D1_TEST_DATABASE_URL`, với điều kiện tên DB chứa "test" và cổng
   khác 5432/5433; nếu không thì skip. Em dùng biến riêng vì các test cũ dùng `PTT_META_TENANT_TEST_DATABASE_URL` có
   `DROP TABLE tenants CASCADE`. Chạy lại:

   ```
   PGOPTIONS="-c app.default_tenant_id=<uuid>"   # khi áp migration tenant B3
   PTT_META_GD3_D1_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55446/rnosai_d1_test \
     python3 -m pytest tests/test_meta_agent_gd3_d1_migrations.py -v
   ```

8. **Dọn dẹp.** Postgres tạm đã dừng, `/tmp/pgd1` đã xoá, cổng 55446 không còn tiến trình nghe. `/tmp/pgd0` và
   `/tmp/pgc24` của các đợt trước đã mất khi máy khởi động lại.

## So sánh test với D0

Sau khi máy khởi động lại, baseline D0 được chạy lại trên worktree D0 (3a76933c), cùng máy và cùng lệnh, lần lượt
từng bộ (Jest với `--maxWorkers=4`).

| Bộ | D0 | D1 | Ghi chú |
|---|---|---|---|
| `pytest tests/test_meta_agent*.py` (với DB tạm) | 7 failed / 274 passed / 1 skipped | 7 failed / 307 passed / 1 skipped | Cùng 7 lỗi có sẵn (audit_log, audit_stub, brand_kb ×2, gd2_c9, sac, tenant_scope); thêm 33 test mới đều đạt: 15 review, 2 kiểm tĩnh, 16 migration |
| `pytest tests/test_meta_studio*.py` | 49 passed | 49 passed | |
| Jest `services/ptt-crm-api` | 28 suite / 32 test lỗi, 6259 đạt, 10 skip | 28 suite / 32 test lỗi, 6259 đạt, 10 skip | Danh sách suite lỗi trùng khít; `meta-agent-flags.spec.ts` và `meta-insights.http.spec.ts` đạt |
| Vitest `services/ops-web` | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | Danh sách file lỗi trùng khít |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi | Nội dung lỗi trùng khít (spec cũ, không liên quan D1) |
| `tsc --noEmit` ops-web / portal-web | 0 / 0 | 0 / 0 | |

Không có lỗi mới. Số lỗi Jest của D0 ở lần chạy trước là 29 suite / 33 test vì `meta-insights.http.spec.ts` chập chờn
khi chạy song song; lần chạy lại này nó đạt ở cả hai nhánh.

## Đề xuất cần anh duyệt

1. Unique theo tenant cho `campaign_write_requests.idempotency_key` (spec ghi UNIQUE toàn cục).
2. `change_request_approvals`: CHECK decision IN ('approve','reject'); `UNIQUE (tenant_id, cr_id, approver_id)`;
   trigger append-only. Nếu anh không muốn trigger thì bỏ ở D2.
3. Kill switch: unique một phần một dòng active cho mỗi (tenant, level, scope). **Câu hỏi K0**: K0 đang lưu như dòng
   của tenant nền tảng (tenant_id NOT NULL). Với RLS nghiêm, code D3 đọc K0 từ phiên của tenant khác sẽ không thấy dòng
   này. Cần anh chọn: đọc K0 bằng role riêng có BYPASSRLS, thêm policy đọc riêng cho dòng K0, hay chỉ dùng cờ env
   `PTT_META_AGENT_KILL_K0`.
4. Breaker: unique `(tenant_id, scope, COALESCE(scope_id,''), breaker_code)`; cột `breaker_code` thay cho `type`.
5. Workflow:
   - Thêm bảng `meta_workflow_steps` ở D2 cho lịch sử bước và khoá idempotency của transition.
   - Thêm `tenant_id` vào `transition`, `current_state` và `history` của WorkflowPort ở D2 (bản in-memory hiện vẫn khoá
     state theo workflow_id).
   - Với RLS nghiêm, `CLAIM_JOB_SQL` và `DUE_TIMERS_SQL` chỉ thấy job và timer của tenant đặt trong `app.tenant_id`.
     Worker D2/D7 cần chạy vòng theo từng tenant, hoặc dùng role worker riêng; cần anh chọn.
6. FK của `change_request_approvals` và `meta_change_verifications` tới CR để mặc định (không cascade), để giữ dấu vết;
   `change_request_items` cascade theo prompt.
7. Độ dài VARCHAR cho các cột spec không ghi độ dài (bảng ở mục cr-core).
8. `schema_migrations.version` đang là VARCHAR(32) trong chuỗi migration gốc, nên 7 file cũ không áp được trên DB mới.
   Không sửa trong D1, chỉ ghi lại.

## Xác nhận

- Không merge, không deploy, không chạy migration production, không đụng rs.pttads.vn, portal.pttads.vn hay cổng
  5432/5433.
- Mọi cờ `PTT_META_AGENT_*`, `NEXT_PUBLIC_PTT_META_AGENT_*` và `PTT_META_AGENT_KILL_K0` vẫn TẮT; D1 không gắn code đọc
  bảng mới.
- Không gọi Meta API thật, không gọi LLM thật; không in hay commit secret, `.env`, `database.db`, `html-templates*`.
- Không sửa nhánh `feat/meta-agent-gd3-d0`, main hay C0–C24.
