# S2-3 — Đường ghi Meta thật có kiểm soát cho L1 core (pilot theo allowlist ad account)

Nhánh `feat/meta-agent-s2-3-real-meta-pilot`, tách từ `origin/main` sau khi merge PR #85. Draft PR, chưa merge, chưa deploy, chưa bật cờ nào.

**Tóm tắt:** PR mở một đường ghi Meta Graph API thật cho L1 core (ngân sách ±10%, PAUSED/ACTIVE, name, url_tags), chỉ chạy khi bật đồng thời
cờ mới `PTT_META_AGENT_GD3_REAL_WRITE_ENABLED`, `PTT_META_CAMPAIGN_WRITE_PILOT=1`, `PTT_META_CAMPAIGN_WRITE_STUB=0`, K0 không bật và
allowlist ad account `PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS` không rỗng. Mọi cờ mặc định tắt; khi tắt, hành vi y hệt `main` (pytest,
Jest, Vitest, portal, tsc giống hệt baseline). Không test nào gọi Meta thật: mọi request đi vào HTTP server giả trên 127.0.0.1. Pilot
**chưa chạy**; hướng dẫn diễn tập ở cuối báo cáo.

## Bước 0

- PR #85 (S2-1b + S2-2) đã merge bằng `gh pr merge 85 --merge` (không squash, không rebase, không `--admin`).
- `origin/main` sau merge: `ab53ed920c17be86410915c9e9048a7780086b28`, hai cha `b6a6f88b` (merge #84) và `95996825` (đỉnh #85).
- `git merge-base --is-ancestor 95996825 origin/main`: đạt.
- Nhánh mới tạo bằng `git worktree add` (không chuyển nhánh ở working tree chính).
- Số dòng khảo sát kiểm lại trên `ab53ed92`, khớp với prompt: `campaign_write_allowed` 38, `apply_daily_budget` 55;
  `executor._mock_of` 159, gọi ở 460 / 868 / 996, `cr_rollback` 672; pilot gate 561 và 897; `_run_items` 660; `_mark_dispatching` 756;
  `classify_write_error` 107; `parse_usage_headers` 183; `TransportResponse` 345; `normalize_ad_account_id` 121;
  `classify_token_scopes` 310; `resolve_meta_write_token` 333; `run_checkpoint` 768 (VERIFIED `window_ended_without_full_data` ở 862);
  `worker_enabled` 74; `run_tenant` 151; `stub_write_gate` 62; `runtime_deps` 221; `build_deps` 1278.

## Thay đổi

### Mục tiêu 1 — cờ, allowlist fail-closed, giới hạn L1

- `agent_flags.GD3_REAL_WRITE = "PTT_META_AGENT_GD3_REAL_WRITE_ENABLED"` và `gd3_real_write_enabled()`. Mặc định 0, nằm ngoài `CATALOG`
  16 cờ GĐ3 (test kiểm cả hai).
- `campaign_write`:
  - `pilot_ad_accounts()` chuẩn hoá từng phần tử bằng `normalize_ad_account_id` (`act_123` và `123` là một), bỏ phần tử không có chữ số.
  - `pilot_ad_account_allowed()` trả `pilot_ad_accounts_empty` hoặc `ad_account_not_in_pilot`.
  - `real_write_mode(environ)` = cờ mới AND PILOT=1 AND STUB=0 AND K0 không bật AND allowlist không rỗng, đọc từ cùng một nguồn env.
  - `campaign_write_allowed(..., ad_account_id=, environ=)`: khi cờ mới bật thì bắt buộc qua allowlist ad account, rồi mới áp hai danh sách
    client / campaign cũ (AND). Cờ mới tắt thì giữ nguyên hành vi `main`, kể cả lỗ hổng "hai danh sách rỗng là cho phép" (test chứng minh).
  - Executor truyền `external_account_id` của CR vào cả hai chỗ pilot gate (claim và `resume_held`). Bị chặn → CR `ON_HOLD` với lý do trên.
- `real_write_pilot.py` (mới), chỉ áp dụng khi `real_write_mode`, kiểm ở transport ngay trước khi gửi, fail closed:
  - Chỉ trường trong `WRITE_FIELDS`. `status` chỉ `PAUSED` / `ACTIVE`. Action chứa `draft` / `audience` (D11 / D12) bị từ chối
    `l1_action_not_allowed`; ngoài ra D11 / D12 vốn đi qua gateway riêng có fake transport, không bao giờ tới `GraphWriteTransport`.
  - Ngân sách: `|mới − hiện tại| / hiện tại ≤ 10%` (tính bằng `Decimal`). Không đọc được giá trị hiện tại hoặc hiện tại ≤ 0 →
    `l1_budget_current_unreadable`. Vượt → `l1_budget_change_over_limit`. CR `source='rollback'` chỉ được miễn trần 10%; vẫn qua allowlist,
    K0, K3, breaker.
  - Tối đa 5 CR ghi thật / ngày / ad account, theo `account_timezone` của CR, đếm trên `campaign_write_requests` (legacy RLS + tenant_id).
    Rollback không tính. CR thứ 6 → `ON_HOLD` với `pilot_daily_limit_reached`. Cách đếm chặt hơn đề bài: tính CR có `executed_at` trong ngày,
    CR có `meta_response.execution.finished_at` trong ngày (kể cả CR FAILED sau khi đã gửi) và CR đang `EXECUTING`. Không đọc được ngày /
    đếm lỗi → giữ CR (`pilot_day_unknown` / `pilot_daily_count_failed`).
  - Giờ cấm 00:00–06:00 và duyệt tay L1 vẫn đi qua policy hiện có; có test ở chế độ ghi thật cho cả hai.

### Mục tiêu 2 — transport và reader thật

- `graph_write_transport.GraphWriteTransport` (mới):
  - `POST {base}/{graph_api_version()}/{object_id}`, urllib, timeout 30, không retry. Body `application/x-www-form-urlencoded` gồm
    `{field: value, access_token: token}`; token không bao giờ nằm trong URL. Không log URL / body; lỗi chỉ log mã.
  - Kiểm lại trước mỗi lần gửi, theo thứ tự: `real_write_mode` → allowlist ad account → `campaign_write_allowed` → phiên bản Graph →
    định dạng object id / field → CR phải đang `EXECUTING` cùng ad account và client (khoá dòng CR trong tenant) → giới hạn 5 CR/ngày →
    tài khoản (ACCOUNT_SQL + TOKEN_COLUMNS của `draft_campaigns`, legacy RLS, tenant + client của CR) → `resolve_meta_write_token(purpose=
    "write")` → luật L1 (giá trị hiện tại đọc qua `GraphReader`). Sai bất kỳ bước nào → `MetaWriteResult(ok=False, error=<mã>)`, không có
    HTTP, item `failed` với mã đó.
  - Trả `TransportResponse(status, body, headers)` để gate đọc usage qua `parse_usage_headers`. Body `{"success": true}` hoặc có `id` là
    thành công; body khác → 502 `unexpected_body` (gate xếp vào lỗi server → `unknown`). Lỗi mạng / timeout → `TimeoutError` → `unknown`.
- `write_gateway.classify_write_error`: thêm mã Meta 17 và 32 vào nhóm `E_RATE_LIMIT` (cùng 4 và 80004). Phân loại cũ không đổi
  (613 vẫn rate limit, 613 + 4841018 vẫn `E_EDIT_TOO_SOON`).
- `graph_reader.GraphReader` (mới): `GET {base}/{version}/{object_id}?fields=<field>`, token đọc qua `resolve_meta_access_token(purpose=
  "read")` đặt ở header `Authorization: OAuth …`, timeout 30, không retry. Phải gắn tenant (`for_tenant`); tài khoản của đối tượng lấy từ
  item CR của chính tenant đó (không thấy / nhiều tài khoản → lỗi). Meta báo không tồn tại (100 / 33) → `(False, None)`; lỗi khác →
  `GraphReadError(<mã>)`. Không dùng `gateway.read_graph` vì nó đặt token trong query và trả `E_QUOTA_EXHAUSTED` khi tier không phải
  limited / full mà không có `PTT_META_GATEWAY_QUOTA_POINTS`.
- `executor._mock_of(gate, environ)`: với mock giữ nguyên. Gate có transport chỉ được nhận khi transport là `GraphWriteTransport` (kiểm
  kiểu cụ thể) VÀ `real_write_mode` đúng; ngược lại vẫn `write_transport_not_allowed`. Áp dụng cho cả 4 chỗ gọi.
- Executor ở chế độ ghi thật: AC-9 đọc giá trị hiện tại qua `GraphReader` (không mock, không stub DB). Đọc lỗi → item `waiting`
  `E_GRAPH_READ_FAILED`, CR chờ lượt sau, không gửi. Đối tượng không tồn tại → item `failed` `E_NOT_FOUND`. Timeout / 5xx → `unknown` như cũ,
  verify đọc lại, không gửi lại. Item còn `dispatching` khi CR được chạy lại (tiến trình chết giữa chừng) → `unknown` `E_RESUMED_UNKNOWN`,
  không gửi lại.
- `cr_api_runtime.runtime_mode()`: `stub` (S2-1), `real` (S2-3) hoặc `off`. Cờ stub runtime và cờ ghi thật cùng bật là mâu thuẫn: không
  bao giờ dựng transport thật, log cảnh báo, dùng stub nếu stub bật đủ điều kiện, không thì `off`. `runtime_deps` / `build_deps`: `real` →
  `real_write_gate` (transport thật) + `GraphReader`.
- `gd3_worker`: `worker_enabled` = cờ worker AND (stub runtime OR `real_write_mode`). `run_tenant` ở chế độ ghi thật dùng `real_write_gate`,
  reader của transport gắn tenant, và metrics từ `daily_performance`.

### Mục tiêu 3 — CLI `python -m ptt_meta.token_scopes_sync`

- `--tenant-id --client-id --external-account-id (--scopes a,b | --from-debug-token) [--new-token] [--apply]`. Mặc định dry-run.
- Token không bao giờ qua argv: `--new-token` đọc từ stdin (pipe) hoặc `getpass`. Không có `--new-token` thì dùng token đã mã hoá sẵn
  (chỉ `--from-debug-token` cần đến nó).
- `--from-debug-token` gọi `GET /debug_token` một lần, chỉ khi người vận hành chạy tay. Test luôn dùng fake transport. Lưu ý: `input_token`
  là tham số query theo thiết kế của endpoint này; access token nằm ở header.
- `--apply`: `UPDATE client_channel_accounts SET token_scopes = …[, access_token_encrypted = encrypt_token_versioned(…)]` lọc theo
  tenant_id + client_id + channel `meta` + ad account, dưới legacy RLS. Ghi audit `token_scopes.sync` không có token.
- Chỉ in `ad_account= scope_class= key_id= rows= mode=` hoặc `error=<mã>`. Không in token, blob hay khoá.
- Không nới `classify_token_scopes` / `resolve_meta_write_token`. **Pilot bắt buộc bật `PTT_META_AGENT_TOKEN_ROTATION_ENABLED=1`**:
  `resolve_meta_write_token` từ chối khi cờ này tắt (`token_rotation_disabled`).

### Mục tiêu 4 — quota, tier, verify

- `real_write_runtime.RealQuotaSource`: điểm quota đọc từ `campaign_write_requests.meta_response.execution.items` của (tenant, ad account),
  mọi item đã hoặc đang gửi (`dispatching`, `applied`, `failed`, `unknown`, `waiting` có `attempts ≥ 1`), nhân `WRITE_POINTS` theo số lần,
  mốc thời gian `finished_at` / `executed_at` / `started_at` (CR đang `EXECUTING` tính ở thời điểm hiện tại), cửa sổ 300 giây.
- `RealQuotaLedger`: không dùng max đơn thuần. Lấy tổng DB nếu nó ≥ phần RAM của chính tiến trình (DB đã gồm mọi lần gửi của tiến trình),
  ngược lại lấy phần RAM; sau đó luôn cộng thêm điểm không thuộc ghi (calibrate từ header Meta). Đọc DB lỗi → cộng điểm "hết quota".
  Không cần GRANT INSERT `meta_api_calls`.
- `access_tier`: đọc `meta_ad_account_settings.access_tier` qua `client_channel_accounts.id = client_channel_account_id` + tenant_id, dưới
  SAVEPOINT. Chỉ nhận `limited` / `full`; thiếu dòng, giá trị khác, lỗi đọc, thiếu quyền SELECT → `limited`, không làm hỏng giao dịch của
  bên gọi.
- `daily_performance_metrics(repo)`: provider cho `metric_verdict`. Đọc `daily_performance` (legacy RLS + tenant_id + client_id +
  ad account + cấp đối tượng của CR: campaign / adset / ad), lấy N ngày trọn vẹn theo giờ địa phương sau `executed_at` (N = số ngày kết thúc
  trước mốc checkpoint) và N ngày trọn vẹn trước đó. Thiếu ngày nào hoặc đọc lỗi → `None` (thiếu dữ liệu).
- `cr_verify.run_checkpoint`: ở chế độ ghi thật, checkpoint cuối cửa sổ mà không phải mọi checkpoint đều `stable` → **không** sang
  `VERIFIED`: giữ `MONITORING`, `verification_status` giữ `pending` (hoặc `degraded` nếu đã drift), ghi `verified_note` với
  `why=real_write_insufficient_data_or_drift`. Chế độ stub giữ hành vi cũ.

## Kiểm thử

### Test mới

- `tests/test_meta_agent_s2_3_real_write.py` — 44 test, bộ nhớ + HTTP giả 127.0.0.1:
  - cờ mới mặc định 0 và ngoài CATALOG; từng điều kiện thiếu (cờ, PILOT, STUB=1, K0, allowlist rỗng, ad account ngoài danh sách,
    `act_` so với số) → không có request HTTP nào; `campaign_write_allowed` không đổi khi cờ tắt;
  - ngân sách ≤ 10% (đọc rồi ghi) và > 10% (không POST); AC-9 conflict với giá trị trên Meta; pause / resume; name / url_tags; đọc lại;
    đối tượng không tồn tại; đọc lỗi → chờ; token chỉ `ads_read` → `token_not_write_capable`; cờ rotation tắt;
  - transport kiểm lại ngay trước khi gửi; D11 / D12 không đi đường thật; quá 5 CR/ngày; giờ cấm; duyệt tay;
  - timeout / 5xx / body không rõ → `unknown`, không gửi lại; item `dispatching` khi chạy lại → không gửi lại; mã 17 / 32 / 80004 / 613 /
    613+4841018; tenant B không dùng token / dữ liệu tenant A; K0 và K3 chặn rollback trước transport;
  - quota: đếm cả item lỗi và đang dở, đếm xuyên gate, phần RAM được cộng chứ không lấy max, đọc lỗi = hết quota; tier mặc định limited;
  - worker: checkpoint cuối không đủ dữ liệu giữ `MONITORING` / `pending`; rollback đi đường thật → `ROLLED_BACK`; K0;
  - quét log và store không thấy token.
- `tests/test_meta_agent_s2_3_db.py` — 15 test trên Postgres, role app `LOGIN NOSUPERUSER NOBYPASSRLS`, RLS thật:
  - ghi thật với token đọc và giải mã từ `client_channel_accounts`; tenant B không thấy tài khoản / đối tượng của tenant A; token
    `ads_read`; ad account ngoài danh sách; CR thứ 6 trong ngày bị giữ (đếm bằng SQL);
  - quota từ các lần thực thi đã lưu (cả item lỗi), cách ly tenant, hết cửa sổ thì về 0;
  - `access_tier`: không có quyền SELECT → limited và giao dịch vẫn dùng được; có quyền tạm thời: không dòng / `standard` / NULL → limited,
    `full` → full, tenant B → limited;
  - `build_deps` chế độ thật (allowlist rỗng → không gate; có allowlist → `RealWriteQuotaGate` + `GraphWriteTransport` + `GraphReader`;
    hai cờ runtime cùng bật → không transport);
  - worker chế độ thật: đề xuất → duyệt qua API → `MONITORING` (1 POST) → 12 ngày sau vẫn `MONITORING` / `pending`; K0 và cờ tắt không ghi gì;
  - `daily_performance_metrics`: số liệu trước / sau theo ngày trọn vẹn, lọc tenant / client / ad account / cấp, thiếu ngày → `None`;
  - CLI: dry-run không ghi; `--apply` ghi scope và token mới mã hoá (`key_id=s23k1`, giải mã ra đúng token), tenant B không đổi; 
    `--from-debug-token` qua fake transport; lỗi `scopes_invalid` / `account_not_found` / `token_empty`; không có tham số `--token`;
    stdout, log và audit không có token;
  - quét `campaign_write_requests`, `change_request_items`, `meta_workflow_steps`, `meta_agent_audit_log`, `meta_policy_evaluations`,
    `meta_change_verifications`, `meta_api_calls`, `notification_outbox`, `change_request_approvals` và log: không có token;
  - quyền bảng (bên dưới), schema trước / sau không đổi, role app không BYPASSRLS, không có file `.sql` S2-3.
- Hỗ trợ: `tests/meta_agent_s2_3_support.py` (FakeGraph trên 127.0.0.1 cổng ngẫu nhiên, token giả `FAKE-S23-…`, key ring test).

### Hai lượt chạy tuần tự

Postgres tạm `127.0.0.1:55490`, mọi DB có chữ `test`, dựng từ migration của repo; mỗi bộ DB dùng một bản sao mới của template. Chạy từng
lệnh một trên commit `83636d9d`.

| Bộ | Lượt 1 | Lượt 2 |
|---|---|---|
| S2-3 bộ nhớ `test_meta_agent_s2_3_real_write.py` | 44 passed | 44 passed |
| S2-3 DB `test_meta_agent_s2_3_db.py` | 15 passed | 15 passed |
| S2-2 `test_meta_agent_s2_2_worker.py` / `_db.py` | 29 / 19 passed | 29 / 19 passed |
| S2-1 `test_meta_agent_s2_1_stub_wiring.py` / `_db.py` | 23 / 13 passed | 23 / 13 passed |
| E2E `meta-gd3.cr-api.e2e.spec.ts` | 28/28 | 28/28 |
| NFR-R.5 `test_meta_agent_gd3_safety.py` | 37 passed | 37 passed |
| AC-29 `test_meta_agent_gd3_d0_no_llm.py` | 7 passed | 7 passed |
| Snapshot D3 (`-k snapshot`, 5 file) | 6 passed | 6 passed |
| `d13_api` / `d13_db` | 31 / 15 passed | 31 / 15 passed |
| `d8_*` (db, review_d7, rollback, verify) | 67 passed | 67 passed |
| D9 tokens `test_meta_agent_gd3_d9_tokens.py` | 29 passed | 29 passed |
| Jest `recommendations.*` (`.pg.spec` trên DB rỗng) | 64/64 | 64/64 |

### So với baseline `origin/main` (worktree tạm tách rời tại `ab53ed92`, chạy tuần tự)

| Bộ | main | S2-3 | Danh sách lỗi |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB | 7 failed / 1205 passed / 1 skipped | 7 failed / 1264 passed / 1 skipped | giống hệt |
| pytest `test_meta_agent*.py` không DB | 2 failed / 957 passed / 254 skipped | 2 failed / 1002 passed / 268 skipped | giống hệt |
| Jest (toàn bộ, 4 worker) | 32 failed / 6333 passed / 38 skipped | 32 failed / 6333 passed / 38 skipped | giống hệt |
| Vitest ops-web | 9 failed / 1793 passed | 9 failed / 1793 passed | giống hệt |
| portal test:unit | 103 passed | 103 passed | giống hệt |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | giống hệt |

- Lỗi pytest có sẵn: `audit_log`, `audit_stub`, `brand_kb` ×2, `gd2_c9` (PDF), `sac`, `tenant_scope`. Không DB chỉ còn `audit_stub` và
  `gd2_c9`.
- Chênh lệch số pass: +59 có DB (44 + 15 test mới); +45 không DB (44 bộ nhớ + `test_no_s2_3_sql_file`), 14 test DB tự skip khi không có DB.
- `tests/test_campaign_write_workflow.py` cần `temporalio` (chưa cài, có sẵn từ trước) nên không nằm trong các bộ trên.

### Quyền của role app trên các bảng S2-3 dùng (đo trên DB test bằng `has_table_privilege`)

| Bảng | SELECT | INSERT | UPDATE | Dùng cho |
|---|---|---|---|---|
| `client_channel_accounts` | có | không | có | tra tài khoản + token (đọc), CLI `token_scopes_sync` (UPDATE) |
| `campaign_write_requests` / `change_request_items` | có | có | có | luồng CR, đếm 5 CR/ngày, quota |
| `daily_performance` | có | không | không | metrics verify |
| `meta_api_calls` | có | không | không | không cần ghi (quota lấy từ execution items) |
| `meta_ad_account_settings` | **không** | không | không | `access_tier` → luôn `limited` khi chưa cấp quyền |

Đây là quyền của role app trong test (giống `tests/gd3_e2e_seed.py`). PR không đổi GRANT. Khi role app không đọc được
`meta_ad_account_settings`, tier là `limited` (an toàn) và mỗi lần đọc log cảnh báo `access tier read failed: InsufficientPrivilege`.

## Xác nhận ràng buộc

- 0 file `.sql`, không migration, không đổi schema hay GRANT (test DB so schema trước / sau; GRANT tạm trong test được REVOKE ngay).
- Role app không BYPASSRLS. Không LLM, không Zalo thật. AC-29 xanh.
- Không có request nào tới Meta thật trong test: FakeGraph chỉ nghe 127.0.0.1; `block_outbound_network` bật ở mọi test S2-3.
- 16 cờ GĐ3, `PTT_META_AGENT_KILL_K0`, cờ S2-1 / S2-2 giữ mặc định. Cờ mới `PTT_META_AGENT_GD3_REAL_WRITE_ENABLED` và biến
  `PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS` mặc định tắt / rỗng.
- Không in token / secret ra log, stdout, báo cáo hay DB: test quét log, stdout của CLI, 9 bảng và URL của mọi request. Ngoài các thư mục
  test, đã quét cả đầu ra hai lượt chạy: không có token giả nào. Log Postgres tạm chỉ chứa chính câu truy vấn quét token của test (đã xoá).
- Test cũ không bị sửa, nới, xoá hay skip.
- Không push lên main, không deploy, không bật cờ trên server, không cài systemd, không đụng server hay DB production, không đọc `.env`.
- Đã dọn: dừng và xoá Postgres tạm `/tmp/pgs23` cùng log, worktree baseline `.worktrees/s23-baseline`, script tạm; không còn tiến trình
  nghe cổng 55490.

## Câu hỏi mở / giới hạn

1. **`meta_ad_account_settings` chưa có quyền SELECT cho role app**, nên tier luôn `limited` (an toàn, quota thấp nhất). Muốn dùng `full`
   cần GRANT SELECT — là thay đổi GRANT, cần chủ dự án quyết.
2. **Verify ngân sách tăng không có `target_cpa`** trong provider, nên verdict `budget_increase` là "thiếu dữ liệu". Ở chế độ ghi thật CR
   đó sẽ dừng ở `MONITORING` / `pending` sau cửa sổ; người vận hành cần đóng tay. Có cần nguồn `target_cpa` không?
3. **Đếm 5 CR/ngày chặt hơn đề bài**: tính cả CR FAILED đã gửi và CR đang `EXECUTING`. Chọn hướng an toàn; có thể nới nếu cần.
4. **Lượt đọc Graph** (AC-9, đọc lại, đọc giá trị hiện tại cho luật 10%) không tính vào ledger quota ghi.
5. Như S2-2: quy tắc 30 giây / đối tượng (`edit_stamps`) và `blocked_until` vẫn nằm trong RAM của từng gate. Với pilot 1 ad account và
   worker có khoá advisory, rủi ro thấp.
6. `debug_token` đặt `input_token` trong query (thiết kế của endpoint); chỉ dùng khi người vận hành chạy tay.

## HƯỚNG DẪN DIỄN TẬP PILOT (chưa chạy — chỉ để người vận hành làm sau khi PR được duyệt và deploy)

Phạm vi: **1 ad account thử của PTT** (`act_<số>`), 1 client, chỉ L1 core, người duyệt là người thật. Ghi lại thời điểm từng bước.

### 0. Chuẩn bị (mọi cờ S2-3 vẫn tắt)

- Chọn ad account thử `act_<số>` có campaign / adset thử, ngân sách nhỏ. Ghi `tenant_id`, `client_id`, `external_account_id`.
- Có System User token của BM PTT với quyền `ads_read,ads_management` cho đúng ad account đó.
- Môi trường của cr_api và worker cần sẵn: `PTT_META_GRAPH_VERSION` (ví dụ `v21.0`), key ring `PTT_TOKEN_VAULT_KEYS` +
  `PTT_TOKEN_VAULT_ACTIVE_KEY_ID`, `PTT_META_AGENT_TOKEN_ROTATION_ENABLED=1`, `DATABASE_URL` tường minh cho worker.
- Bộ 16 cờ GĐ3 theo cấu hình đã duyệt ở đợt phát hành GĐ3 (PR này không đổi). `PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED` phải **tắt**
  (bật cùng cờ ghi thật thì hệ thống cố ý không dựng transport thật).

### 1. Điền `token_scopes` (và token mới nếu cần)

```bash
# dry-run: chỉ in, không ghi
python -m ptt_meta.token_scopes_sync --tenant-id <T> --client-id <C> --external-account-id act_<số> --scopes ads_read,ads_management
# ghi scope + token mới (token dán vào getpass, hoặc pipe từ trình quản lý bí mật; không đưa token vào argv / lịch sử shell)
python -m ptt_meta.token_scopes_sync --tenant-id <T> --client-id <C> --external-account-id act_<số> \
    --scopes ads_read,ads_management --new-token --apply
```

Kết quả mong đợi: `scope_class=write_capable`, `key_id=<khoá đang hoạt động>`, `rows=1`. Có thể đối chiếu scope thật bằng
`--from-debug-token` (gọi Meta một lần, chạy tay).

### 2. Thứ tự bật cờ (trên tiến trình cr_api và worker, cùng giá trị)

1. `PTT_META_CAMPAIGN_WRITE_STUB=0` và `PTT_META_CAMPAIGN_WRITE_PILOT=1`.
2. `PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS=act_<số>` (chỉ 1 ad account). Có thể thêm `PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS=<C>` để
   chặn kép (AND).
3. `PTT_META_AGENT_GD3_REAL_WRITE_ENABLED=1` — bật cuối cùng. Khởi động lại cr_api.
4. Nếu dùng worker: `PTT_META_AGENT_GD3_WORKER_ENABLED=1`, chạy tay `python -m ptt_meta.gd3_worker --once` (chưa cài timer systemd).

Kiểm tra trước khi ghi: `PTT_META_AGENT_KILL_K0` chưa bật; ad account khác **không** có trong allowlist; giờ hiện tại ngoài 00:00–06:00
theo múi giờ của ad account.

### 3. Kịch bản ghi

- Tạo CR giảm ngân sách 5% cho 1 adset thử (≤ 10%), duyệt tay đủ người theo policy L1, cho executor / worker chạy.
- Mong đợi: 1 POST tới Meta, item `applied`, CR `SUCCESS` → `MONITORING`; đọc lại khớp; Ads Manager thấy giá trị mới.
- Kiểm âm (không được có request tới Meta): CR tăng 15% → `l1_budget_change_over_limit`; CR cho ad account ngoài danh sách → `ON_HOLD`
  `ad_account_not_in_pilot`; CR thứ 6 trong ngày → `ON_HOLD` `pilot_daily_limit_reached`.
- Pause / resume: CR `status=PAUSED` rồi `ACTIVE` trên cùng adset thử.

### 4. Kịch bản rollback

- Với CR đang `MONITORING`: `POST /change-requests/<id>/rollback`, duyệt rollback. Mong đợi: 1 POST khôi phục giá trị cũ, CR gốc
  `ROLLED_BACK`. Rollback được miễn trần 10% nhưng vẫn qua allowlist, K0, K3, breaker, và không tính vào 5 CR/ngày.

### 5. Kịch bản K3 và K0

- K3: `POST /kill-switches/activate` cấp K3 cho `act_<số>`. Tạo / chạy một CR → bị giữ trước transport, không có request tới Meta. Tắt K3
  bằng `/kill-switches/deactivate`.
- K0: đặt `PTT_META_AGENT_KILL_K0=1` (hoặc K0 trong DB). `real_write_mode` tắt ngay, worker trả `k0`, executor không gửi gì.

### 6. Tắt nhanh (theo thứ tự ưu tiên)

1. `PTT_META_AGENT_KILL_K0=1` — dừng mọi ghi ngay.
2. `PTT_META_AGENT_GD3_REAL_WRITE_ENABLED=0` hoặc để trống `PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS` — tắt đường ghi thật (fail closed);
   cr_api quay về không có gate / reader như `main`.
3. Tắt worker: `PTT_META_AGENT_GD3_WORKER_ENABLED=0`.
4. Thu hồi token: chạy lại CLI với `--scopes ads_read --apply` để token mất quyền ghi phía hệ thống.

CR `unknown` / `verify_required` sau khi tắt: đối chiếu tay trên Ads Manager, không gửi lại.

## Rollback của PR

- Tắt `PTT_META_AGENT_GD3_REAL_WRITE_ENABLED` (mặc định đã tắt) là đủ. Gỡ hẳn: `git revert -m 1 <merge commit>`. Không có migration nên
  không cần bước DB nào.
