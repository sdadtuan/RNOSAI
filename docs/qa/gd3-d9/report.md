# GĐ3a D9 — Báo cáo (xoay khoá token, log giải mã, production, tách quyền, bộ đếm Full access)

Nhánh `feat/meta-agent-gd3-d9`, base `feat/meta-agent-gd3-d8` (`17241437`). Ba commit:

1. `8a5652c5` — Phần A: các điểm chốt sau review D8.
2. `a678df49` — Phần B: key_id / envelope, job mã hoá lại, log giải mã, bỏ fallback token thô ở production, tách token đọc / ghi.
3. (commit này) — Phần C: bộ đếm 500 lệnh gọi / 15 ngày, AC-29, test Postgres tạm, báo cáo; kèm 2 sửa lỗi mà test Postgres của Phần C tìm ra (xem mục A.4).

Mọi thứ mới nằm sau cờ `PTT_META_AGENT_TOKEN_ROTATION_ENABLED` (mặc định TẮT). Không migration, không route, không worker / timer, không gọi Meta / LLM thật, không dùng khoá hay token thật.

---

## A. Quyết định đã chốt sau review D8 và cách làm Phần A

| # | Quyết định | Cách làm trong D9 |
|---|---|---|
| 1 | D8 được duyệt | Giữ nguyên D8 làm base, không sửa nhánh D8. |
| 2 | Auto-rollback giữ FR-7.12; chữ ký L1 không tính là "agent tự làm"; không đổi tới D10 | Không đổi logic auto-rollback; chỉ đọc giới hạn `max_auto_rollbacks_per_object_hours` từ policy (mặc định 72 như D8). |
| 3 | Hết cửa sổ mà dữ liệu thiếu / nhiễu → VERIFIED kèm `verified_note`, giữ `verification_status` | Có test xác nhận: `status = VERIFIED`, `verification_status` giữ `pending`, `verification.verified_note.verification_status_kept = pending`. |
| 4 | Hạn chót = hết cửa sổ theo dõi + 24h → nhả khoá + audit | `expire_rollback_proposals` (xem A.2). |
| 5 | Thêm `monitoring.*` vào `GD3_POLICY_DEFAULTS`; KHÔNG thêm `blackout.allow_rollback` | Đã thêm, giá trị đúng Phụ lục A; `POLICY_DEFAULTS` (D3) không đổi, snapshot D3 vẫn khớp từng byte khi cờ D5 TẮT. |
| 6 | CB-11 giữ null-safe | Không đổi. |
| 7 | Nối `load_snapshot_daily_budget` vào `publish_budget_source` | `snapshot_budget_lookup(conn, tenant_id)`; `fetch_budget_recommendations(store=..., tenant_id=...)` publish trên cùng kết nối. |
| 8 | Sửa tranh chấp `request_rollback` | A.1 và A.4. |

### A.1 Tranh chấp `request_rollback`
Worker thứ hai nhận `status_conflict` từ `run_policy_check_server` (worker kia đã đưa CR rollback ra khỏi DRAFT). Khi đó hàm khoá lại dòng CR rollback và trả `replayed` với đúng id, chỉ khi CR không còn DRAFT, `source = rollback` và `parent_cr_id` đúng; mọi lỗi khác vẫn được ném ra như cũ.

### A.2 Hạn chót đề xuất rollback
- `proposal_deadline = executed_at + window_hours (đã lưu trong verification, hoặc từ policy) + PROPOSAL_GRACE_HOURS (24)`.
- Hai loại: "suggestion" (có đề xuất rollback, không có rollback đang chạy) và "draft_rollback" (CR rollback kẹt ở DRAFT sau xung đột executor, `execution.outcome = draft`).
- Quá hạn, trong một transaction có FOR UPDATE: nhả khoá của CR rollback kẹt (nếu có) và ghi `rollback.expired` vào nó, chuyển CR gốc MONITORING → VERIFIED (khoá idempotency `rollback:{cr}:proposal_expired`), ghi `verification.proposal_expired`. Sau đó ghi audit `change_request.rollback_proposal_expired`. Không thông báo (D13).
- `run_verify_pass` gọi hàm này ở cuối mỗi lượt. Rollback đang chạy thì không bao giờ bị cho hết hạn.

### A.3 `monitoring.*` trong `GD3_POLICY_DEFAULTS`
Đã thêm `monitoring.window_hours`, `monitoring.checkpoints_hours` (6, 24, 48, 72), `monitoring.auto_rollback.{budget_increase, budget_decrease, pause_adset, creative_rotation, reallocation}` và `monitoring.auto_rollback.max_auto_rollbacks_per_object_hours` (72). `cr_verify` đọc các giá trị này, và với giá trị mặc định thì cho kết quả đúng như D8.

### A.4 Hai lỗi do test Postgres của Phần C tìm ra (sửa trong commit 3)
1. **Tranh chấp sâu hơn trong `run_policy_check` (D5).** Vòng lặp 40 lần với 2 worker (C4) cho thấy có lần CR rollback có **2** dòng `meta_policy_evaluations`. Nguyên nhân là worker 2 tra bước workflow khi worker 1 chưa commit, nên không thấy bước nào; đến lúc gọi `transition_in_unit` thì bước đã commit, transition được coi là "replayed" và hàm đi tiếp, ghi thêm một evaluation. Sửa: nếu transition DRAFT → POLICY_CHECK là replayed thì trả kết quả replay và không ghi gì thêm. Một người gọi đơn lẻ không thấy thay đổi gì. Sau khi sửa, vòng lặp 40 lần × 2 worker xanh 6 lần liên tiếp (4 lần chạy riêng file test và 2 lần trong toàn bộ bộ test), trước khi sửa thì 1 trong 2 lần chạy bị đỏ.
2. **Bỏ đói (starvation) trong `expire_rollback_proposals`.** Hàm chỉ đọc 100 CR MONITORING cũ nhất. CR có rollback đang chờ duyệt thì không bao giờ hết hạn, nên khi có từ 100 CR như vậy, CR quá hạn đứng sau sẽ không bao giờ được xử lý. Sửa: duyệt mọi CR MONITORING theo trang, con trỏ `(created_at, id)`, `limit` là kích thước trang. Có test đơn vị với `limit=1` và test DB.
   - *Đề xuất (chưa sửa)*: `run_verify_pass` (D8) cũng chỉ đọc 100 CR đầu. Ở đó mọi CR rồi cũng tới checkpoint nên chỉ bị trễ chứ không kẹt mãi; có thể làm phân trang giống vậy ở đợt sau.

**Test cũ đã sửa:** chỉ `tests/test_meta_agent_gd3_d0_no_llm.py` (thêm mô-đun cho AC-29, xem C.2). Không có test cũ nào bị đổi kỳ vọng.

---

## B. Phần B — token

### B0. Khảo sát
- **Ghi / đọc `access_token_encrypted`:**
  - Python `ptt_meta.token_crypto.encrypt_token` / `decrypt_token`; dùng chung cho Meta (`token_vault`, `token_refresh`), Zalo (`ptt_zalo/token_vault.py`, `token_refresh.py`), Google (`ptt_google/token_vault.py`), email (`ptt_email/esp_credentials.py`), agency (`ptt_agency/clients.py`), SEO (`ptt_seo/connectors/gsc_oauth.py`, `ga4_oauth.py`).
  - TS `services/ptt-crm-api/src/agency/token-vault.util.ts` (`encryptAccessToken` / `decryptAccessToken`); có 4 nơi gọi `decryptAccessToken`, trong đó webhook Meta (`meta-webhook.repository.ts`) đọc token Meta, các nơi còn lại là portal-pos-secret, agency, meta-business-token, seo-oauth.
- **Định dạng blob hiện tại:** `nonce(12) || ciphertext+tag`, không có tiền tố. Blob envelope mới bắt đầu bằng `PTV\x01`. Một blob cũ có nonce ngẫu nhiên tình cờ bắt đầu bằng 4 byte đó (xác suất 2⁻³²) vẫn giải mã được, vì khi giải mã theo key_id thất bại thì sẽ thử lại bằng khoá legacy, và tag GCM quyết định (có test).
- **Nhận biết "production" hiện có:** systemd của các dịch vụ Node đặt `NODE_ENV=production`. Các worker Python (`ptt-worker`, `ptt-fb-autosync`, `ptt-temporal-worker`) chỉ đọc `EnvironmentFile`, không đặt biến nào trong unit. Không có biến chung cho Python. Em không đọc `.env` thật nên không biết bên trong có biến nào.
- **`token_scopes`:** cột `text[]` mặc định `{}`. Code không bao giờ ghi; chỉ script seed demo dùng. Vì vậy hiện mọi token đều là `unknown`.
- **Audit:** `PgAuditSink` (`meta_agent_audit_log`) bắt buộc có `tenant_id` (`AuditLogError tenant_required`). Lần giải mã không có tenant thì chỉ đi tới sink mặc định cộng một dòng `logger.info` (actor, ad account, mục đích, key_id, kết quả; không có token).

### B1. key_id và giải mã theo key_id (FR-9.13) — **đề xuất, cần anh duyệt**
- **Vòng khoá:**
  - `PTT_TOKEN_VAULT_KEYS="kid:khoá,kid:khoá"` và `PTT_TOKEN_VAULT_ACTIVE_KEY_ID`; `PTT_TOKEN_VAULT_KEY` giữ key_id `legacy`.
  - Chỉ đọc khi cờ D9 BẬT **và** có đặt `PTT_TOKEN_VAULT_KEYS`; ngược lại hành vi giống hệt D8.
  - Vòng khoá sai (key_id sai định dạng, trùng, dùng tên `legacy`, active không có trong vòng) thì fail-closed: không giải mã được gì, log chỉ in mã lỗi.
- **Envelope:** `PTV\x01 || len(key_id) || key_id (ASCII [A-Za-z0-9_.-]{1,32}) || nonce || ciphertext+tag`. Phần header là AAD của AES-GCM, nên sửa key_id là hỏng tag (có test).
- **Giải mã:**
  - Đọc key_id, chọn đúng khoá đó. key_id không có trong vòng thì trả None với mã `unknown_key_id`, không thử các khoá khác, không bao giờ trả blob thô.
  - Kết quả là một trong: `present` / `missing` / `undecryptable` / `unknown_key_id` / `refused`.
- **Ghi:**
  - `encrypt_token` (Python) và `encryptAccessToken` (TS) **vẫn luôn ghi định dạng cũ**, kể cả khi cờ bật.
  - Chỉ `encrypt_token_versioned` (job mã hoá lại dùng) ghi envelope; khi active key là `legacy` thì hàm này ghi định dạng cũ, dùng để hạ cấp trước khi tắt cờ.
- **Tương thích:**
  - Cờ D9 TẮT: TS và các kênh Zalo / Google / email / agency / SEO không đọc envelope; test xác nhận blob envelope trả None, blob cũ giải mã đúng.
  - Cờ D9 BẬT: các kênh trên vẫn giải mã blob của chúng, vì `legacy` có trong vòng khoá (có test).
  - Không kênh nào khác ghi envelope.
  - TS `decryptAccessToken` đọc được envelope khi cờ và `PTT_TOKEN_VAULT_KEYS` được đặt. Vector giả dùng chung `tests/fixtures/gd3_d9_token_vectors.json` (khoá FAKE, token FAKE, sinh riêng cho test) được Python ghi và Jest đọc được.
- **Lưu ý vận hành:** sau khi mã hoá lại token Meta sang envelope, **mọi tiến trình đọc token Meta (gồm webhook Node) phải có cùng cờ và vòng khoá**. Muốn tắt cờ D9 thì trước hết đặt `PTT_TOKEN_VAULT_ACTIVE_KEY_ID=legacy` và chạy lại job để đưa blob về định dạng cũ.

### B2. Job mã hoá lại (`ptt_meta/token_reencrypt.py`)
- `reencrypt_tokens(store, tenant_id, *, dry_run=True, batch_size=100, limit=None, channels=("meta",), environ, audit_sink)`, nhận vào một store:
  - `PgTokenRowStore(conn)`: RLS kiểu cũ, gồm `app.tenant_id` + `app.meta_tenant_rls='on'` + lọc tenant trong SQL;
  - `InMemoryTokenRowStore` dùng cho test.
- **Phạm vi kênh:** mặc định chỉ `meta`. Zalo / Google / email chỉ bị động tới khi người gọi liệt kê kênh đó (có test).
- **Chống ghi đè:** `UPDATE ... WHERE tenant_id AND id AND access_token_encrypted = <blob cũ>`. Token vừa được refresh song song sẽ được giữ nguyên và đếm vào `conflicts` (có test trên bộ nhớ và trên DB).
- **Dòng hỏng:** bỏ qua, đếm theo mã lỗi (`failed`), không dừng job, không xoá. **Idempotent:** dòng đã ở khoá active thì để nguyên.
- **Thống kê trả về:** số dòng theo key_id trước / sau, `reencrypted`, `already_active`, `conflicts`, `failed`, `remaining_on_old_keys`. Audit `token_vault.reencrypt` chỉ có số liệu và key_id, không có token / khoá.
- Chỉ chạy khi cờ D9 BẬT và có vòng khoá; phải truyền tenant; không nối vào worker / timer.
- **Quy trình bỏ khoá cũ (đề xuất):**
  1. thêm khoá mới vào `PTT_TOKEN_VAULT_KEYS`, giữ khoá cũ, rồi đổi `ACTIVE_KEY_ID`;
  2. chạy dry-run cho từng tenant;
  3. chạy thật cho từng tenant;
  4. chạy lại tới khi mọi tenant báo `remaining_on_old_keys = 0` (dòng `failed` phải xử lý tay);
  5. lúc đó mới bỏ khoá cũ khỏi vòng.

  Code không bao giờ tự bỏ khoá.

### B3. Log giải mã (FR-9.16, NFR-S.2)
- **Cờ D9 BẬT:**
  - Mỗi lần `resolve_meta_access_token` chạy đều ghi `token_vault.decrypt` với actor, ad account (`object_ref`), tenant, `{purpose, key_id, result, source, process (pid)}`.
  - Trong `gateway.read_graph`, sự kiện `gateway.decrypt` được mở rộng thêm các trường đó (không ghi trùng `token_vault.decrypt`). Lần bị từ chối cũng được ghi với `result = refused` trước khi ném lỗi.
  - Các nơi gọi ngoài gateway truyền `purpose` / `actor`: `token_refresh` (3 chỗ), `insights_sync`, `insights_breakdown`, `campaign_write`, `capi_dispatch`.
- **Cờ D9 TẮT:** đường gọi và sự kiện `gateway.decrypt` cũ `{purpose, result}` giữ nguyên (có test so khớp).
- **Log lỗi `decrypt_token`:** trước đây in `exc`, giờ chỉ in tên lớp exception (ví dụ `InvalidTag`).
- Test tìm mọi chuỗi token giả và khoá giả trong log, audit, exception và repr: không có.
- **Gom mọi lần giải mã về gateway: chỉ là đề xuất.** Rủi ro nếu đổi: `token_refresh` / `capi_dispatch` / `campaign_write` không đi qua quota đọc của gateway, nên gom về sẽ làm đổi hành vi quota và đổi thứ tự lỗi của GĐ0–GĐ2.

### B4. Bỏ fallback token thô ở production (FR-9.15)
- **Cờ D9 BẬT + production:**
  - không đọc `meta.access_token` (JSONB), trả `ProductionTokenVaultError("raw_token_refused_in_production")`;
  - ad account đã có `access_token_encrypted` mà không giải mã được thì không lùi về `credential_ref` hay token toàn cục, trả `encrypted_token_undecryptable`;
  - từ chối thì ghi audit `token_vault.production_reject` (giống `strict_reject`) và ghi `token_vault.decrypt` với `result = refused`;
  - mã lỗi không chứa token.
- **Không phải production, hoặc cờ D9 TẮT:** thứ tự cũ.
- **Kết hợp với cờ B2 (strict):** strict vẫn chỉ nhận token mã hoá, nên luôn chặt hơn hoặc bằng, không bao giờ lỏng hơn (có test).
- Token toàn cục vẫn được dùng cho ad account **chưa có** token mã hoá (đúng câu chữ B4). JSONB vẫn đứng sau token toàn cục như thứ tự D8.
- **Nhận biết production (đề xuất, fail-closed):** lấy giá trị đầu tiên có đặt trong `PTT_ENV` → `SENTRY_ENVIRONMENT` → `NODE_ENV`. Chỉ các giá trị `development` / `dev` / `local` / `test` / `testing` / `staging` / `stage` là không phải production; mọi giá trị khác, kể cả không đặt gì, đều tính là production. Xem câu hỏi Q3.
- Không xoá `meta.access_token` trong DB. `count_raw_meta_access_tokens` chỉ được đếm trên Postgres tạm (test DB).

### B5. Tách token đọc và token `ads_management` (FR-9.17)
- `classify_token_scopes`: có `ads_management` thì `write_capable`; chỉ có `ads_read` thì `read_only`; rỗng / không rõ thì `unknown`, coi như **không** có quyền ghi.
- `resolve_meta_write_token`: cần cờ D9, cổng pilot hiện có (`PTT_META_CAMPAIGN_WRITE_PILOT`, cộng `_CLIENTS` nếu có đặt), token `write_capable` và token có tồn tại. Không đạt thì trả `WriteTokenError` với mã `token_rotation_disabled` / `write_not_enabled_for_account` / `token_not_write_capable` / `token_missing`. Đường đọc không cần `ads_management`.
- `write_gateway` / executor không đổi (vẫn chạy trên `MetaWriteMock`). Vì `token_scopes` hiện không được điền, nếu nối hàm này vào thì mọi lệnh ghi sẽ bị từ chối; xem câu hỏi Q5.

---

## C. Phần C

### C1. Bộ đếm Full access (`ptt_meta/full_access_counter.py`)
- `full_access_progress(conn, tenant_id, *, now, ad_account_id=None, by_ad_account=False)` trả `count`, `threshold = 500`, `missing`, `eligible` (count ≥ 500), `window_start` / `window_end`, `earliest_leaves_at` (lúc lệnh gọi cũ nhất rời cửa sổ).
- **Cửa sổ trượt:** `(now − 15 ngày, now]` theo đồng hồ server. Đếm cả đọc và ghi. Chỉ đọc; không gọi Meta; không có API.
- **RLS:** thực tế `meta_api_calls` dùng chính sách **kiểu cũ** của B5 (`app.meta_tenant_rls` + `app.tenant_id`), không phải RLS nghiêm. Hàm đặt cả hai biến (local trong transaction) và lọc tenant trong SQL, nên tenant B không thấy số của tenant A (có test DB).
- **Giới hạn dữ liệu (số đếm chỉ là cận dưới):**
  - `gateway.read_graph` chỉ ghi `meta_api_calls` khi account có `tenant_id`; `write_gateway` chỉ ghi khi `persist_calls=True`;
  - đường `graph_insights` cũ (khi cờ gateway TẮT), các script, và lỗi ghi (`meta_api_calls write failed`) đều không được tính;
  - Full access được cấp theo **Meta app**, còn bộ đếm tính theo tenant (có thể tách theo ad account).

### C2. AC-29
Đã thêm `token_crypto*.py`, `token_vault*.py`, `gateway*.py`, `token_reencrypt*.py`, `full_access_counter*.py` vào `PY_PATTERNS`, kèm `assertIn` từng mô-đun và kiểm `llm_paths == []`. Kết quả xanh, không có import bắc cầu nào tới LLM.

### C3 / C4. Test mới
| File | Số test | Nội dung |
|---|---|---|
| `tests/test_meta_agent_gd3_d9_review_d8.py` | 22 | Phần A (gồm test phân trang `limit=1`) |
| `tests/test_meta_agent_gd3_d9_tokens.py` | 29 | Cờ TẮT = D8, key_id, kênh khác, re-encrypt, log giải mã, production, tách quyền, `purpose` ở các nơi gọi |
| `tests/test_meta_agent_gd3_d9_counter.py` | 9 | 499 / 500, cửa sổ 15 ngày, tenant khác, theo ad account, dạng SQL / RLS |
| `tests/test_meta_agent_gd3_d9_db.py` | 11 | Postgres tạm, role `gd3_d9_rls_app` (LOGIN NOSUPERUSER NOBYPASSRLS) |
| `services/ptt-crm-api/src/agency/token-vault.util.gd3-d9.spec.ts` | 6 | TS đọc vector Python, cờ TẮT, vòng khoá hỏng, `encryptAccessToken` vẫn ghi định dạng cũ |

**Test DB (C4)** chạy trên port 55456, DB `rnosai_d9_test`. Nội dung:
- re-encrypt: dry-run, chạy thật, tenant B và Zalo / Google không bị chạm, RLS chặn đọc / ghi chéo tenant, refresh song song không bị ghi đè, JSONB thô chỉ được đếm và bị từ chối ở production;
- `request_rollback` 2 worker × **40 vòng**;
- hạn chót suggestion / CR rollback DRAFT (khoá về 0, audit, tenant B không bị ảnh hưởng);
- `publish_budget_source` nối snapshot (old = 90000 / None / None cho snapshot tenant khác);
- bộ đếm 499 / 500 / 15 ngày / tenant;
- schema + RLS không đổi, không có file SQL gd3-d9, không có role BYPASSRLS.

Chạy 2 lần liên tiếp đều xanh (11/11).

Máy local không có package `cryptography` trong `python3` hệ thống (đã có trong `requirements.txt` của dự án), nên các test cần mã hoá tự skip khi chạy bằng `python3`. Em tạo venv tạm `/tmp/d9venv` (`--system-site-packages` + `cryptography`) để chạy chúng; số liệu cho cả hai trình Python nằm ở bảng dưới.

### C5. Lệnh đã chạy và so sánh với D8 (chạy lần lượt, cùng Postgres tạm 55456)
Pytest chạy với tất cả các biến `PTT_META_TENANT_TEST_DATABASE_URL` và `PTT_META_GD3_D1…D9_TEST_DATABASE_URL`, DB được dựng lại từ template trước mỗi worktree. Jest chạy `npx jest --maxWorkers=4` với `PTT_META_TENANT/D2/D3`. Vitest chạy `npx vitest run` trong `ops-web`. tsc chạy `npx tsc --noEmit -p tsconfig.json`.

| Bộ | D8 (`17241437`, chạy lại lần này) | D9 | Lỗi |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB (python3) | 7 failed / 730 passed / 1 skipped | 7 failed / 769 passed / 33 skipped | cùng danh sách |
| pytest có DB (venv có cryptography) | 7 failed / 730 passed / 1 skipped | 7 failed / **801 passed** / 1 skipped | cùng danh sách |
| pytest không DB (python3) | 2 failed / 620 passed / 116 skipped | 2 failed / 653 passed / 154 skipped | cùng danh sách |
| pytest `test_meta_studio*.py` | 49 passed | 49 passed | — |
| Test token cũ (strict, refresh, channel_vault, gateway), python3 | 3 failed / 24 passed / 1 skipped | 3 failed / 24 passed / 1 skipped | cùng danh sách (thiếu `cryptography`) |
| Test token cũ, venv | 27 passed / 1 skipped | 27 passed / 1 skipped | — |
| Jest ptt-crm-api | 28 suite / 32 test lỗi, 6305 đạt, 10 skip | 28 suite / 32 test lỗi, **6311** đạt, 10 skip | cùng danh sách |
| Vitest ops-web | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | cùng danh sách |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | cùng danh sách |

Ghi chú về bảng:
- Số test mới: pytest +71 (22 + 29 + 9 + 11), Jest +6. Số test D8 chạy lại lần này trùng đúng con số baseline D8.
- Số skip tăng ở `python3` là do test mã hoá skip khi thiếu `cryptography`, và test DB D9 skip khi không có DB.
- Ngoài D9, các test đã chạy (campaign_write, insights, capi, token_refresh, Zalo, D3–D8): 1 failed / 369 passed trên cả D8 lẫn D9. Test lỗi là `test_capi_dispatch::test_stub_dispatch`, có sẵn từ D8.
- Không gặp lỗi "socket hang up".

### C6. Dọn dẹp
- Đã dừng Postgres tạm và xoá `/tmp/pgd9` cùng các log tạm; port 55456 không còn tiến trình lắng nghe.
- Đã khôi phục các file `tsbuildinfo` bằng `git checkout`.
- Venv tạm `/tmp/d9venv` được xoá sau khi push.

---

## D. Đề xuất / câu hỏi cần anh duyệt
1. **Q1 — Nơi giữ khoá (FR-9.13).** Đề xuất: biến môi trường `PTT_TOKEN_VAULT_KEYS` / `PTT_TOKEN_VAULT_ACTIVE_KEY_ID` đặt trong file env quyền 600 trên VPS, giai đoạn sau chuyển sang KMS / secret manager. Anh chọn hướng nào? Có cần giữ `PTT_TOKEN_VAULT_KEY` làm khoá `legacy` lâu dài không?
2. **Q2 — Migration cột riêng.** Envelope tự mô tả nên D9 không cần cột mới. Nếu anh muốn truy vấn hoặc báo cáo bằng SQL, đây là bản nháp (chỉ nằm trong báo cáo, **không có file `.sql`**):
   ```sql
   ALTER TABLE client_channel_accounts
     ADD COLUMN IF NOT EXISTS token_key_id          VARCHAR(32),
     ADD COLUMN IF NOT EXISTS token_type            VARCHAR(32),   -- system_user / user / page (FR-9.14)
     ADD COLUMN IF NOT EXISTS token_last_rotated_at TIMESTAMPTZ;
   CREATE INDEX IF NOT EXISTS idx_cca_token_key_id ON client_channel_accounts (token_key_id)
     WHERE access_token_encrypted IS NOT NULL;
   -- down: DROP INDEX IF EXISTS idx_cca_token_key_id; ALTER TABLE ... DROP COLUMN IF EXISTS ... (3 cột)
   ```
   Có cần migration này không, hay giữ envelope là đủ?
3. **Q3 — Nhận biết production.** Đề xuất thêm biến rõ ràng `PTT_ENV` cho mọi tiến trình (Node và Python), và mặc định fail-closed (không đặt gì thì coi là production). Hệ quả: máy dev phải đặt `PTT_ENV=development` thì mới dùng được JSONB thô. Anh đồng ý fail-closed không? Các worker Python hiện chỉ đọc `.env`, em không đọc file đó, nên cần anh xác nhận trong đó có biến môi trường nào.
4. **Q4 — Loại token và xoay thủ công 90 ngày (FR-9.14).** 90 ngày là MĐ, nên D9 chưa có code. Đề xuất: ghi `token_type` khi lưu token, kèm một báo cáo chỉ đọc "token sắp tới hạn xoay" dựa trên `token_last_rotated_at` (cần Q2). Anh duyệt ngưỡng 90 ngày và loại token (system user hay user)?
5. **Q5 — Cách điền `token_scopes`.** Hiện code không điền. Đề xuất: điền lúc lưu token (form agency / OAuth callback trả `granted_scopes`) và lúc `token_refresh` (từ kết quả refresh), **không** gọi `debug_token`. Trước khi điền xong thì không nên nối `resolve_meta_write_token` vào write_gateway. Anh chọn nguồn nào?
6. **Q6 — Gom mọi lần giải mã về gateway.** D9 chỉ thêm log ở mọi nơi. Gom về gateway sẽ đổi quota và thứ tự lỗi của GĐ0–GĐ2 (xem B3). Có làm ở đợt sau không?
7. **Q7 — Hạn chót +24h.** `PROPOSAL_GRACE_HOURS = 24` đang là hằng số (đề xuất). Có cần đưa vào policy (`monitoring.proposal_grace_hours`) không?
8. **Q8 — Phân trang `run_verify_pass`** (xem A.4): có làm ở đợt sau không?
9. **Q9 — Thứ tự giải mã ở production.** Khi token mã hoá không giải mã được, D9 cũng chặn luôn `credential_ref` (chặt hơn câu chữ B4, vốn chỉ nói về token toàn cục). Anh muốn giữ cách này, hay cho phép `credential_ref`?

## E. Xác nhận
- Không merge, không deploy, không đụng production (rs.pttads.vn, portal.pttads.vn, cổng 5432 / 5433). Chỉ dùng Postgres tạm cổng 55456, tên DB có "test".
- Mọi cờ GĐ3 (16 cờ) và `PTT_META_AGENT_KILL_K0` vẫn TẮT; `PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED` giữ mặc định.
- Không gọi Meta thật (không `debug_token`, không refresh / đổi token, không đọc Graph), không gọi LLM, không dùng mạng trong test.
- Không dùng khoá hay token thật. Chỉ dùng khoá / token FAKE do test sinh ra; không đọc `PTT_TOKEN_VAULT_KEY` thật hay `.env`; không commit `.env`, `database.db`, `html-templates*` hay PDF khách.
- Không xoay khoá thật, không chạy re-encrypt trên dữ liệu thật.
- Không tạo role BYPASSRLS, không nới RLS, không tắt hay né trigger append-only.
- Không sửa migration D0–D3, GĐ0–GĐ2 hay các file `.down.sql`; không có file SQL gd3-d9; schema không đổi (có test).
- Không thêm route / API / controller, không sửa `ptt_temporal/*`, không thêm worker loop hay timer, không làm L2 / L3 hay thông báo.
- Snapshot policy D3 vẫn khớp từng byte khi cờ D5 TẮT.
- `meta_response` chỉ được ghi qua các hàm `merge_*`; `cr_edits` / `kill_switch_halt` / `execution` / `verification` / `rollback` không bao giờ bị ghi đè (có test).
- Không sửa, amend hay force-push `feat/meta-agent-gd3-d0…d8`, `main` hay các nhánh C0–C24.

**Dừng sau D9, chờ anh duyệt trước khi sang D10.**
