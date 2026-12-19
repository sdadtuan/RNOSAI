# GĐ3a D3 — Kill Switch đa tầng K0–K5, `ptt_meta_k0_active()`, bước 1 Policy Engine và hoàn thiện các điểm review D2

Nhánh `feat/meta-agent-gd3-d3`, tách từ `feat/meta-agent-gd3-d2` (`9c9e85b0`). Draft PR mở về base `feat/meta-agent-gd3-d2`.
Không merge, không deploy, không chạy migration hay trỏ `DATABASE_URL` vào production. Mọi cờ GĐ3 (`PTT_META_AGENT_*` /
`NEXT_PUBLIC_PTT_META_AGENT_*`) và cờ khẩn cấp `PTT_META_AGENT_KILL_K0` vẫn mặc định **TẮT** (`0`).

Tóm tắt: D3 đóng trọn 6 điểm review nhỏ từ D2 (PB-13 `pause_review`, kiểm campaign cha với CR cũ, bắt buộc `workflow_id`
khi `enqueue`, chuẩn hoá số trong canonical JSON / fingerprint giữa Python và TypeScript, kiểm `locked_until` khi
`complete`/`fail`, chặn `enqueue` trùng `idempotency_key` nhưng khác nội dung), thêm migration hàm `SECURITY DEFINER`
`ptt_meta_k0_active()` và trigger bảo vệ `K0` dưới RLS nghiêm, cài đặt mô-đun `ptt_meta/kill_switches.py` cho đủ 6 tầng
`K0–K5` (kèm đóng băng `ON_HOLD`, chốt dừng saga cho `EXECUTING`, mở lại có kiểm `pre_execute` và hết hạn sau 24 giờ),
nâng `_step_kill_switch` trong `ptt_meta/meta_policy.py` và mở rộng kiểm chứng AC-29 không chạm LLM. So với D2 không có
bất kỳ lỗi test mới nào.

---

## Khảo sát B0

1. **`meta_kill_switches`** (`docs/specs/2026-12-19-meta-agent-gd3-risk-controls.sql`):
   - Cột: `id UUID PK`, `tenant_id UUID NOT NULL REFERENCES tenants(id)`, `level VARCHAR(2) CHECK IN ('K0'..'K5')`,
     `scope_id TEXT`, `active BOOLEAN NOT NULL DEFAULT FALSE`, `reason TEXT`, `actor TEXT`, `activated_at TIMESTAMPTZ`,
     `deactivated_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
   - Ràng buộc: `UNIQUE (tenant_id, id)`, partial unique index `idx_meta_kill_switches_one_active ON (tenant_id, level,
     COALESCE(scope_id, '')) WHERE active`, index tra cứu `(tenant_id, level, scope_id) WHERE active`.
   - RLS nghiêm: `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`, policy `ptt_meta_tenant_meta_kill_switches`
     lọc `tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`.
   - Bảng chưa có cột `deactivated_by`; người tắt được ghi vào sự kiện audit `kill_switch.deactivated` (`after.deactivated_by`).
2. **Quy ước platform tenant & role DB**:
   - Migration B3 (`2026-12-15-meta-agent-tenant.sql`) tạo tenant mặc định `'PTT'` từ GUC `app.default_tenant_id`, khớp
     biến môi trường `PTT_META_AGENT_DEFAULT_TENANT_ID`. Bảng `tenants` không bật RLS (`relrowsecurity = false`).
   - Toàn bộ `docs/specs/` và `deploy/sql/` chưa có file tạo role ứng dụng hay `GRANT`. Vì `meta_kill_switches` bật
     `FORCE ROW LEVEL SECURITY`, hàm `public.ptt_meta_k0_active()` **bắt buộc** được tạo bởi role superuser (ví dụ
     `postgres` khi chạy migration) để owner của hàm vượt qua `FORCE RLS` một cách có kiểm soát, sau đó cấp
     `GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO <app_role>` cho role ứng dụng (`NOSUPERUSER NOBYPASSRLS`).
3. **`meta_object_pins`** (`2026-12-15-meta-agent-gd2-autonomy.sql`):
   - Đã có sẵn các cột `id, tenant_id, client_id, object_id, actor_id, until_at, created_at`. Tầng `K5` đọc trực tiếp
     bảng này với điều kiện `until_at IS NULL OR until_at > now`, kết hợp với dòng `level = 'K5'` đang `active` trong
     `meta_kill_switches`.
4. **Tương thích test D2**:
   - `tests/test_meta_agent_gd3_d2_db.py` (dòng 282) kiểm catalog của DB D2 chưa có `ptt_meta_k0_active`. Do đó ở Phần D,
     `PTT_META_GD3_D2_TEST_DATABASE_URL` trỏ vào `rnosai_d2_test` (áp tới D2), còn `PTT_META_GD3_D3_TEST_DATABASE_URL`
     trỏ vào `rnosai_d3_test` (áp thêm D3); không sửa file test D2.

---

## Phần A — Hoàn thiện các điểm review D2 (Commit 1: `5643d70a`)

1. **A1 — PB-13 (`pause_review`)**:
   - Thêm `'pause_review': 'status'` vào `CHANGE_TYPE_BY_ACTION` trong cả `ptt_meta/change_requests.py` và
     `services/ptt-crm-api/src/campaign-writes/change-requests.ts`.
   - Thêm `pause_review: 'adset'` và `'PB-13': 'adset'` vào `RECOMMENDATION_OBJECT_LEVEL` trong
     `services/ptt-crm-api/src/meta-agent/recommendations.service.ts`.
2. **A2 — Kiểm khoá campaign cha với dòng CR cũ**:
   - Khi tạo CR cấp `adset`/`ad` có truyền `campaign_id`, cả Python (`ptt_meta/change_requests.py`) và TypeScript
     (`change-requests.repository.ts`) đều chuẩn hoá `campaign_id` (trim), lưu vào `external_campaign_id` và kiểm
     `LEGACY_HOLDER_SQL` (`pending_approval`, `approved`) trên campaign cha đó; `findObjectHolder` cũng nhận thêm tham số
     tuỳ chọn `campaignId`.
   - `RecommendationsService.draftChangeRequest` đọc thêm cột `evidence`, trích `campaign_id` hoặc
     `external_campaign_id` có sẵn trong `action` hoặc `evidence` (không gọi Meta, không tự suy đoán) để truyền xuống
     `createChangeRequestInTx`.
3. **A3 — Bắt buộc `workflow_id` khác rỗng trong `enqueue`**:
   - Cả `InMemoryWorkflowAdapter.enqueue` và `PostgresWorkflowAdapter.enqueue` trong `ptt_meta/workflow_port.py` gọi
     `_require_workflow_id(workflow_id)` và raise `WorkflowError("workflow_id is required")` khi `workflow_id` là `None`,
     `""` hoặc chỉ chứa khoảng trắng (chữ ký hàm giữ nguyên để tương thích D0).
   - Danh sách các test cũ đã cập nhật truyền `workflow_id`:
     - `tests/test_meta_agent_gd3_d0_workflow_port.py` (`TestJobs`)
     - `tests/test_meta_agent_gd3_d1_review.py` (`TestTenantScopedKeys`, `TestWritesMeta`, `TestDeadOnLastAttempt`, `TestUtc`)
     - `tests/test_meta_agent_gd3_d2_workflow.py` (`test_claim_complete_and_fail_respect_the_tenant`)
4. **A4 — Ba điểm độ tin cậy**:
   - **Chuẩn hoá số nguyên trong canonical JSON**: Python (`_normalize_json_numbers`) đổi `float` có giá trị nguyên hữu hạn
     (`1.0 -> 1`, `-0.0 -> 0`) sang `int` mà giữ nguyên `bool`; TypeScript (`canonicalJson`) chuẩn hoá `-0 -> 0` và in số
     nguyên hữu hạn qua `BigInt`. Bộ fixture chung kiểm chuỗi canonical JSON và SHA-256
     (`44335279801d02842a48447524eba426527bb3ec22dd6eb8fef73792a8f9cd84`) trùng khít 100% giữa Python và Jest.
   - **Kiểm hạn lease khi `complete` / `fail`**: `InMemoryWorkflowAdapter._owned` kiểm `job.locked_until > now`;
     `COMPLETE_JOB_SQL` và `FAIL_JOB_SQL` thêm `AND locked_until > NOW()`. Worker hết lease gọi `complete`/`fail` sẽ nhận
     `WorkflowConflict`, job được worker khác nhận lại bình thường.
   - **Chặn `enqueue` trùng `idempotency_key` khác nội dung**: `_replay_job` so khớp `(job_type, workflow_id,
     canonical_payload, writes_meta, meta_call_key)`; lệch bất kỳ trường nào đều raise `WorkflowIdempotencyConflict` ở cả
     in-memory và Postgres.

---

## Phần B — Migration `ptt_meta_k0_active()` và bảo vệ K0 (Commit 2: `54ee48b0`)

File `docs/specs/2026-12-19-meta-agent-gd3-d3-k0-function.sql` và `.down.sql` (version `gd3-d3-k0-function`, 18 ký tự ≤ 32):

- Kiểm điều kiện tiên quyết: bảng `public.meta_kill_switches` tồn tại và `schema_migrations` đã có đủ
  `gd3-d1-risk-controls` và `gd3-d2-cr-workflow`; thiếu thì `RAISE EXCEPTION`.
- Tạo hàm `public.ptt_meta_k0_active()`:
  - `RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public`;
  - Thân hàm chỉ chạy `SELECT EXISTS (SELECT 1 FROM public.meta_kill_switches WHERE level = 'K0' AND active)` — tuyệt đối
    không trả dòng, không lộ `tenant_id`, `actor`, `reason`;
  - `REVOKE ALL ON FUNCTION public.ptt_meta_k0_active() FROM PUBLIC;`.
- Tạo hàm trigger `public.ptt_meta_kill_switches_guard_k0()` (`SET search_path = pg_catalog, public`) và trigger
  `ptt_meta_kill_switches_guard_k0 BEFORE INSERT OR UPDATE OR DELETE ON public.meta_kill_switches FOR EACH ROW`:
  - Mọi thao tác chạm `level = 'K0'` từ role không phải superuser và không phải owner của bảng `meta_kill_switches` đều bị
    chặn với lỗi `meta_kill_switches_k0_platform_only` — kể cả khi session cố tình tự đặt `app.tenant_id` thành platform
    tenant. Các tầng `K1–K5` của từng tenant vẫn hoạt động bình thường dưới RLS nghiêm.
- Tuyệt đối không dùng `BYPASSRLS`, không nới RLS của `meta_kill_switches`.
- File `.down.sql` gỡ đúng trigger, 2 hàm và dòng `gd3-d3-k0-function` trong `schema_migrations`.

---

## Phần C — Mô-đun Kill Switch K0–K5, bước 1 Policy Engine & AC-29 (Commit 3: `f49557c7`)

1. **`ptt_meta/kill_switches.py`** (cờ `PTT_META_AGENT_KILL_SWITCH_ENABLED`, mặc định TẮT):
   - `evaluate_kill_switches(ctx, *, store=None, environ=None)`:
     1. Kiểm `PTT_META_AGENT_KILL_K0` **trước tiên**, không chạm DB — thắng ngay cả khi cờ tính năng đang TẮT hoặc DB đứt
        kết nối (`blocked=True, level='K0', reason_code='E_KILL_SWITCH'`).
     2. Nếu cờ `PTT_META_AGENT_KILL_SWITCH_ENABLED` đang TẮT → trả `blocked=False` ngay, không truy vấn DB.
     3. Khi cờ BẬT: nếu thiếu `store`/`tenant_id` hoặc lỗi đọc DB → **fail-closed** (`blocked=True,
        reason_code='E_KILL_SWITCH_STATE_UNKNOWN'`).
     4. Thứ tự ưu tiên trong giao dịch tenant (`set_config('app.tenant_id', ..., true)`):
        `K0` DB (`SELECT public.ptt_meta_k0_active()`) → `K1` (tenant) → `K2` (client UUID) → `K3` (`ad_account_id`) →
        `K4` (`playbook_code` toàn tenant hoặc `<client_id>:<playbook_code>`) → `K5` (`meta_object_pins` còn hiệu lực
        `until_at IS NULL OR until_at > now` hoặc dòng `K5` trong `meta_kill_switches`; chỉ chặn `source in {'agent',
        'playbook'}`, cho phép `human` và `rollback`).
   - `activate_kill_switch(...)`:
     - Bắt buộc `actor` và `reason` khác rỗng; kiểm `K0` chỉ được bật trên platform tenant
       (`PTT_META_AGENT_DEFAULT_TENANT_ID` hoặc `platform_tenant_id`); idempotent khi phạm vi đã active.
     - Chuyển các CR khớp phạm vi từ `SCHEDULED`/`QUEUED` sang `ON_HOLD`; với CR đang ở `APPROVED`, đi qua chuỗi hợp lệ
       `APPROVED → SCHEDULED → ON_HOLD` **trong cùng một transaction** (`transition_in_unit`) để không mở thêm cạnh mới
       trong `ALLOWED_TRANSITIONS`.
     - Với `K0`, lặp qua danh sách tenant đang active (`list_active_tenants`), mỗi tenant một transaction riêng (không
       dùng `BYPASSRLS`).
     - Với CR đang ở `EXECUTING`: giữ nguyên trạng thái `EXECUTING` (không ngắt giữa lời gọi nguyên tử), gắn cờ chốt dừng
       `kill_switch_halt` vào `meta_response` để `should_stop_before_next_step(...)` trả `stop=True,
       suggested_state='PARTIAL'` trước bước saga kế tiếp.
     - Ghi audit `kill_switch.activated`.
   - `deactivate_kill_switch(...)` và `resume_held_crs(...)`:
     - Đặt `active = FALSE, deactivated_at = now` (với `K5` đồng thời kết thúc hiệu lực pin tương ứng trong
       `meta_object_pins`), ghi audit `kill_switch.deactivated` kèm `deactivated_by`.
     - Khi mở lại các CR `ON_HOLD` trong phạm vi vừa gỡ:
       - Nếu vẫn còn một kill switch khác chặn CR đó → giữ nguyên `ON_HOLD`;
       - Nếu thời gian nằm ở `ON_HOLD` `>= 24 giờ` (tính từ bước workflow `to_state = 'ON_HOLD'` gần nhất) → chuyển
         `ON_HOLD → EXPIRED` và tự động nhả khoá đối tượng trong `meta_cr_object_locks`;
       - Nếu `< 24 giờ` → chạy lại `simulate_policy` ở `stage='pre_execute'`; chỉ khi kết quả khác `DENY` và không bị
         `on_hold` mới chuyển `ON_HOLD → SCHEDULED`, ngược lại giữ `ON_HOLD` và ghi audit `change_request.hold_retained`.
2. **Bước 1 Policy Engine (`ptt_meta/meta_policy.py`)**:
   - `simulate_policy` nhận `context["stage"]` trong `{"simulate", "create", "approve", "pre_execute"}` (mặc định
     `"simulate"`). Các bước 2–13 giữ nguyên không chạm.
   - Khi cả `PTT_META_AGENT_KILL_K0` và `PTT_META_AGENT_KILL_SWITCH_ENABLED` đều TẮT: trả nguyên văn kết quả GĐ2 từng ký tự
     (`WARN`, `"Kill switch chưa triển khai (GĐ3)."`).
   - Khi có kill switch `K0–K4` đang bật: ở `stage='create'` với `source='human'` trả `WARN` kèm `on_hold=True`
     (`decision_code` nối `;ON_HOLD`) để người vận hành vẫn tạo được CR nhưng giữ ở `ON_HOLD`; ở `stage='pre_execute'`,
     `simulate`, hoặc với nguồn `agent`/`playbook` thì trả `FAIL` → `DENY(KILL_SWITCH)`.
3. **AC-29 (`tests/test_meta_agent_gd3_d0_no_llm.py`)**:
   - Bổ sung mẫu `kill_switch*.py` vào `PY_PATTERNS`, khẳng định `ptt_meta.kill_switches` nằm trong tập quét và cả
     `ptt_meta.kill_switches` lẫn `ptt_meta.meta_policy` có `llm_paths == []`.

---

## Phần D — Kiểm chứng trên Postgres tạm & So sánh với D2

Postgres 16 tạm khởi tạo tại `/tmp/pgd3`, cổng **55448** (`127.0.0.1`, không chạm cổng `5432`/`5433`), tên mọi DB đều chứa
`"test"`:
- `rnosai_base_test`: 240/243 migration hiện có (3 file cũ lỗi sẵn giống D1/D2: `rnos25-orders-invoices` thiếu cột FK,
  `market-research-p20` và `p36` cần `pgvector`) + seed `docs/qa/gd3-d1/seed-old-crs.sql`;
- `rnosai_d1_test`: áp 3 file D1;
- `rnosai_d2_test` (và bản mẫu `rnosai_d2_tpl_test`): áp D2 (phục vụ `test_meta_agent_gd3_d2_db.py` và
  `change-requests.pg.spec.ts`);
- `rnosai_d3_test`: áp D3 (`2026-12-19-meta-agent-gd3-d3-k0-function.sql`);
- `rnosai_d3_pytest_test`: DB rỗng dựng mới trước mỗi lần chạy `PTT_META_TENANT_TEST_DATABASE_URL`.

### 1. Kết quả kiểm chứng D3 trên Postgres thật (`tests/test_meta_agent_gd3_d3_db.py` — 7/7 PASSED, chạy lặp 2 lần liên tiếp đều xanh)

- **Chu kỳ `down → up → up → down → up`**: snapshot toàn bộ schema theo `docs/qa/gd3-d1/snapshot.sql` sau `down` trùng khít
  100% với trạng thái sau D2; `up` lần hai không đổi bất kỳ đối tượng nào; phần thêm mới chỉ gồm đúng 2 hàm
  (`ptt_meta_k0_active`, `ptt_meta_kill_switches_guard_k0`), 1 trigger (`ptt_meta_kill_switches_guard_k0`) và dòng
  `migration|gd3-d3-k0-function`; 6 dòng CR cũ giữ nguyên từng byte (`row_to_json`).
- **Catalog & quyền**: `ptt_meta_k0_active` có `prosecdef = true`, `provolatile = 's'`, `proconfig` cố định
  `search_path=pg_catalog, public`, kiểu trả về `boolean`, owner là superuser, `PUBLIC` không có quyền `EXECUTE`, role
  `gd3_d3_rls_app` (`LOGIN NOSUPERUSER NOBYPASSRLS`) có `EXECUTE`; bảng `meta_kill_switches` giữ nguyên
  `relrowsecurity = true` và `relforcerowsecurity = true`.
- **RLS & bảo vệ K0**: từ session `gd3_d3_rls_app` đặt `app.tenant_id = Tenant B` (hoặc để rỗng), khi platform `Tenant A`
  bật `K0` thì `SELECT public.ptt_meta_k0_active()` trả `true`, nhưng `SELECT COUNT(*) FROM meta_kill_switches` trả `0`
  (không lộ dòng của Tenant A). Khi `gd3_d3_rls_app` thử `INSERT` hoặc `UPDATE` `level = 'K0'` (kể cả khi tự đặt
  `app.tenant_id = Tenant A`), trigger chặn ngay với `meta_kill_switches_k0_platform_only`; trong khi `K1` trên Tenant B
  vẫn tạo được bình thường.
- **Vòng đời thật trên Postgres**: kiểm đủ `K5` (`meta_object_pins` chặn `agent`, cho `human`), `K4` (`<client_id>:PB-13`
  đóng băng CR `APPROVED → ON_HOLD`), `K3` (chốt dừng CR `EXECUTING` mà không đổi trạng thái, `should_stop_before_next_step`
  gợi ý `PARTIAL`), giữ `ON_HOLD` khi tắt `K3` mà `K4` còn bật, chuyển `ON_HOLD → SCHEDULED` khi tắt `K4` và qua
  `pre_execute`, kích hoạt `K0` lặp qua cả `Tenant A` & `Tenant B`, và hết hạn `ON_HOLD → EXPIRED` sau `> 24h` kèm giải
  phóng khoá trong `meta_cr_object_locks`.
- **Hồi quy Phần A trên Postgres** (cả Python `test_meta_agent_gd3_d3_db.py` và Jest `change-requests.pg.spec.ts`):
  PB-13 `pause_review` dưới campaign cũ `'cmp-1'` (`pending_approval`) bị chặn `ObjectLockedError` / `409 object_locked`,
  còn dưới `'cmp-2'` (`rejected`) tạo được CR cấp `adset` với `external_campaign_id = 'cmp-2'`; `enqueue` thiếu
  `workflow_id` bị từ chối; `enqueue` trùng key khác payload bị `WorkflowIdempotencyConflict`; worker hết lease 250ms gọi
  `complete`/`fail` bị `WorkflowConflict` và worker mới nhận lại thành công.

### 2. Bảng so sánh lần lượt D2 (`9c9e85b0`) vs D3 (không chạy song song)

| Bộ kiểm thử | D2 (`9c9e85b0`) | D3 (`feat/meta-agent-gd3-d3`) | Ghi chú |
|---|---|---|---|
| `pytest tests/test_meta_agent*.py` (có DB) | 7 failed / 363 passed / 1 skipped | 7 failed / 384 passed / 1 skipped | Danh sách 7 lỗi có sẵn trùng khít (`audit_log`, `audit_stub`, `brand_kb` ×2, `gd2_c9`, `sac`, `tenant_scope`). **+21 test mới đạt** |
| `pytest tests/test_meta_agent*.py` (không DB) | 2 failed / 306 passed / 63 skipped | 2 failed / 322 passed / 68 skipped | 2 lỗi có sẵn trùng khít (`audit_stub`, `gd2_c9`). **+16 test không DB đạt**, +5 test DB D3 tự skip |
| `pytest tests/test_meta_studio*.py` | 49 passed | 49 passed | Trùng khít |
| Jest `services/ptt-crm-api` (`--maxWorkers=4`, có DB) | 28 suite / 32 test lỗi, 6292 đạt, 10 skip | 28 suite / 32 test lỗi, 6296 đạt, 10 skip | Danh sách 28 suite lỗi trùng khít 100%. **+4 test mới đạt** |
| Vitest `services/ops-web` | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | Trùng khít |
| `tsc --noEmit` `ptt-crm-api` | 37 lỗi | 37 lỗi | Trùng khít, 0 lỗi ở các file D3 |
| `tsc --noEmit` `ops-web` / `portal-web` | 0 / 0 | 0 / 0 | File `tsconfig.tsbuildinfo` đã revert sạch |

### 3. Dọn dẹp Postgres tạm

Đã dừng cụm Postgres tạm bằng `pg_ctl -D /tmp/pgd3 stop -m fast`, kiểm tra `lsof -iTCP:55448 -sTCP:LISTEN` không còn tiến
trình nào nghe trên cổng `55448`, và đã xoá sạch thư mục `/tmp/pgd3`.

---

## Các quyết định thiết kế (đề xuất) cần anh duyệt

1. **Quy ước `scope_id` cho tầng K4**: hỗ trợ cả hai dạng `<playbook_code>` (chặn playbook đó trên toàn tenant) và
   `<client_uuid>:<playbook_code>` (chặn playbook đó riêng cho một khách trong tenant, qua hàm `format_k4_scope`).
2. **Hành vi nguồn `'rollback'` với K5**: K0–K4 chặn thực thi mọi nguồn (kể cả `'human'` và `'rollback'`), còn K5 (ghim
   đối tượng) chỉ chặn `'agent'` và `'playbook'`, không chặn `'human'` hay `'rollback'` để không khoá đường hoàn tác khẩn.
3. **Fail-closed khi lỗi đọc trạng thái kill switch lúc cờ BẬT**: trả `blocked=True,
   reason_code='E_KILL_SWITCH_STATE_UNKNOWN'` để `_step_kill_switch` ra `DENY(KILL_SWITCH)`, tuyệt đối không cho phép ghi
   Meta khi không xác minh được kill switch.
4. **Cơ chế bảo vệ K0 hai lớp**: lớp dịch vụ bắt buộc `tenant_id == platform_tenant_id`
   (`PTT_META_AGENT_DEFAULT_TENANT_ID`), còn lớp DB dùng trigger `ptt_meta_kill_switches_guard_k0` chỉ cho phép superuser
   hoặc owner bảng `meta_kill_switches` ghi dòng `level = 'K0'`. Khi triển khai thật lên môi trường có phân tách role,
   migration D3 cần chạy bằng role superuser/owner và cấp `GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO <app_role>`.
5. **Chuyển `APPROVED → ON_HOLD`**: thực hiện qua hai bước hợp lệ `APPROVED → SCHEDULED → ON_HOLD` gói trong cùng một
   transaction tenant (`transition_in_unit`), không thêm cạnh mới ngoài bảng chuyển trạng thái D2.
6. **Chốt dừng saga cho CR đang `EXECUTING`**: lưu dấu `kill_switch_halt` trong `meta_response` JSONB (không thêm cột mới)
   và cung cấp hàm `should_stop_before_next_step(...)` trả `suggested_state='PARTIAL'` để Executor D7 gọi giữa các bước.
7. **Truyền `campaign_id` từ Recommendation sang CR (A2)**: `RecommendationsService` đọc `campaign_id` /
   `external_campaign_id` từ `action` hoặc `evidence`. Nếu bản ghi recommendation cấp `adset`/`ad` không chứa mã campaign
   cha ở cả hai cột này thì vẫn fallback `external_campaign_id = object_id` (không tự gọi Meta để đoán); đề xuất ở bước
   sinh recommendation đảm bảo luôn gắn `campaign_id` vào `evidence`.
8. **Phân quyền RBAC hai người (two-person rule cho K0, Admin + Approver cho K1)**: thuộc phạm vi D6/D13; ở D3 đã bắt buộc
   đầy đủ `actor`, `reason` và ghi vết audit `kill_switch.activated` / `kill_switch.deactivated`.

---

## Xác nhận an toàn

- Không merge, không deploy, không chạm server hay DB production (`rs.pttads.vn`, `portal.pttads.vn`, cổng `5432`/`5433`).
- Không sửa, amend hay force-push `feat/meta-agent-gd3-d2`, `feat/meta-agent-gd3-d1`, `feat/meta-agent-gd3-d0`, `main`
  hay các nhánh `C0–C24`. Không sửa 3 file migration D1, file migration D2 và các file `.down.sql` của chúng.
- Tất cả 16 cờ `PTT_META_AGENT_*` / `NEXT_PUBLIC_PTT_META_AGENT_*` và `PTT_META_AGENT_KILL_K0` vẫn mặc định **TẮT** (`0`).
- Không ghi Meta, không gọi Meta API thật, không gọi LLM thật, không mở route/API mới, không bật worker nền trên
  `ptt-worker`, không tạo hay cấp `BYPASSRLS`.
- Không đọc, in, log hay commit secret, `.env*`, `database.db`, `html-templates*` hay tài liệu khách hàng.

> Ghi chú (thêm ở D4): đề xuất #4 về chủ hàm `ptt_meta_k0_active()` đã được đính chính, xem mục "Quyết định đã chốt sau review D3" trong `docs/qa/gd3-d4/report.md`.
