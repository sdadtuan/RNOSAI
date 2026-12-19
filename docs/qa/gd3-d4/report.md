# GĐ3a D4 — Circuit Breakers CB-01..CB-11, MetaGateway phía ghi (quota & rate limit), bước 2 & 10 Policy Engine, gom điểm nhỏ review D3

Nhánh `feat/meta-agent-gd3-d4`, tách từ `feat/meta-agent-gd3-d3` (`7af59401`, đã xác nhận `origin/feat/meta-agent-gd3-d3`
đúng commit này trước khi tạo nhánh). Draft PR mở về base `feat/meta-agent-gd3-d3`. Không merge, không deploy, không chạy
migration hay trỏ `DATABASE_URL` vào production. Mọi cờ GĐ3 (`PTT_META_AGENT_*` / `NEXT_PUBLIC_PTT_META_AGENT_*`) và cờ khẩn
cấp `PTT_META_AGENT_KILL_K0` vẫn mặc định **TẮT** (`0`). **D4 không có migration mới.**

Tóm tắt: D4 chốt 5 điểm review nhỏ của D3 (kiểm chủ hàm `ptt_meta_k0_active()`, `activate_kill_switch` gọi lại vẫn quét CR
sót, gỡ dấu `kill_switch_halt`, K5 ghim campaign cha chặn adset/ad con, đối chiếu mã lỗi của `MetaWriteMock`); thêm mô-đun
circuit breaker `ptt_meta/circuit_breakers.py` đủ CB-01..CB-11 lưu trong bảng `meta_circuit_breakers` có sẵn từ D1; thêm
cổng ghi `ptt_meta/write_gateway.py` (điểm quota cửa sổ 300 giây, hiệu chỉnh theo header, 30 giây/đối tượng, phân loại lỗi,
backoff + dead-letter, hàng ưu tiên 5 bậc) chỉ chạy với transport tiêm vào hoặc mock; nâng bước 2 (`_step_breaker`) và bước
10 (`_step_quota`) của Policy Engine. Khi các cờ TẮT, `simulate_policy` cho JSON giống D3 từng ký tự và `read_graph` không
đổi. So với D3: **không có lỗi test mới**, thêm 68 test Python.

| Commit | Nội dung |
|---|---|
| `60219422` | Phần A — chốt điểm review D3 + test |
| `529b7967` | Phần B — `circuit_breakers.py` + test đơn vị |
| `930dcea0` | Phần C — `write_gateway.py` + test đơn vị |
| `da95f320` | Phần D — `_step_breaker`/`_step_quota`, AC-29, test policy, test Postgres tạm, báo cáo này |

---

## Quyết định đã chốt sau review D3

1. Duyệt đề xuất #1, #2, #3, #5, #6 của D3: K4 `scope_id` dạng `<playbook_code>` và `<client_uuid>:<playbook_code>`; K5
   không chặn `human` và `rollback`; fail-closed `E_KILL_SWITCH_STATE_UNKNOWN` khi cờ kill switch bật mà không đọc được
   trạng thái; `APPROVED → SCHEDULED → ON_HOLD` trong một transaction và dấu `kill_switch_halt` trong `meta_response`; luồng
   sinh recommendation cấp adset/ad nên luôn ghi `campaign_id` vào evidence. D4 giữ nguyên các hành vi này.
2. **Đính chính đề xuất #4 của D3 (chủ hàm K0).** Cách viết "superuser/owner bảng" ở D3 là **sai**: `FORCE ROW LEVEL
   SECURITY` vẫn áp cho chủ bảng không phải superuser. Hàm `SECURITY DEFINER public.ptt_meta_k0_active()` chỉ thấy dòng K0
   của tenant nền tảng khi chủ hàm có `rolsuper = true` **hoặc** `rolbypassrls = true`; nếu chủ hàm là role thường (kể cả
   là chủ bảng) thì hàm âm thầm trả `false` dù K0 đang bật. Đã tái hiện trên Postgres 16 tạm (xem Phần D).
   - Migration D3 (`2026-12-19-meta-agent-gd3-d3-k0-function.sql`) **phải chạy bằng superuser** (hoặc role có BYPASSRLS
     sẵn — D4 không tạo role như vậy).
   - Sau migration phải chạy `verify_k0_function_owner(conn)` (mới ở D4, `ptt_meta/kill_switches.py`) và chỉ coi là xong
     khi `ok = True`.
   - Trước khi deploy D3 sau này, phải xác nhận role chạy migration trên production là superuser. Việc đó ngoài phạm vi
     D4, chỉ ghi lại. Báo cáo D3 không bị viết lại; chỉ thêm một dòng ghi chú ở cuối `docs/qa/gd3-d3/report.md` trỏ sang
     mục này.

---

## Phần A — Gom điểm nhỏ review D3 (Commit 1: `60219422`)

| Điểm | Thay đổi | File / vị trí |
|---|---|---|
| A1 chủ hàm K0 | `K0FunctionOwnerCheck(ok, owner, rolsuper, rolbypassrls, reason)` + `verify_k0_function_owner(conn)`: đọc `pg_proc JOIN pg_roles` theo `proowner` của `public.ptt_meta_k0_active()`; `ok = rolsuper OR rolbypassrls`. Lý do khi không đạt: `function_missing`, `function_overloaded`, `owner_bound_by_force_rls`. Chỉ đọc, không `ALTER OWNER`, không sửa quyền. | `ptt_meta/kill_switches.py` dòng 268 (dataclass), 1578 (`K0_FUNCTION_OWNER_SQL`), 1586 (hàm) |
| A2 quét CR sót | `activate_kill_switch` (dòng 648) luôn gọi `_sweep_crs_for_switch` (dòng 747), kể cả khi `already_active=True`. Bỏ qua CR đã `ON_HOLD` (không còn ở trạng thái quét) và CR `EXECUTING` đã có dấu halt. Kết quả vẫn báo `already_active=True` kèm `held_cr_ids` / `flagged_executing_cr_ids` vừa xử lý thêm. Audit `kill_switch.activated` với `already_active=True` **chỉ khi có CR được xử lý thêm** (đề xuất). | `ptt_meta/kill_switches.py` |
| A3 gỡ dấu halt | `clear_cr_halt` cho `InMemoryKillSwitchStore` (dòng 1451) và `PostgresKillSwitchStore` (dòng 1845, `CLEAR_CR_HALT_SQL` dòng 1570: `meta_response - 'kill_switch_halt'`, lọc `tenant_id`). `resume_held_crs` (dòng 843, gọi từ `deactivate_kill_switch(resume=True)`) liệt kê CR `EXECUTING`/`PARTIAL` có dấu halt thuộc phạm vi switch vừa tắt (`_halt_belongs_to_scope`, dòng 1019): không còn switch nào chặn → xoá dấu + audit `kill_switch.halt_cleared`; còn switch khác chặn → giữ dấu. `ResumeResult` thêm `cleared_halt_cr_ids`, `kept_halt_cr_ids`. Không đổi trạng thái CR khi xoá dấu. | `ptt_meta/kill_switches.py` |
| A4 K5 campaign cha | `KillSwitchContext.campaign_id` (mới, `_coerce_context` đọc); `evaluate_kill_switches` (dòng 383) kiểm K5 trên cả `campaign_id`. `parent_campaign_of(cr)` (dòng 513): CR `adset`/`ad` có `external_campaign_id` khác `external_object_id` và khác id item → coi là campaign cha. `_cr_matches_scope` (dòng 537), `_kill_context_for_cr` (dòng 524), ngữ cảnh policy trong `resume_held_crs` và `_step_kill_switch` (`ptt_meta/meta_policy.py`) truyền campaign cha. Vẫn chỉ chặn `agent`/`playbook`. Không gọi Meta. | `ptt_meta/kill_switches.py`, `ptt_meta/meta_policy.py` |
| A5 mã lỗi mock | Không đổi hành vi mặc định của mock. Thêm tuỳ chọn `edit_gap_seconds: int \| None = None` (đề xuất): khi đặt, sửa cùng đối tượng trong khoảng này trả `E_EDIT_TOO_SOON` với 613/4841018, kiểm sau precondition và trước giới hạn ngân sách/giờ. | `ptt_meta/meta_write_mock.py` dòng 27–30 (docstring), 64–71, 142, 206–210 |

Test thêm: `tests/test_meta_agent_gd3_d4_part_a.py` (10 test): gọi lại `activate` quét CR sót sau khi lần bật đầu lỗi giữa
chừng (store giả `FlakyListStore`), không tạo dòng switch mới; xoá halt khi tắt K3 + resume, giữ halt khi K1 còn bật; xoá halt
chỉ trong tenant; K5 campaign cha chặn adset/ad nguồn agent, không chặn human/rollback, campaign không ghim thì không chặn;
`verify_k0_function_owner` với kết nối giả (superuser, BYPASSRLS, role thường, hàm thiếu; câu truy vấn chỉ đọc); mock mặc
định giữ giới hạn ngân sách/giờ, `edit_gap_seconds` bật thì trả mã đúng spec.
Bản Postgres của A1–A4 nằm trong `tests/test_meta_agent_gd3_d4_db.py` (Phần D).

Test cũ phải sửa vì Phần A: **không có**. Toàn bộ test D0–D3 chạy nguyên trạng.

### Bảng đối chiếu mã lỗi Meta: `MetaWriteMock` và spec v2.6

| (code, subcode) | Mock D0 (mặc định) | Spec v2.6 (mục 3, 4.9.5, 4.9.6, Phụ lục D/E) | Gateway ghi D4 (`classify_write_error`) |
|---|---|---|---|
| 613 / 4841018 | `E_BUDGET_CHANGE_LIMIT`: quá 4 lần đổi `daily_budget`/`lifetime_budget` mỗi ad set trong 1 giờ trượt | `E_EDIT_TOO_SOON`: sửa cùng đối tượng quá 1 lần/30 giây, "chờ đủ 30 giây rồi thử lại" | `E_EDIT_TOO_SOON` (theo spec) |
| 613 (không có 4841018) | `E_SPEND_CAP_CHANGE_LIMIT` | Không định nghĩa | `E_RATE_LIMIT` (**đề xuất**) |
| 80004 | `E_RATE_LIMIT` | Rate limit ad account → `E_RATE_LIMIT` | `E_RATE_LIMIT` |
| 4 (1504022/1504039) | fault `"4"` | Giới hạn insights cấp app → `E_RATE_LIMIT` | `E_RATE_LIMIT` |
| 190 / 102 | fault `"E_AUTH"` (190) | `E_AUTH` | `E_AUTH` (+ tín hiệu mở CB-01 khi cờ breaker bật, hook báo Admin) |
| timeout | fault `"timeout"` | — | `E_TIMEOUT`, không tự gửi lại, chờ bước xác minh D8 |
| HTTP 5xx | — | — | `E_META_SERVER` (**đề xuất**), không tự gửi lại |

Chỗ lệch: spec không có giới hạn "4 lần đổi ngân sách/giờ" và không gán mã lỗi cho nó, trong khi mock dùng đúng cặp
613/4841018 của `E_EDIT_TOO_SOON` cho giới hạn đó. D4 giữ mặc định của mock vì test D0 dựa vào nó; phía gateway phân loại
theo spec. **Mọi mã lỗi trên cần xác nhận lại với phiên bản Graph API đang dùng trước pilot.**

---

## Phần B — Circuit Breakers CB-01..CB-11 (Commit 2: `529b7967`)

### B0. Khảo sát

- `meta_circuit_breakers` (D1, `docs/specs/2026-12-19-meta-agent-gd3-risk-controls.sql`): `id UUID PK`, `tenant_id UUID NOT
  NULL REFERENCES tenants`, `scope VARCHAR(32) NOT NULL`, `scope_id TEXT`, `breaker_code VARCHAR(8)` CHECK `CB-01..CB-11`,
  `state VARCHAR(16) DEFAULT 'closed'` CHECK `closed/open/half_open`, `opened_at`, `reason`, `meta JSONB DEFAULT '{}'`,
  `created_at`, `updated_at`; `UNIQUE (tenant_id, id)`; unique index `idx_meta_circuit_breakers_scope_code (tenant_id, scope,
  COALESCE(scope_id,''), breaker_code)`; RLS ENABLE + FORCE với policy `ptt_meta_tenant_meta_circuit_breakers` theo
  `app.tenant_id`.
- Không có cột `closed_at`/`half_open_at`/bộ đếm → lưu trong `meta` (**đề xuất**): `half_open_at`, `closed_at`,
  `outcomes` (cửa sổ 15 phút), `consecutive_errors`, `server_errors`, `history` (tối đa 20 mục), `signals`. Spec 5.3 gọi
  cột loại là `type`, D1 đặt tên `breaker_code`. Không thêm `CB-12`.
- `ptt_meta/policy_params.py` có sẵn `spend_increase_guard.*` và `write_lock.*` → đọc qua `policy_param`. Khối Phụ lục A
  `circuit_breaker`, `ad_rejection`, `signal_quality` chưa có → chép nguyên giá trị vào `DEFAULT_PARAMS` trong
  `circuit_breakers.py` (**đề xuất**), không sửa `policy_params.py`. Gọi `breaker_params(overrides)` để ghi đè.

### B1. Danh mục breaker (`BREAKER_CATALOG`, điều kiện/tác động/luật đóng chép nguyên văn bảng spec 4.9.7)

| Mã | Phạm vi (đề xuất) | Nhóm tác động | Nguồn ngưỡng | Luật đóng trong code |
|---|---|---|---|---|
| CB-01 Lỗi Meta theo ad account | `ad_account` | `block_all_writes` | Phụ lục A: 5 lỗi liên tiếp, 20%/15 phút, `open_on_auth_error`, half-open sau 15 phút. Cỡ mẫu tối thiểu cho tỷ lệ 20%: `error_rate_min_writes` = **null** | `try_half_open` sau 15 phút → `finish_half_open(read_ok, write_ok)`: ổn → closed, không ổn → open lại. Không đóng tay. |
| CB-02 Lỗi Meta toàn cục | `tenant` | `block_all_writes` | Phụ lục A: ≥ 3 ad account mở trong 15 phút. "5xx/timeout tăng vọt": `server_errors_15m` = **null** | Admin đóng tay (`manual_reset`, chỉ admin) hoặc half-open tự động (cùng 15 phút, đề xuất) |
| CB-03 Chỉ số bất thường | `ad_account` | `block_optimization` (protective vẫn chạy) | Phụ lục A: z > 4 khi không rõ nguyên nhân. "Kéo dài" (`data_conflict_rounds`), "N vòng" (`normal_rounds_to_close`) = **null** | Tín hiệu bình thường (`close_breaker`) hoặc người xác nhận |
| CB-04 Dữ liệu cũ | `ad_account` | `downgrade_l0` (chặn agent/playbook) | `hot_sync_max_minutes` = **null** | Chỉ theo tín hiệu sync lại bình thường |
| CB-05 Hành vi agent | `tenant`/`ad_account` | `downgrade_l1` (agent cần duyệt) | `rollback_rate_pct`, `agent_crs_per_hour` = **null** | Chỉ Admin |
| CB-06 Chi phí LLM | `tenant` | `llm_off` (chỉ phát tín hiệu) | Tín hiệu `llm_cap_reached` từ cơ chế trần LLM GĐ2 | Sang kỳ mới (tín hiệu) hoặc Admin. **Không viết lại cơ chế trần LLM GĐ2.** |
| CB-07 Ad bị từ chối tăng vọt | `ad_account` | `block_ad_content` | `ad_rejection.spike_count_24h` 3, `spike_rate_pct` 20 | Người phụ trách đóng |
| CB-08 Sức khoẻ tài khoản | `ad_account` | `block_all_writes` | `account_status ≠ ACTIVE`, `disable_reason ≠ NONE`, lỗi thanh toán | `manual_reset` chỉ đạt khi truyền `account_status='ACTIVE'` **và** người xác nhận |
| CB-09 Tăng chi liên tiếp | `object`/`ad_account` | `block_spend_increase`; nguồn human → cần duyệt | `spend_increase_guard.*` (`policy_param`) | Người duyệt đặt lại bộ đếm |
| CB-10 Tín hiệu kém | `ad_account` | `block_spend_increase` (protective vẫn chạy) | `signal_quality.emq_min_for_scale`, `coverage_min_for_scale_pct`, `internal_match_key_min_pct` = **null** → không mở theo ngưỡng đó; `recover_days` 3 | Chỉ theo tín hiệu hồi phục đủ `recover_days` |
| CB-11 Xấu đi liên tiếp | `ad_account` | `downgrade_l1` | `write_lock.consecutive_worsening_changes` 2, `evaluation_hours` 72 (`policy_param`) | Chỉ Admin |

Ngưỡng null hoặc tín hiệu thiếu không bao giờ tự mở breaker: `evaluate_breaker` ghi điều kiện đó vào `unevaluated`.

### B2. Máy trạng thái và hàm

- `closed → open → half_open → closed`; half-open không ổn → `open` lại. Đúng CHECK của bảng.
- `breakers_enabled(environ)` — cờ `PTT_META_AGENT_BREAKERS_ENABLED` qua `flag_enabled`.
- `evaluate_breaker(code, signals, *, params, now) -> BreakerVerdict(open, reasons, unevaluated)`.
- `open_breaker(...) -> (row, changed)` idempotent (đang mở thì không ghi audit lần nữa); `try_half_open` (chỉ CB-01/CB-02,
  sau 15 phút); `finish_half_open(read_ok, write_ok)`; `close_breaker` (chỉ breaker đóng theo tín hiệu: CB-03, CB-04,
  CB-06, CB-10); `manual_reset(actor, reason, actor_role)` bắt buộc actor + reason + vai trò người; CB-02/CB-05/CB-06/CB-11
  cần admin; CB-08 cần `ACTIVE`; không cho đóng tay CB-01, CB-04, CB-10.
- `record_write_outcome(...)`: cập nhật cửa sổ 15 phút và lỗi liên tiếp trong `meta` của dòng CB-01, mở CB-01 khi đủ điều
  kiện; đếm số CB-01 mở trong 15 phút để mở CB-02 của tenant. Read-modify-write: Executor D7 phải tuần tự theo ad account.
- `evaluate_breakers(ctx, *, store, environ, now) -> BreakerDecision(blocked, breaker_codes, effect, reason_code,
  require_approval, approval_codes, downgrade, llm_off)`.
  - Cờ TẮT: **không đọc store**, trả `blocked=False`.
  - Cờ BẬT mà thiếu store, `tenant_id` sai hoặc đọc lỗi: fail-closed `E_BREAKER_STATE_UNKNOWN` (**đề xuất**).
  - Bị chặn: `E_BREAKER_OPEN` (Phụ lục D, CR → ON_HOLD).
  - Tác động hạ cấp (**đề xuất**): `downgrade_l0` chặn ghi của agent/playbook, `downgrade_l1` buộc agent qua người duyệt;
    tín hiệu `downgrade` được trả ra để D10 (autonomy) tiêu thụ. Lệnh thử half-open (`half_open_trial=True`) được đi qua.

### B3. Lưu trữ, audit, giữ CR

- `CircuitBreakerStore` Protocol, `InMemoryCircuitBreakerStore`, `PostgresCircuitBreakerStore`. Bản Postgres dùng
  `tenant_transaction` (đặt `app.tenant_id`), `INSERT ... ON CONFLICT (tenant_id, scope, COALESCE(scope_id,''),
  breaker_code) DO UPDATE` state/opened_at/reason/meta/updated_at, mọi câu lọc `tenant_id`.
- Audit qua `record_audit(AuditEvent(...))`: `circuit_breaker.opened`, `circuit_breaker.half_open`, `circuit_breaker.closed`.
  Thông báo in-app/Zalo thuộc D13, D4 chỉ ghi audit.
- `hold_crs_for_breaker(cr_lister, cr_repo, *, row, actor, environ)`: chuyển CR `APPROVED`/`SCHEDULED`/`QUEUED` bị breaker
  chặn sang `ON_HOLD` với lý do `breaker:<code>`, dùng lại `hold_candidate_cr` (tách từ D3, `APPROVED → SCHEDULED → ON_HOLD`
  trong một transaction; khoá idempotency D3 `ks:{switch_id}:...` giữ nguyên, breaker dùng `cb:{row.id}:{opened_ts}`). Chỉ
  chạy khi cờ bật và được gọi tường minh, không timer nền. Mở lại CR `ON_HOLD` do breaker (kiểm lại `pre_execute`, 24h →
  `EXPIRED`): **đề xuất** dùng lại `resume_held_crs` ở D7.

### B4. Giới hạn CB-02 dưới RLS nghiêm

D4 cài CB-02 **trong phạm vi tenant** (mỗi tenant tự giữ dòng CB-02 của mình khi phát hiện ≥ 3 ad account của chính nó mở
CB-01). Chưa có CB-02 toàn nền tảng: để tenant khác đọc được dòng CB-02 của tenant nền tảng cần một hàm `SECURITY DEFINER`
nhỏ kiểu `ptt_meta_k0_active()`, tức là cần migration → **không làm ở D4**. Không dùng BYPASSRLS. Câu hỏi cho anh ở cuối.

Test: `tests/test_meta_agent_gd3_d4_breakers.py` (23 test): từng CB-01..CB-11 mở đúng kịch bản và không mở dưới ngưỡng (AC-8);
CB-01 half-open sau 15 phút, thử ổn → closed, không ổn → open; CB-02 theo số ad account; CB-08 chỉ đóng khi ACTIVE + người;
CB-09/CB-11 chỉ người/Admin; CB-10 ngưỡng null không mở, hồi phục theo `recover_days`; nhóm chỉ chặn tăng chi vẫn cho hành
động bảo vệ; cờ TẮT không đọc store (`ExplodingBreakerStore`); cờ BẬT + store lỗi → `E_BREAKER_STATE_UNKNOWN`; audit mở/đóng;
`hold_crs_for_breaker`.

---

## Phần C — MetaGateway phía ghi (Commit 3: `930dcea0`)

Đặt trong mô-đun mới `ptt_meta/write_gateway.py` (**đề xuất**, prompt ghi `gateway.py`): để đường đọc trong
`ptt_meta/gateway.py` không đổi một byte (`git diff 7af59401 -- ptt_meta/gateway.py` rỗng), chỉ dùng lại hằng số,
`quota_limit()`, `block_seconds()`, `ApiCallRecord`, `_persist`. Mẫu `write_gateway*.py` đã có sẵn trong AC-29.

- **Bật/tắt**: cờ `PTT_META_AGENT_WRITE_GATEWAY_ENABLED`. TẮT → `write`/`submit`/`drain`/`write_via_gateway`/`record_read`
  raise `WriteGatewayDisabled`, không gửi gì.
- **Không có HTTP thật**: `WriteQuotaGate` bắt buộc `transport=` tiêm vào hoặc `mock=MetaWriteMock`; thiếu cả hai →
  `WriteGatewayError("write_transport_required")`. Test vá `socket.socket.connect` để mọi kết nối mạng đều lỗi.
- **Bộ đếm điểm 300 giây (FR-9.6)**: `QuotaLedger` theo `(tenant_id, ad_account_id)`, cửa sổ trượt 300 giây, đọc 1 điểm, ghi 3
  điểm, trần qua `quota_limit` (Limited 60, Full 9.000, `PTT_META_GATEWAY_QUOTA_POINTS` ghi đè). Sẽ vượt trần → không gửi,
  `E_QUOTA_EXHAUSTED` + `retry_at` (lúc mốc cũ nhất đủ hết hạn). Sổ **tách riêng** khỏi `_quota` của đường đọc (**đề xuất**):
  đường đọc giữ nguyên cách đếm; muốn tính lần đọc vào sổ ghi thì gọi `record_read`. Cảnh báo khi dùng > `quota_warn_pct`
  (70): `logger.warning` + hook `quota_warn`, không chặn.
- **Header quota (FR-9.7)**: `parse_usage_headers` phòng thủ cho `X-App-Usage`, `X-Business-Use-Case-Usage`,
  `X-Ad-Account-Usage` (JSON); header thiếu/hỏng → bỏ qua. `QuotaLedger.calibrate` chỉ **nâng** mức dùng theo % Meta báo, không
  hạ, và tôn trọng thời gian chờ lấy lại quyền truy cập. Tên trường bên trong (`call_count`, `total_cputime`, `total_time`,
  `acc_id_util_pct`, `reset_time_duration`, `estimated_time_to_regain_access`, `ads_api_access_tier`) theo tài liệu công khai
  của Meta: **cần kiểm trước pilot**.
- **30 giây/đối tượng (4.9.5)**: mốc lần ghi cuối theo `(tenant_id, object_id)`; ghi lại trong < 30 giây → `E_EDIT_TOO_SOON` +
  thời điểm được gửi. Rollback và hành động bảo vệ **không được miễn**, cũng không miễn quota hay kill switch toàn cục.
- **Phân loại lỗi và backoff (FR-9.9)**: theo bảng ở Phần A. `E_RATE_LIMIT` chặn ad account trong `block_seconds(tier,
  "rate")`; `E_EDIT_TOO_SOON` chờ `block_seconds(tier, "edit")`. Hàng đợi đưa lại lệnh với `not_before`, không retry dồn
  dập. Sau `MAX_ATTEMPTS = 5` lần gửi (**đề xuất**, giống mặc định job workflow D2) → dead-letter + hook `dead_letter`.
  Timeout/5xx **không tự gửi lại** (có thể Meta đã áp dụng), trả `status="unknown"` và `verify_required=True` cho bước xác
  minh D8. `E_AUTH` cấp tín hiệu mở CB-01 (khi cờ breaker bật) và hook `admin_alert`. Chỉ lỗi phía Meta (`E_AUTH`,
  `E_META_VALIDATION`, `E_META_SERVER`, `E_TIMEOUT`) được đếm cho CB-01/CB-02 (**đề xuất**); rate limit đã có backoff riêng.
- **Hàng ưu tiên 5 bậc (FR-9.8)**: (1) bảo vệ và rollback, (2) đường nóng, (3) CR đã duyệt khác, (4) đường lạnh/audit, (5)
  backfill; cùng bậc FIFO (`heapq` theo `(priority, seq)`). Bậc cao vẫn được gửi trước khi quota không đủ cho bậc thấp. Hàng
  trong bộ nhớ ở D4; bền vững qua `meta_workflow_jobs` thuộc D7 (**đề xuất**).
- **Thứ tự kiểm trước khi gửi**: K0 env → cờ ghi → kill switch (khi cờ kill switch bật) → breaker (khi cờ breaker bật) → 30
  giây/đối tượng → điểm quota → gửi qua transport/mock. Sau khi gửi: trừ điểm, cập nhật mốc 30 giây, phân loại lỗi, cấp tín
  hiệu breaker. Ghi `meta_api_calls` chỉ khi `persist_calls=True` (dùng lại `_persist`, không ghi token).
- Cổng pilot GĐ2 (`PTT_META_CAMPAIGN_WRITE_STUB`, `PTT_META_CAMPAIGN_WRITE_PILOT*`) không đổi, vẫn là cổng của D7.

Test: `tests/test_meta_agent_gd3_d4_write_gateway.py` (19 test): cờ TẮT → `WriteGatewayDisabled` và `read_graph` không đổi;
cửa sổ 300 giây đọc 1/ghi 3, không gửi khi sẽ vượt, điểm hết hạn sau 300 giây; header giả hiệu chỉnh, header hỏng bỏ qua; 30
giây chặn lần ghi thứ hai kể cả rollback, đủ 30 giây thì cho; phân loại 80004, 4, 613/4841018, 613 trơn, 190, 5xx, timeout;
backoff + dead-letter; 5 bậc ưu tiên và FIFO; `E_AUTH` mở CB-01; đồng hồ tiêm vào; không có kết nối mạng.

---

## Phần D — Policy Engine bước 2 & 10, AC-29, test (Commit 4: `da95f320`)

### D1. `_step_breaker` (bước 2) và `_step_quota` (bước 10) — `ptt_meta/meta_policy.py`

- `simulate_policy` gọi `_step_breaker(action, ctx, stage=stage)` và `_step_quota(action, ctx, stage=stage)`; các bước khác
  không đổi.
- `_step_breaker`, cờ `PTT_META_AGENT_BREAKERS_ENABLED` TẮT: trả đúng WARN cũ từng ký tự. BẬT: gọi `evaluate_breakers` với
  `tenant_id`, `ad_account_id`, `object_id`, `campaign_id`, `action`, `source`, `is_protective`, `ctx["breaker_store"]`.
  - Bị chặn → `FAIL` rule `WRITE_BREAKER` kèm `breaker_codes`, `reason_code`, `effect`, và `on_hold=True` khi `E_BREAKER_OPEN`.
    Fail-closed `E_BREAKER_STATE_UNKNOWN` cũng là `FAIL`.
  - Stage `create` + nguồn `human` + `E_BREAKER_OPEN` → `WARN` + `on_hold=True` (tạo được CR nhưng chờ, giống D3, **đề xuất**).
  - CB-09 với nguồn human ("tăng chi tiếp theo cần người duyệt") → `WARN` + `require_approval=True` (**đề xuất**).
  - Không có breaker chặn → `PASS`.
- `_step_quota`, cờ `PTT_META_AGENT_WRITE_GATEWAY_ENABLED` TẮT: trả đúng WARN cũ từng ký tự. BẬT: hỏi
  `ctx["write_gate"].precheck_slot(...)` (không gửi lệnh).
  - Hết điểm hoặc chưa đủ 30 giây → `WARN` + `reason_code` (`E_QUOTA_EXHAUSTED`/`E_EDIT_TOO_SOON`) + `retry_at` + `on_hold=True`:
    xếp hàng theo ưu tiên, không từ chối hẳn (**đề xuất**).
  - Thiếu gate/tenant/ad account → `WARN` + `on_hold=True`.
  - Còn đủ → `PASS`.
- Hai cờ độc lập: chỉ bật một cờ thì bước kia vẫn WARN cũ (có test).
- **Snapshot D3**: `tests/fixtures/gd3_d4_policy_snapshot_d3.json` gồm 8 action mẫu sinh từ mã D3 (`7af59401`). Với mọi cờ
  TẮT, JSON `simulate_policy` của D4 giống từng ký tự.

### D2. AC-29 (0 LLM)

`tests/test_meta_agent_gd3_d0_no_llm.py`: thêm `circuit_breaker*.py` vào `PY_PATTERNS`, khẳng định `ptt_meta.circuit_breakers`
và `ptt_meta.write_gateway` nằm trong tập quét, và `ptt_meta.gateway`, `ptt_meta.meta_policy`, `ptt_meta.circuit_breakers`,
`ptt_meta.write_gateway` đều có `llm_paths == []`.

### D3. Test policy

`tests/test_meta_agent_gd3_d4_policy.py` (7 test): snapshot D3; cờ độc lập; breaker chặn → FAIL/on_hold, human stage create →
WARN on_hold; CB-09 → cần duyệt; store lỗi → fail-closed; quota hết và 30 giây → WARN on_hold; thiếu gate → WARN on_hold.

### D4. Test trên Postgres tạm — `tests/test_meta_agent_gd3_d4_db.py` (9/9 PASSED, chạy lặp 2 lần liên tiếp đều xanh)

Chỉ chạy khi có `PTT_META_GD3_D4_TEST_DATABASE_URL`; kiểm tên DB chứa `test`, cổng khác 5432/5433, đã có migration
`gd3-d1`, `gd3-d2`, `gd3-d3`; không đặt biến thì skip. Postgres 16.16 tạm ở `127.0.0.1:55449`, thư mục `/tmp/pgd4`.

| Test | Kiểm |
|---|---|
| `test_no_gd3_d4_sql_file` | Không có file SQL `gd3-d4` nào trong repo |
| `test_store_round_trip_open_half_open_closed_keeps_meta` | `PostgresCircuitBreakerStore` dưới role `gd3_d4_rls_app` (LOGIN NOSUPERUSER NOBYPASSRLS): open → half_open → closed, cùng `id`, `opened_at` giữ, `meta` giữ `history`/`closed_at`; tenant B không thấy |
| `test_tenant_isolation_and_evaluate_on_postgres` | Tenant A/B tách biệt; `evaluate_breakers` chặn đúng tenant; 3 lỗi `E_AUTH` ở 3 ad account → `[CB-01], [CB-01], [CB-01, CB-02]` |
| `test_raw_rls_checks_and_unique_index` | Không đặt `app.tenant_id` → đọc 0 dòng, INSERT bị `InsufficientPrivilege`; CHECK `breaker_code`/`state` từ chối giá trị lạ; unique `idx_meta_circuit_breakers_scope_code` |
| `test_strict_rls_unchanged_and_no_bypassrls_role` | `meta_circuit_breakers`, `meta_kill_switches` vẫn ENABLE + FORCE với policy cũ; không role nào có `rolbypassrls` mà không phải superuser |
| `test_schema_unchanged_by_d4_code` | Snapshot schema (bảng, cột, index, constraint, policy, trigger, hàm) trước và sau khi chạy mã D4 giống hệt; vẫn có `ptt_meta_k0_active` |
| `test_superuser_owner_passes` | Migration D3 chạy bằng superuser → `verify_k0_function_owner` `ok=True` |
| `test_non_superuser_owner_fails_and_function_goes_blind` | Trong `BEGIN … ROLLBACK`: tạo role tạm `gd3_d4_fn_owner_tmp` NOSUPERUSER NOBYPASSRLS, `ALTER FUNCTION … OWNER TO` role đó, bật K0 ở tenant nền tảng, role ứng dụng gọi hàm từ tenant B nhận **false** → `verify` `ok=False`, `reason=owner_bound_by_force_rls`. Sau ROLLBACK role và dòng K0 biến mất, `verify` lại `ok=True` |
| `test_resweep_halt_clear_parent_campaign_and_breaker_hold` | Hồi quy D3 trên Postgres: gọi lại `activate` K3 giữ CR SCHEDULED sót + gắn halt CR EXECUTING; tắt + resume → xoá halt, CR vẫn EXECUTING; K5 campaign cha giữ CR adset agent, không giữ CR human; `hold_crs_for_breaker` ghi `reason='breaker:CB-01'` vào `meta_workflow_steps` |

Ghi chú khi chạy: bảng `campaign_write_requests` (có từ trước GĐ3) dùng policy "mềm", chỉ tách tenant khi
`app.meta_tenant_rls = 'on'`. Test chéo tenant trên bảng này bật cờ đó cục bộ trong transaction. D4 không đổi policy này.

Test DB D2 (catalog chưa có `ptt_meta_k0_active`) chạy trên DB chỉ áp tới D2 (`rnosai_d2_test`) trong lượt pytest có DB bên
dưới, như D3 đã làm.

### D5. Lệnh đã chạy và kết quả

Dựng DB tạm (cổng 55449, mọi tên DB có `test`):

```bash
initdb -D /tmp/pgd4 -A trust -U postgres -E UTF8 --no-locale
pg_ctl -D /tmp/pgd4 -l /tmp/pgd4/postgres.log -o "-p 55449 -h 127.0.0.1 -k /tmp/pgd4" start
# áp 239/243 file docs/specs + deploy/sql trước GĐ3 (bỏ .down.sql, rollback, file GĐ3; 3 file vẫn lỗi như D1–D3) + file index ad-insights
# seed docs/qa/gd3-d1/seed-old-crs.sql → rnosai_base_test
# rnosai_d1_test (+3 migration D1) → rnosai_d2_test (+D2) → rnosai_d3_test (+D3) → rnosai_d4_test (bản sao D3)
PTT_META_GD3_D4_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55449/rnosai_d4_test \
  python3 -m pytest tests/test_meta_agent_gd3_d4_db.py -v
```

So sánh chạy **lần lượt** (không song song) trên worktree D3 (`7af59401`) rồi D4, mỗi lượt tạo lại DB từ template. Dung lượng
trống trước khi chạy: 18 GiB.

```bash
pytest tests/test_meta_agent*.py      # có DB: PTT_META_TENANT_TEST_DATABASE_URL + GD3_D1/D2/D3(/D4)_TEST_DATABASE_URL
pytest tests/test_meta_agent*.py      # không DB
pytest tests/test_meta_studio*.py
cd services/ptt-crm-api && npx jest --maxWorkers=4   # có DB
cd services/ops-web && npx vitest run
npx tsc --noEmit -p tsconfig.json     # ptt-crm-api, ops-web, portal-web (sau đó khôi phục tsbuildinfo)
```

### D6. Bảng so sánh D3 vs D4

| Bộ test | D3 (`7af59401`, chạy lại lần này) | D4 | Chênh lệch |
|---|---|---|---|
| pytest `test_meta_agent*` có DB | 7 failed / 384 passed / 1 skipped | 7 failed / 452 passed / 1 skipped | +68 test mới đạt, 7 lỗi cũ giống hệt |
| pytest `test_meta_agent*` không DB | 2 failed / 322 passed / 68 skipped | 2 failed / 382 passed / 76 skipped | +60 đạt, +8 skip (test DB D4), 2 lỗi cũ giống hệt |
| pytest `test_meta_studio*` | 49 passed | 49 passed | = |
| Jest `ptt-crm-api` (có DB) | 28 suite / 32 test lỗi, 6296 đạt, 10 skip | 28 suite / 32 test lỗi, 6296 đạt, 10 skip | = (danh sách test lỗi giống hệt) |
| Vitest `ops-web` | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | = (danh sách file lỗi giống hệt) |
| tsc `ptt-crm-api` / `ops-web` / `portal-web` | 37 / 0 / 0 | 37 / 0 / 0 | = (37 lỗi `ptt-crm-api` giống từng dòng) |

Không có lỗi "socket hang up" ở `meta-insights.http.spec.ts` trong cả hai lượt Jest, nên không cần chạy riêng.

Danh sách test pytest lỗi giống hệt giữa D3 và D4, đều có từ trước GĐ3:
`test_meta_agent_audit_log` (chain break), `test_meta_agent_audit_stub` (default sink), `test_meta_agent_brand_kb` (2 test chéo
tenant), `test_meta_agent_gd2_c9` (PDF), `test_meta_agent_sac`, `test_meta_agent_tenant_scope` (up/down/up). Không DB: chỉ
`audit_stub` và `gd2_c9`. D4 không đổi gì trong `services/` (`git diff 7af59401 -- services` rỗng).

Test mới D4 (68): `test_meta_agent_gd3_d4_breakers.py` 23, `test_meta_agent_gd3_d4_write_gateway.py` 19,
`test_meta_agent_gd3_d4_part_a.py` 10, `test_meta_agent_gd3_d4_policy.py` 7, `test_meta_agent_gd3_d4_db.py` 9. Thêm assertion
AC-29 trong `test_meta_agent_gd3_d0_no_llm.py`.

### D7. Dọn dẹp Postgres tạm

Đã dừng Postgres tạm (`pg_ctl -D /tmp/pgd4 stop -m fast`, cổng 55449 không còn lắng nghe) và xoá thư mục dữ liệu
`/tmp/pgd4`. Worktree D3 vẫn sạch; file `tsconfig.tsbuildinfo` của `ops-web`/`portal-web` đã được khôi phục sau tsc.

---

## Đề xuất / câu hỏi cần anh duyệt

1. **Cỡ mẫu tối thiểu cho tỷ lệ lỗi 20% của CB-01** (`circuit_breaker.meta_errors_ad_account.error_rate_min_writes`). Nếu
   không có, lần ghi lỗi đầu tiên (1/1 = 100%) đã mở CB-01. Spec không cho số → để **null**, tức là chưa đánh giá luật tỷ lệ;
   CB-01 vẫn mở theo 5 lỗi liên tiếp và `E_AUTH`. Anh chọn số (ví dụ 10 lệnh ghi/15 phút) hoặc bỏ luật tỷ lệ?
2. Các ngưỡng spec chưa cho số, đang để null và **không tự mở breaker**: CB-02 `server_errors_15m` ("5xx/timeout tăng vọt"),
   CB-03 `data_conflict_rounds` ("kéo dài") và `normal_rounds_to_close` ("N vòng"), CB-04 `hot_sync_max_minutes`, CB-05
   `rollback_rate_pct` và `agent_crs_per_hour`, CB-10 `signal_quality.emq_min_for_scale` / `coverage_min_for_scale_pct` /
   `internal_match_key_min_pct` (chỉ đánh giá khi tenant đã đặt ngưỡng).
3. Khối Phụ lục A `circuit_breaker`, `ad_rejection`, `signal_quality` nằm trong `DEFAULT_PARAMS` của `circuit_breakers.py`
   thay vì `policy_params.py` (tránh đổi hành vi GĐ2). Có chuyển sang `policy_param` ở D5 không?
4. Giá trị `scope`: `tenant`, `ad_account`, `object` (spec không định nghĩa). Không dùng `platform` ở D4.
5. **CB-02 toàn nền tảng dưới RLS nghiêm**: D4 chỉ có CB-02 theo tenant. Chọn (a) dòng CB-02 ở tenant nền tảng + hàm
   `SECURITY DEFINER` nhỏ kiểu `ptt_meta_k0_active()` (cần migration, chủ hàm superuser như đính chính #4), hay (b) giữ CB-02
   theo tenant?
6. Mốc thời gian và bộ đếm của breaker lưu trong `meta` (không có cột `closed_at`/`half_open_at`). Có cần cột riêng không
   (cần migration)?
7. Fail-closed `E_BREAKER_STATE_UNKNOWN` khi cờ breaker bật mà không đọc được trạng thái (thêm vào Phụ lục D?).
8. Tác động hạ cấp: `downgrade_l0` (CB-04) chặn ghi agent/playbook; `downgrade_l1` (CB-05, CB-11) buộc agent qua người duyệt;
   tín hiệu `downgrade` cho D10.
9. CB-09 với nguồn human → `WARN` + `require_approval`; agent/playbook → chặn.
10. `_step_breaker` stage `create` + human → `WARN` + `on_hold` (giống D3); `_step_quota` hết điểm / 30 giây → `WARN` +
    `on_hold`, không `FAIL`.
11. Gateway ghi đặt ở mô-đun mới `ptt_meta/write_gateway.py` thay vì sửa `ptt_meta/gateway.py`; sổ điểm ghi tách riêng khỏi
    `_quota` của đường đọc.
12. 613 không có subcode 4841018 → `E_RATE_LIMIT`; HTTP 5xx → mã nội bộ mới `E_META_SERVER`; chỉ lỗi phía Meta được đếm cho
    CB-01/CB-02.
13. `MAX_ATTEMPTS = 5` trước dead-letter (spec không cho số); chỉ tính lần gửi thật, lần bị từ chối trước khi gửi (30 giây,
    quota) không tính.
14. Tuỳ chọn `edit_gap_seconds` của `MetaWriteMock` (mặc định tắt). Có nên đổi mặc định mock sang đúng spec (613/4841018 =
    30 giây) và chuyển giới hạn "4 lần đổi ngân sách/giờ" sang mã khác ở D7 không?
15. Audit `kill_switch.activated` với `already_active=True` chỉ khi lần gọi lại xử lý thêm CR.
16. Mã lỗi Meta và tên trường header usage cần xác nhận với phiên bản Graph API đang dùng trước pilot.
17. Trước khi deploy D3: xác nhận role chạy migration production là superuser, rồi chạy `verify_k0_function_owner`.

---

## Xác nhận an toàn

- Không merge, không deploy, không đụng server hay DB production (`rs.pttads.vn`, `portal.pttads.vn`, cổng 5432/5433). Mọi
  test DB chạy trên Postgres tạm cổng 55449, tên DB đều có `test`.
- Không sửa, không amend, không force-push `feat/meta-agent-gd3-d3`, `-d2`, `-d1`, `-d0`, `main` hay các nhánh `C0–C24`.
- Không sửa migration D0–D3 và các file `.down.sql` của chúng; D4 không thêm migration.
- Tất cả 16 cờ `PTT_META_AGENT_*` / `NEXT_PUBLIC_PTT_META_AGENT_*` và `PTT_META_AGENT_KILL_K0` vẫn mặc định **TẮT**. Khi cờ
  TẮT, `simulate_policy` giống D3 từng ký tự và `read_graph` không đổi.
- Không ghi Meta, không gọi Meta API thật, không gọi LLM thật, không mở kết nối mạng trong test, không có route/API mới, không
  bật worker nền.
- Không tạo hay cấp `BYPASSRLS`; không nới policy RLS nghiêm. Role tạm `gd3_d4_fn_owner_tmp` (NOSUPERUSER NOBYPASSRLS) chỉ tồn
  tại trong transaction được ROLLBACK trên DB test.
- Không đọc, in, log hay commit secret, `.env*`, `database.db`, `html-templates*` hay tài liệu khách hàng.
