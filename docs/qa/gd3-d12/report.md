# Báo cáo GĐ3b D12 — thử nghiệm A/B, audience, bandit creative

Nhánh `feat/meta-agent-gd3-d12`, tách từ `feat/meta-agent-gd3-d11` tại `be106240` (không sửa nhánh D11).
Mọi cờ GĐ3 (16 cờ, gồm `PTT_META_AGENT_EXPERIMENTS_ENABLED`, `PTT_META_AGENT_AUDIENCES_ENABLED`,
`PTT_META_AGENT_BANDIT_ENABLED`) và `PTT_META_AGENT_KILL_K0` mặc định OFF; cờ chỉ bật trong env của test.
Không gọi Meta / LLM / Zalo thật, không mạng ra ngoài, không PII thật, không thêm file `.sql`.

## 1. Bước 0 — khảo sát (ghi trước khi sửa code)

### 1.1 Trạng thái hiện tại (đối chiếu lại)

- `git log`: `be106240` (D11 C) → `237ec2fb` (D11 B) → `866407fa` (D11 A) → `b99764a6` (D14). Worktree sạch khi tách.
- Ba cờ D12 đã có trong catalog từ D0 (`ptt_meta/agent_flags.py`, `meta-agent-flags.ts`, batch `D12`), chưa nhánh hành vi nào đọc.
- D11: `DRAFT_CREATE` (cr_api dòng 68 và `meta-gd3-routes.ts`) có `account_manager` cho `draft.create`,
  `draft.preflight`, `creative.upload`; `draft.detail` là VIEW. `find_non_paused` chỉ giải một lớp JSON text.
- Postgres tạm `/tmp/pgd12`, cổng 55459 (không phải 5432/5433), tên DB đều có `test`; dựng như D11
  (239/243 file migration trước GĐ3 áp được qua 4 lượt; 4 file còn lại giống D11, không liên quan Meta agent).

### 1.2 Schema trên PG tạm (sau migration)

- Bảng có tên chứa experiment / audience / bandit / creative_test / draft: chỉ có `crm_cp_experiments`,
  `crm_cp_video_drafts`, `crm_delivery_wizard_drafts`, `mkt_ai_drafts` — đều của module khác.
  **Không có** `meta_experiments`, `meta_experiment_assignments`, `meta_creative_bandit_state`, `meta_creative_tests`
  hay bảng audience nào của Meta agent (spec FR-6.20 / 4.6.8 nhắc tên nhưng migration chưa tạo).
- `meta_policies`: `id uuid, tenant_id uuid, scope text, scope_id text, version int, document jsonb,
  approved_by jsonb, active bool, created_at timestamptz`. RLS bật + FORCE; một policy `ALL`
  `ptt_meta_tenant_meta_policies` (chỉ cô lập khi `app.meta_tenant_rls = 'on'` và `app.tenant_id` khớp). Không trigger.
  GRANT trên DB tạm chỉ có `postgres` (role ứng dụng được test/seed cấp như D10/D11).
- `campaign_write_requests`, `meta_entities`, `meta_entity_snapshots`: RLS bật + FORCE, cùng mẫu policy C4.
- `meta_entities`: `external_id, entity_type, learning_status, learning_conversions, last_significant_edit_at,
  cooldown_until` — nguồn learning / cooldown cho bandit.
- `meta_entity_snapshots`: `external_id, learning_status, body, captured_at`.
- `change_type` CHECK thực tế: `daily_budget, status, name, create_campaign, create_adset, create_ad,
  update_ad_creative, update_ad_copy` (không nới).
- Các CHECK khác của CR: `object_level` có `audience`; `source` ∈ human/agent/playbook/rollback; `risk_level` R0–R4.

### 1.3 Ai đọc `meta_policies` (chứng minh sổ D12 không bị đọc như policy)

| Nơi đọc | Lọc | Có thấy dòng D12? |
|---|---|---|
| `policy_params.LIST_ACTIVE_POLICIES_SQL` (D5 resolve, `server_params`, `unit.active_policies()`) | `active = TRUE` | Không (D12 luôn `active = FALSE`) |
| `_InMemoryUnit.active_policies` / `InMemoryPolicyDocumentStore` | `doc.active` | Không |
| `autonomy_promotion.LEDGER_SQL` / `ledger_records` (D10) | `active = FALSE AND document ? 'meta_autonomy'` | Không (khoá khác) |
| `gd3_notify.DEMOTIONS_SQL` | `document ? 'meta_autonomy'` | Không |
| Snapshot D3 (`gd3_d4_policy_snapshot_d3.json`) | không đọc `meta_policies` (dùng tham số mặc định) | Không |

Sổ D12 chỉ được đọc qua `ptt_meta/gd3_ledger.py` với `document ? 'meta_gd3_*'`, nên không đọc nhầm dòng D10.

### 1.4 Mã policy suy ra thế nào (`cr_server_inputs.build_policy_action`)

`code = _FIXED_CODES.get(action) or action` (ngân sách / status có nhánh riêng). Một CR có `action = ab_test`,
`customer_list_upload`, `create_audience_rule`, `create_lookalike` thì mã policy chính là tên đó, nên ma trận R
(`_RISK`: ab_test R3, customer_list_upload R3, create_audience_rule / create_lookalike R1) và `NEVER_AUTO`
(ab_test, customer_list_upload) áp đúng. Bandit dùng action có sẵn `pause_ad` (mã `pause_ad`, change_type `status`).
Ba điểm dựng context policy: create (`cr_server_inputs.run_policy_check_server`), approve
(`cr_approvals`, dòng 683) và pre_execute (`executor._pre_execute`) — khoá experiment gắn ở đúng ba chỗ này.

### 1.5 Nguồn số liệu

- learning_status / cooldown: `meta_entities` (`learning_status`, `cooldown_until`, `last_significant_edit_at`);
  thiếu dòng → `UNKNOWN`.
- impressions / clicks / conversions theo ad: `daily_performance` (`insight_level`, `external_ad_id`, `external_adset_id`,
  `impressions`, `clicks`, `conversions`, `leads_platform`, `tenant_id`).
- Kết quả CRM theo ad: `daily_performance.leads_crm` (không có bảng CRM-theo-ad riêng).
- Tham số: `incrementality.*` và `creative_bandit.algorithm / min_impressions_per_arm` chưa có trong bảng mặc định;
  D12 thêm vào `GD3_POLICY_DEFAULTS` (không đổi danh sách GĐ2 xuất cho UI). `creative_bandit.max_new_ads_per_batch`,
  `max_explore_share` đã có, giá trị null.

## 2. Phần A — sửa D11

- **A1.** `draft.create` / `draft.preflight` chỉ còn `admin_tenant, approver, media_buyer` (cr_api `DRAFT_CREATE = DECIDE`,
  Nest `DRAFT_CREATE = DECIDE`). AM → 403 `role_forbidden` trước khi tạo CR hay ghi dòng pre-flight.
  `creative.upload` giữ AM (`CREATIVE_UPLOAD`) — **câu hỏi cho anh:** có giữ AM ở bước kiểm file này không
  (nó không tạo CR, không gọi Meta). `draft.detail` vẫn VIEW.
- **A2.** `find_non_paused`: JSON text giải ra JSON text (2–3 lớp) được quét tiếp, mỗi lớp tính vào `_depth`;
  `MAX_DEPTH` vẫn 12 (vượt → `<too_deep>`, không đọc được → `<unreadable_json>`); regex nhận dấu `\"` của text đã escape.
  API trả 400 `draft_status_not_paused` + audit `gd3_api.draft.refused`.

### Ghi nhận quyết định của anh sau D11 (không đổi code)

- Câu 2: K4/K5 giữ thiết kế D3.
- Câu 3: tên route, vai trò (sau A1) và hai biến môi trường upload được duyệt.
- Câu 4: GRANT làm lúc deploy; `tenant_id` / RLS cho `meta_ad_creative_links` và `creative_submissions` để vòng schema sau.
- Câu 5: rollback nháp = giữ PAUSED; archive là CR R2 riêng `archive_draft` (chưa làm ở D12).
- Câu 6: giữ HTTP 200 với status `REJECTED_BY_POLICY`.

**Test cũ đã sửa ở Phần A:**
- `test_meta_agent_gd3_d11.py::test_roles_and_scope`: AM giờ nhận 403 thay vì tạo được CR.
- E2E (h): AM tạo nháp, trước là `REJECTED_BY_POLICY`, nay là 403 `role_forbidden`.
- E2E (g) và `tests/gd3_e2e_draft_seed.py`: dùng buyer thay cho AM.
- `meta-gd3.http.spec.ts`: test vai trò của route nháp.

## 3. Phần B — lõi Python (commit `c1ab67f9`)

### 3.1 B0 — cờ và nguyên tắc chung

- Ba cờ độc lập, mặc định OFF. Khi cờ OFF, mọi hàm D12 trả lỗi `*_disabled` trước khi đọc hay ghi DB.
  Policy không thêm check nào, và snapshot D3 vẫn khớp từng byte, kể cả khi bật ba cờ D12
  (test `TestB0Flags.test_d3_snapshot_byte_for_byte_with_d12_flags_on`).
- Không có LLM, không có transport HTTP. D12 chỉ ghi Meta ở một chỗ: executor tạo audience qua `WriteQuotaGate`
  với transport giả `MetaAudienceMock`. Mọi thay đổi khác là ChangeRequest đi qua policy D5, duyệt D6, kill switch D3,
  breaker D4 và executor D7.
- Không thêm file `.sql` (có test `TestNoD12Migration`). Không sửa migration cũ.

### 3.2 B1 — lưu trữ không cần migration (`ptt_meta/gd3_ledger.py`)

- Lưu giống sổ D10: mỗi bản ghi là một dòng `meta_policies` mới với `active = FALSE`,
  `scope = 'account'` (theo ad account) hoặc `'client'`, `version = 0`.
- Mỗi loại có một khoá riêng trong document: `meta_gd3_experiment`, `meta_gd3_audience`, `meta_gd3_bandit`.
  Bản ghi gồm `seq`, `kind`, `at`, `object_id`, `client_id`, `actor_id`, `data`.
- Sổ chỉ ghi thêm, không bao giờ UPDATE hay DELETE. Mỗi lần ghi khoá `pg_advisory_xact_lock` theo (khoá, tenant,
  đối tượng). Mỗi lần đọc/ghi đặt tenant context C4 nghiêm và lọc `tenant_id` trong SQL.
- Không có dòng `active = TRUE` nào được tạo. §1.3 cho thấy bộ đọc D5, D3, D10 và gd3_notify không thấy dòng D12,
  và bộ đọc D12 không thấy dòng D10. Có test cả không DB lẫn trên PG:
  `TestB1Ledger.test_append_only_and_isolated_from_d10_and_d5`,
  `TestLedgerOnPostgres.test_rows_are_inactive_append_only_and_tenant_scoped`.
- Không có trigger chặn UPDATE/DELETE trên `meta_policies`. Role ứng dụng trong test D10 vẫn có quyền UPDATE/DELETE.
  Vì vậy tính chất "chỉ ghi thêm" hiện dựa vào code: test kiểm rằng các dòng cũ không đổi sau khi ghi thêm.
  Đề xuất: khi deploy chỉ GRANT `SELECT, INSERT` trên `meta_policies` cho role ứng dụng D12.
- **Đọc sổ fail closed:** `fold` gặp bản ghi đầu tiên không phải `designed` thì báo `ledger_unreadable`.
  Khi cờ experiments bật, một dòng sổ hỏng sẽ khoá mọi CR của tenant đó (coi như đang có test)
  (`test_unreadable_ledger_fails_closed_and_the_transaction_survives`). Đây là chủ ý: thà chặn còn hơn sửa vào
  đối tượng đang test. Đổi lại, một dòng hỏng sẽ chặn cả tenant cho tới khi được xử lý tay (xem câu hỏi ở §11).

**Ánh xạ `change_type`** (`change_requests.GD3_FLAGGED_CHANGE_TYPES`, chỉ có hiệu lực khi cờ tương ứng bật; cờ tắt
thì action vẫn bị từ chối `change_type_unknown` như D11; CHECK không nới):

| action | cờ | change_type | mức R (ma trận D5) | route tạo ở D12 |
|---|---|---|---|---|
| `ab_test` | experiments | `create_adset` | R3, NEVER_AUTO | chưa có (bật nhánh test là CR R3 riêng, D12 không mở) |
| `create_audience_rule` | audiences | `create_adset` | R1 | `POST /audiences` |
| `create_lookalike` | audiences | `create_adset` | R1 | `POST /audiences` |
| `customer_list_upload` | audiences | `create_adset` | R3, NEVER_AUTO | `POST /audiences` (CRM list, hoặc lookalike dựng từ CRM list) |
| `bandit_add_creative` | bandit | `update_ad_creative` | theo ma trận | chưa có (creative mới đi đường nháp D11) |
| `pause_ad` (có sẵn) | — | `status` | theo ma trận | `POST /bandit/runs` |

**Quyền và GRANT đề xuất khi deploy** (chỉ ghi đề xuất, không chạy):
- `GRANT SELECT, INSERT ON meta_policies TO <role ứng dụng>`: sổ D12, giống D10.
- `GRANT SELECT ON meta_entities TO <role ứng dụng>`: bandit đọc learning_status và cooldown.
  Hiện tại role E2E D14 chưa có quyền này; seed E2E D12 cấp tạm và xoá cùng role trong `cleanup`.
- `daily_performance`, `client_channel_accounts`: chỉ cần SELECT, giống D11.
- Các GRANT còn treo từ D11 (§12 D11): `meta_ad_creative_links`, `creative_submissions`.

**Bản nháp SQL nếu muốn bảng riêng** (chỉ để bàn ở đợt schema sau, KHÔNG có trong repo):

```sql
-- đề xuất, chưa chạy
CREATE TABLE meta_experiments (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL, ad_account_id text NOT NULL,
  campaign_id text, hypothesis text NOT NULL, variable text NOT NULL, primary_metric text NOT NULL,
  alpha numeric, power numeric, mde_relative numeric, min_sample_per_arm int, min_days int, max_days int,
  status text NOT NULL CHECK (status IN ('DRAFT','RUNNING','ENDED','CANCELLED')),
  contaminated boolean NOT NULL DEFAULT FALSE, started_at timestamptz, ended_at timestamptz,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (tenant_id, id));
CREATE TABLE meta_experiment_assignments (
  tenant_id uuid NOT NULL, experiment_id uuid NOT NULL, arm text NOT NULL, object_level text NOT NULL,
  object_id text NOT NULL, PRIMARY KEY (tenant_id, experiment_id, object_id),
  FOREIGN KEY (tenant_id, experiment_id) REFERENCES meta_experiments (tenant_id, id));
CREATE TABLE meta_audiences (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL, ad_account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('rule','lookalike','crm_list')), cr_id uuid, consent_id text,
  row_count int, list_sha256 text, source_ref text, meta_audience_id text, status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());           -- không có cột PII
CREATE TABLE meta_creative_bandit_runs (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, ad_account_id text NOT NULL, seed bigint NOT NULL,
  algorithm text NOT NULL, params jsonb NOT NULL, inputs_sha256 text NOT NULL, decisions jsonb NOT NULL,
  cr_ids uuid[] NOT NULL DEFAULT '{}', created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE meta_creative_tests (
  tenant_id uuid NOT NULL, adset_id text NOT NULL, ad_id text NOT NULL, hook text, cta text, format text,
  offer_presentation text, PRIMARY KEY (tenant_id, adset_id, ad_id));
-- Mỗi bảng: ENABLE + FORCE ROW LEVEL SECURITY, policy USING/WITH CHECK tenant_id = current_setting('app.tenant_id')::uuid
-- kiểu GĐ3 (không phụ thuộc app.meta_tenant_rls), trigger append-only cho *_runs, GRANT SELECT, INSERT cho role ứng dụng.
```

### 3.3 B2 — thử nghiệm A/B (`ptt_meta/experiments.py`)

- **Thiết kế** theo cách (b) của FR-10.5: 2 nhánh trở lên, mỗi nhánh là một ad set đã có sẵn (tạo qua đường nháp D11,
  luôn PAUSED), cùng một campaign, chỉ khác một biến. Sổ lưu giả thuyết, biến, chỉ số chính, các nhánh,
  alpha/power/MDE, cỡ mẫu tối thiểu, thời lượng và trạng thái `DRAFT → RUNNING → ENDED | CANCELLED`,
  cùng cờ `contaminated` (bị nhiễu).
- **Cỡ mẫu** (FR-6.15): \(n = (z_{1-\alpha/2} + z_{1-\beta})^2 \cdot [p_0(1-p_0) + p_1(1-p_1)] / (p_1-p_0)^2\),
  với \(p_1 = p_0(1+\text{MDE})\) và z tính bằng `statistics.NormalDist`. Tham số `incrementality.*` null thì báo
  `experiment_params_unset` (không tự đặt số). Cỡ mẫu lớn hơn lưu lượng dự kiến trong `max_test_days` thì báo
  `experiment_underpowered`.
- **Kiểm định:** two-proportion z-test gộp phương sai, p-value hai phía tính bằng `math.erfc`, khoảng tin cậy của
  chênh lệch. Kết quả được đối chiếu với số tính tay trong `TestB2Statistics`. CPA chỉ báo cáo mô tả.
- **Chống xem trộm (peeking):** chỉ kết luận khi đã đủ `min_test_days` VÀ mọi nhánh đạt cỡ mẫu. Trước đó trạng thái là
  `insufficient_data`. Số liệu không hợp lệ thì báo `experiment_data_invalid`. Kết quả chỉ là đề xuất, kèm phương pháp
  đo và mức tin cậy, không tự tạo CR.
- **Khoá đối tượng** (AC-27, FR-6.14): khi test đang RUNNING, CR sửa campaign hoặc ad set của test (và đối tượng con,
  qua campaign) bị từ chối với rule `EXPERIMENT_LOCK`, mã `E_EXPERIMENT_ACTIVE`, ở cả ba điểm create, approve và
  pre_execute.
  - Ngoại lệ là hành động bảo vệ PB-01/PB-07 và rollback: được đi tiếp, nhưng test bị đánh dấu `contaminated`.
    Kill switch và breaker không phải CR nên không đi qua check này.
  - Facts về khoá chỉ do máy chủ đọc từ sổ (khoá context `experiment_lock`); bộ cung cấp facts không ghi đè được
    (`test_forged_lock_facts_are_dropped`).
- **Start/stop** là hành động trực tiếp của vai trò DECIDE, không phải CR. Start cần cờ policy live, vì không có policy
  live thì khoá không có tác dụng (`policy_live_required`). Stop cần lý do. Câu hỏi về điểm này ở §11.

### 3.4 B3 — audience (`ptt_meta/audiences.py`, `ptt_meta/meta_audience_mock.py`)

- Ba loại audience. Mỗi yêu cầu là một CR, và mức R lấy từ ma trận, không lấy từ người gọi:
  - rule `create_audience_rule`: R1;
  - lookalike `create_lookalike`: R1. Bị từ chối nếu khách có Special Ad Category hoặc chưa rõ SAC (fail closed).
    Lookalike dựng từ audience CRM list được ghi thành `customer_list_upload` nên là R3;
  - CRM list `customer_list_upload`: R3, NEVER_AUTO, cần hai người duyệt.
  - Refresh tạo CR mới cùng loại. Nếu CR cũ còn mở thì nhận 409 `object_locked` (khoá một CR mỗi đối tượng của D2).
- **Bằng chứng đồng ý:** admin ghi qua `POST /audiences/consents`, gồm người ghi, thời điểm và mã tham chiếu.
  Không có tham chiếu thì không tạo được CR (`audience_consent_missing`). API không nhận cờ "đã đồng ý" từ body.
- **PII:** API không nhận danh sách. Body chỉ mang `source_ref` trỏ tới file CSV dưới `PTT_META_AUDIENCE_LIST_ROOT`
  (quy tắc đường dẫn của D11: realpath, chặn `..`, symlink và URL) hoặc nguồn được tiêm vào.
  - Danh sách được chuẩn hoá và băm SHA-256 trong bộ nhớ: email trim + lowercase; số điện thoại chỉ giữ chữ số,
    số 0 đầu đổi thành mã quốc gia (mặc định 84, đổi bằng `PTT_META_AUDIENCE_PHONE_COUNTRY_CODE`); tên trim +
    lowercase + bỏ dấu câu.
  - Chỉ lưu số dòng, sha256 của cả danh sách đã băm và tham chiếu nguồn. Lỗi validate chỉ có số dòng và loại lỗi.
  - Executor đọc và băm lại; nếu sha256 khác lúc tạo thì từ chối. Sau đó gửi một lần qua `WriteQuotaGate` tới
    `MetaAudienceMock` bằng token `ads_management`; token chỉ đọc thì CR bị giữ lại.
  - Quét PII: chuỗi canary thô và dạng đã băm không xuất hiện ở bất kỳ bảng public nào, audit hay phản hồi nào
    (test không DB, DB và E2E).

### 3.5 B4 — bandit creative (`ptt_meta/creative_bandit.py`)

- Thompson sampling, hậu nghiệm Beta(1+s, 1+n−s) cho từng ad, chỉ số thành công là conversions/impressions.
  Mỗi ad set lấy 2000 mẫu bằng `random.Random(seed)`. Seed bắt buộc (`bandit_seed_required`) và được ghi vào sổ.
  Cùng đầu vào và cùng seed cho ra cùng kết quả, so từng byte JSON.
- **Bỏ qua ad set:**
  - learning_status là `LEARNING`, `FAIL` hoặc `LEARNING_LIMITED`: `bandit_skip_learning`;
  - khác `SUCCESS`, kể cả thiếu dữ liệu: `bandit_skip_unknown_learning`;
  - đang cooldown (`cooldown_until`, hoặc `last_significant_edit_at` + `learning.cooldown_days_after_significant_edit`):
    `bandit_skip_cooldown`;
  - đã có lô trong `change_batching.window_days`: `bandit_skip_batch_window`.
  - learning_status được đọc từ `meta_entities`, không nhận từ body.
- **Đủ dữ liệu:** ad chưa đạt `min_impressions_per_arm` thì không được quyết định (`undecided`).
- **Tạm dừng:** khi PB-03 báo mỏi (frequency_7d > `PB-03.frequency_7d`, mặc định 3.0) hoặc khi
  prob_best < `creative_bandit.pause_below_prob_best`. Tham số này mới thêm và đang null, tức là chưa dùng.
  Mỗi đề xuất tạm dừng là một CR `pause_ad`, nguồn human, `diff.proposed_by = creative_bandit`, kèm ghi chú
  "có nguy cơ học lại". CR luôn cần người duyệt, không bao giờ ACTIVE.
- **Creative mới:** số mới ≤ `max_new_ads_per_batch` và số mới / (giữ lại + số mới) ≤ `max_explore_share`, kiểm bằng
  số nguyên và `Fraction`. Một trong hai tham số null thì không đề xuất creative mới (`bandit_params_unset`).
  Có property test chạy nhiều seed.
  - Mỗi ứng viên chỉ khác ad tốt nhất đúng một nhãn trong hook / cta / format / offer_presentation, và mọi ứng viên
    cùng một nhãn. Vi phạm thì từ chối cả lô của ad set đó (`bandit_one_variable_violation`).
  - Creative mới chỉ được ghi vào sổ với `next_step = draft_campaigns_preflight`, status PAUSED. Nó phải đi đường nháp
    D11 và pre-flight; bandit không tạo CR thêm creative.
- `frequency_7d` được tính gần đúng bằng impressions/reach trong 7 ngày, lấy từ dòng `daily_performance` cấp ad.

## 4. Phần C — API, E2E, AC-29 (commit 3)

### 4.1 C1 — route mới (đề xuất, chờ anh duyệt)

Prefix Nest là `/api/v1/meta-agent`, controller mới `Gd3GrowthController`, có `StaffOnlyGuard`.
Bảng route Python và Nest khớp nhau (`meta-gd3.http.spec.ts`). Ba cờ D12 đã được thêm vào `GD3_FLAGS` / `GD3_DISABLED`,
nên chỉ bật một cờ D12 vẫn nạp được `MetaGd3Module`. Khách (portal) gọi route D12 nhận 404.

| Route | Tên | Cờ | Vai trò | Mã lỗi chính |
|---|---|---|---|---|
| `POST /experiments` | experiment.create | experiments | DECIDE | `experiment_params_unset` 409, `experiment_underpowered` 409, `experiment_invalid` 400, `ad_account_not_in_client` 404 |
| `POST /experiments/{id}/start` | experiment.start | experiments | DECIDE | `policy_live_required` 404, `experiment_status_conflict` 409, `experiment_objects_conflict` 409 |
| `POST /experiments/{id}/stop` | experiment.stop | experiments | DECIDE | `reason_required` 400 |
| `GET /experiments/{id}` | experiment.detail | experiments | VIEW | `not_found` 404 (tenant khác), `client_scope_denied` 403 |
| `GET /experiments` | experiment.list | experiments | VIEW | — |
| `POST /audiences/consents` | audience.consent | audiences | ADMIN | `reference_required` 400 |
| `POST /audiences` | audience.create | audiences + cr_core | DECIDE | `audience_consent_missing` 409, `audience_lookalike_sac_restricted` 409, `audience_path_*` 400, `audience_list_root_missing` 503 |
| `POST /audiences/{id}/refresh` | audience.refresh | audiences + cr_core | DECIDE | `object_locked` 409 |
| `GET /audiences/{id}` | audience.detail | audiences | VIEW | 404 / 403 |
| `GET /audiences` | audience.list | audiences | VIEW | — |
| `POST /bandit/runs` | bandit.run | bandit + cr_core | DECIDE | `bandit_seed_required` 400, `bandit_invalid` 400, `bandit_algorithm_unsupported` 409, `bandit_inputs_unavailable` 503 |
| `GET /bandit/runs/{id}` | bandit.detail | bandit | VIEW | 404 / 403 |

- Vai trò: DECIDE = admin_tenant, approver, media_buyer (không có AM, theo tinh thần A1). VIEW = DECIDE + AM.
  ADMIN = admin_tenant. Python kiểm lại vai trò từ DB.
- Cờ tắt thì nhận 404 `gd3_experiments_disabled` / `gd3_audiences_disabled` / `gd3_bandit_disabled` trước khi chạm DB.
- Body có khoá ngoài danh sách cho phép (actor, tenant_id, role, status, risk_level, learning_status, ...) thì nhận
  400 `unknown_fields`.
- Audit `gd3_api.experiment.*`, `gd3_api.audience.*`, `gd3_api.bandit.*` có request_id; `object_ref` là id của
  experiment / audience / run; không có PII.
- Không làm UI mới cho D12; màn A/B và Audience trên ops-web để đợt sau.

### 4.2 C2 — E2E Nest → `python -m ptt_meta.cr_api` → PG tạm

- Seed mới `tests/gd3_e2e_growth_seed.py`, gồm:
  - ad account riêng;
  - policy phạm vi account với `incrementality.*` và `creative_bandit.*`;
  - `meta_entities` có trạng thái SUCCESS và LEARNING, cùng dòng `daily_performance` cấp ad;
  - file CSV giả (canary FAKE) và lệnh executor audience dùng fake.
- Ca mới:
  - (i) mỗi cờ D12 tắt thì 404 `*_disabled` và DB không đổi;
  - (j) A/B: tạo, start (audit có X-Request-Id), CR trên nhánh bị `REJECTED_BY_POLICY` với `E_EXPERIMENT_ACTIVE`,
    stop thiếu lý do thì 400, stop rồi CR mới không còn FAIL nào;
  - (k) AM ghi consent thì 403. Admin ghi consent, rồi CRM list ra R3 `customer_list_upload`. Buyer duyệt (vẫn PENDING),
    approver duyệt (2 chữ ký). Executor fake gọi 1 lần với 2 dòng; không có token và không có PII thô hay đã băm
    trong mọi bảng public và trong phản hồi;
  - (l) bandit bỏ qua ad set LEARNING. Hai ad set có số liệu giống nhau, cùng seed, cho prob_best giống nhau. CR
    `pause_ad` có nguồn human, `proposed_by = creative_bandit`; AM xem được run;
  - (m) AM thì 403 ở experiments và bandit. Khoá giả actor / tenant_id / role / status / risk_level thì 400.
    Khách ngoài phạm vi thì 403. Tenant B thì 404, danh sách rỗng. DB không đổi.
  - A1 (AM tạo nháp thì 403) đã có từ Phần A, ca (h).
- **Kết quả: 21/21, hai lần liên tiếp** (lần 1 trên DB mới từ template, lần 2 chạy lại trên cùng DB).
  Có 16 test D11 (đã gồm A1) và 5 test D12.
- **Test cũ sửa ở C2 và lý do:**
  - `tests/gd3_e2e_seed.py` thêm `"blackout.windows_ad_account_tz": []` vào policy tenant của E2E.
    Giờ cấm mặc định `00:00-06:00` theo giờ ad account, nên chạy E2E trong khung giờ đó thì mọi CR được duyệt đều bị
    giữ `BLACKOUT`. Đã kiểm lúc 00:30 giờ HCM: E2E D11 gốc (`be106240`) hỏng 2/16 ở (b) và (h); sau khi sửa,
    21/21 ở mọi giờ. Blackout vẫn được test ở bộ D5.
  - Danh sách controller của module test có thêm `Gd3GrowthController`, và env Python có thêm `PTT_META_AUDIENCE_LIST_ROOT`.
- Tiến trình Python và role `gd3_e2e_rls_app` được dừng/xoá trong `afterAll`, giống D11.

### 4.3 C3 — AC-29 và NFR-R.5

- `tests/test_meta_agent_gd3_d0_no_llm.py`: `PY_PATTERNS` thêm `experiments*`, `audiences*`, `creative_bandit*`,
  `gd3_ledger*`, `meta_audience_mock*`, và `D12_MODULES` có trong cả hai vòng kiểm. Kết quả `llm_paths == []`,
  không có đường nào tới LLM.
- `tests/test_meta_agent_gd3_safety.py`: 37/37. Bộ NFR-R.5 không bị sửa; ca an toàn của D12 (khoá, PII) nằm trong bộ D12.

### 4.4 Test theo yêu cầu (mọi test DB đều chạy 2 lần trên DB sạch)

| Yêu cầu | Test | Kết quả |
|---|---|---|
| A1 (AM không tạo nháp / pre-flight) | `TestA1DraftRoles` (4), E2E (h) | xanh ×2 |
| A2 (JSON nhiều lớp) | `TestA2MultiEncoded` (3), `TestA2Api` | xanh ×2 |
| Cờ OFF, snapshot D3, check live không đổi | `TestB0Flags` (5), E2E (i) | xanh ×2 |
| Sổ chỉ ghi thêm, tách D10/D5 | `TestB1Ledger`, `TestLedgerOnPostgres` | xanh ×2 |
| FR-6.15 cỡ mẫu, z-test | `TestB2Statistics` (2) | xanh ×2 |
| AC-27 khoá ở create/approve/pre_execute, bảo vệ, fail closed | `TestB2Experiments` (8), `TestExperimentLockOnPostgres` (2), E2E (j) | xanh ×2 |
| FR-10.6/10.7 R1/R3, consent, băm, PII | `TestB3Normalisation`, `TestB3Audiences` (8), `TestAudiencesOnPostgres`, E2E (k) | xanh ×2 |
| AC-28 learning, cooldown, trần thăm dò, một biến, seed | `TestB4BanditCore` (6), `TestB4BanditRun` (2), `TestBanditOnPostgres`, E2E (l) | xanh ×2 |
| C1 route, cờ, vai trò, khoá giả, tenant B | `TestC1Routes` (8), E2E (m), `meta-gd3.http.spec.ts` | xanh ×2 |
| AC-29 | `test_meta_agent_gd3_d0_no_llm.py` | `llm_paths == []` |
| NFR-R.5 | `test_meta_agent_gd3_safety.py` | 37/37 |
| Không có file .sql D12 | `TestNoD12Migration` | xanh |

Tổng: `test_meta_agent_gd3_d12.py` có 49 test (không DB), `test_meta_agent_gd3_d12_db.py` có 6 test DB, E2E thêm 5.

**Lệnh chính** (PG tạm `127.0.0.1:55459`, DB có chữ `test`):
- `PTT_META_GD3_D12_TEST_DATABASE_URL=…/rnosai_d12db_test /tmp/d10venv/bin/python -m pytest tests/test_meta_agent_gd3_d12_db.py`: 6 passed, ×2.
- `PTT_META_GD3_E2E_TEST_DATABASE_URL=…/rnosai_d12e2e_test PTT_META_GD3_E2E_PYTHON=/tmp/d10venv/bin/python npx jest src/meta-agent/meta-gd3.cr-api.e2e.spec.ts`: 21 passed, ×2.
- So sánh: `/tmp/gd3_d12_pytest_cmp.sh`, `/tmp/gd3_d12_js_cmp.sh` (chỉ chứa lệnh, không có khoá).
  Log nằm ở store của agent, thư mục `gd3-d12/`.

## 5. C4 — so sánh tuần tự D11 (`be106240`) với D12

Chạy lần lượt: D11 trước, rồi D12, từng lệnh một. Số D11 là số thực tế của lần chạy này.
D12 là working tree trên `c1ab67f9`, cộng thay đổi của commit 3.

| Bộ | D11 | D12 | Ghi chú |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB (venv) | 7 / 1044 / 1 | 7 / 1099 / 1 | +55 (49 không DB + 6 DB); cùng tập lỗi |
| pytest có DB (python3) | 7 / 1012 / 33 | 7 / 1067 / 33 | +55; cùng tập lỗi |
| pytest không DB | 2 / 812 / 238 | 2 / 862 / 243 | +50 pass, +5 skip (test DB D12); cùng tập lỗi (*) |
| pytest `test_meta_studio*.py` | 49 | 49 | — |
| Token venv / python3 | 27 / 1 · 3 / 24 / 1 | 27 / 1 · 3 / 24 / 1 | cùng 3 lỗi có sẵn |
| GĐ2 autonomy/trust/backtest/shadow | 29 / 17 | 29 / 17 | — |
| Snapshot D3 khi cờ D5 tắt | xanh | xanh | vẫn khớp từng byte (nằm trong bộ có DB) |
| Test DB D11 | 67 / 67 | 67 / 67 | nằm trong bộ có DB của D12 |
| Jest ptt-crm-api (`--maxWorkers=4`) | 32 / 6325 / 26 | 32 / 6325 / 31 | +5 skip (E2E D12 khi thiếu biến); cùng tập lỗi |
| Vitest ops-web | 9 / 1793 | 9 / 1793 | cùng tập lỗi |
| Portal `npm run test:unit` | 103 / 103 | 103 / 103 | — |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | cùng danh sách lỗi (seo-agent, có sẵn) |
| NFR-R.5 | 37 / 37 | 37 / 37 | — |
| E2E Nest → cr_api → PG | 14 / 16 lúc 00:30 (blackout) | 21 / 21 ×2 | xem §4.2 |

(*) Báo cáo D11 ghi bộ không DB là 2/848/202. Lần đó shell còn biến DB an toàn cũ (cổng 55458) nên 36 test vẫn chạy.
Lần này đã `unset` biến đó, nên cả hai nhánh cùng ra 812/238 cho D11; so sánh vẫn cùng điều kiện.

- **Không có lỗi mới.** Danh sách test lỗi được so bằng `diff`: `SAME_FAILURES` ở cả 7 bộ pytest, `SAME_JEST_FAILURES`,
  `SAME_VITEST_FAILURES`, `SAME_TSC`.
- **Test mới:** pytest +55 (D12 49 không DB, 6 DB); E2E +5 (i)–(m); Jest không thêm test chạy ngoài E2E.
- **Test cũ đã sửa và lý do:**
  - Phần A: `test_meta_agent_gd3_d11.py::test_roles_and_scope`, E2E (g)/(h), `gd3_e2e_draft_seed.py`, `meta-gd3.http.spec.ts`
    (AM không còn tạo nháp được).
  - `meta-gd3.http.spec.ts`: thêm 12 tên route D12 vào bảng so với Python.
  - `test_meta_agent_gd3_d13_api.py`: phép thay tham số trong test "mọi route 404 khi tắt" thêm `experiment_id`,
    `audience_id`, `run_id`.
  - `test_meta_agent_gd3_d0_no_llm.py`: thêm module D12 vào phạm vi quét AC-29.
  - `tests/gd3_e2e_seed.py`: tắt cửa sổ blackout trong policy E2E (§4.2).
  - `meta-gd3.cr-api.e2e.spec.ts`: thêm controller D12 và env danh sách.

## 6. C5 — dọn dẹp

- Đã dừng Postgres tạm (`/opt/homebrew/opt/postgresql@16/bin/pg_ctl -D /tmp/pgd12 stop -m fast`) và xoá `/tmp/pgd12`.
  Kiểm lại: không còn thư mục, không còn tiến trình postgres của `/tmp/pgd12`.
- `pgrep` không còn tiến trình Nest/Jest, Python GĐ3 (`cr_api`), Vitest, Next dev, Chromium hay Playwright.
  D12 không chạy Playwright hay Next dev.
- E2E tự xoá role `gd3_e2e_rls_app` (kèm GRANT `meta_entities` của seed D12) và thư mục tạm upload/danh sách trong `afterAll`.
- Script tạm chỉ chứa lệnh, không chứa khoá: `/tmp/gd3_d12_pytest_cmp.sh`, `/tmp/gd3_d12_js_cmp.sh`, cùng log
  `/tmp/gd3_d12_*_cmp.log` và `/tmp/pgd12*.log` (để lại cho anh xem).
- Worktree D11 sạch; `tsconfig.tsbuildinfo` đã được trả về như cũ.

## 7. Tổng kết chuỗi D0–D14

| Đợt | Nội dung | PR / nhánh (base) | Cờ chính | Trạng thái |
|---|---|---|---|---|
| D0 | 16 cờ mặc định OFF, WorkflowPort, mock ghi Meta có rate limit | [#67](https://github.com/sdadtuan/RNOSAI/pull/67) `gd3-d0` (main) | catalog 16 cờ | draft, chờ gộp |
| D1 | Sửa review D0, migration ChangeRequest / kill switch / breaker / workflow | [#68](https://github.com/sdadtuan/RNOSAI/pull/68) `gd3-d1` (d0) | — (migration) | draft |
| D2 | Core ChangeRequest, state machine, idempotency, khoá 1 CR/đối tượng | [#69](https://github.com/sdadtuan/RNOSAI/pull/69) `gd3-d2` (d1) | `CR_CORE` | draft |
| D3 | Kill switch K0–K5, `ptt_meta_k0_active()`, bước 1 policy | [#70](https://github.com/sdadtuan/RNOSAI/pull/70) `gd3-d3` (d2) | `KILL_SWITCH`, `KILL_K0` | draft |
| D4 | Circuit breaker CB-01..11, gateway quota, bước 2 & 10 | [#71](https://github.com/sdadtuan/RNOSAI/pull/71) `gd3-d4` (d3) | `BREAKERS`, `WRITE_GATEWAY` | draft |
| D5 | Policy Engine chặn thật | [#72](https://github.com/sdadtuan/RNOSAI/pull/72) `gd3-d5` (d4) | `POLICY_LIVE` | draft |
| D6 | Approval Engine R2/R3/R4, SLA | [#73](https://github.com/sdadtuan/RNOSAI/pull/73) `gd3-d6` (d5) | `CR_APPROVAL` | draft |
| D7 | Executor tất định qua WriteQuotaGate, timer Postgres | [#74](https://github.com/sdadtuan/RNOSAI/pull/74) `gd3-d7` (d6) | `EXECUTOR` | draft |
| D8 | Verify sau ghi, theo dõi 24–72h, rollback | [#75](https://github.com/sdadtuan/RNOSAI/pull/75) `gd3-d8` (d7) | `ROLLBACK` | draft |
| D9 | Xoay khoá token, tách quyền đọc/ghi, bộ đếm Full access | [#76](https://github.com/sdadtuan/RNOSAI/pull/76) `gd3-d9` (d8) | `TOKEN_ROTATION` | draft |
| D10 | Mức tự chủ L2/L3, PB-01/07/08 | [#77](https://github.com/sdadtuan/RNOSAI/pull/77) `gd3-d10` (d9) | `L2_AUTO`, `L3_PLAYBOOKS` | draft |
| D13 | API GĐ3 (Nest → Python), RBAC, audit, UI Ops/Portal | [#78](https://github.com/sdadtuan/RNOSAI/pull/78) `gd3-d13` (d10) | `PORTAL_SUMMARY` + cờ của từng route | draft |
| D14 | NFR-R.5, E2E Nest → cr_api → PG, UI-QA Playwright | [#79](https://github.com/sdadtuan/RNOSAI/pull/79) `gd3-d14` (d13) | — | draft |
| D11 | Campaign nháp luôn PAUSED, upload creative, pre-flight, facts máy chủ | [#80](https://github.com/sdadtuan/RNOSAI/pull/80) `gd3-d11` (d14) | `DRAFT_CAMPAIGNS` | đã duyệt, draft |
| D12 | A/B test, audience, bandit creative + điểm chốt D11 | PR D12 `gd3-d12` (d11) | `EXPERIMENTS`, `AUDIENCES`, `BANDIT` | draft, chờ duyệt |

(Tên cờ đầy đủ là `PTT_META_AGENT_<tên>_ENABLED`, riêng `PTT_META_AGENT_KILL_K0`; danh sách chuẩn ở `docs/meta-agent-flags.md`.)

### 7.1 Bảng kiểm trước khi gộp nhánh / bật chế độ khô (`PTT_META_CAMPAIGN_WRITE_STUB=1`)

- [ ] **Thứ tự gộp** theo chồng nhánh: D0 → D1 → … → D10 → D13 → D14 → D11 → D12.
  Mỗi PR có base là nhánh trước nó; gộp từ dưới lên, không squash lẫn giữa các đợt.
- [ ] **Migration:** chỉ có các file D1 (`2026-12-19-meta-agent-gd3-cr-core / risk-controls / workflow`,
  `-d2-cr-workflow`, `-d3-k0-function`). D2–D14 không thêm `.sql`. Chạy thử trên bản sao staging trước, không chạy
  trên production khi chưa có lệnh.
- [ ] **GRANT còn treo:** `meta_policies` SELECT/INSERT (sổ D10/D12), `meta_entities` SELECT (D12),
  `meta_ad_creative_links` / `creative_submissions` (D11), các bảng RW/RO như seed E2E D14.
  Không cấp BYPASSRLS.
- [ ] **Biến môi trường khi dry-run:** `PTT_META_CAMPAIGN_WRITE_STUB=1`, khoá ký GĐ3 riêng, `PTT_META_CREATIVE_UPLOAD_ROOT`,
  `PTT_META_AUDIENCE_LIST_ROOT` (thư mục nội bộ, không public), các cờ bật từng nhóm theo thứ tự
  `CR_CORE → KILL_SWITCH → BREAKERS → POLICY_LIVE → CR_APPROVAL → …`. `PTT_META_AGENT_KILL_K0` vẫn OFF.
- [ ] **Write gate trong tiến trình cr_api:** chưa có. Khi cờ write gateway bật, CR được duyệt qua API sẽ
  `ON_HOLD [WRITE_QUOTA]` tới khi worker có gate xử lý (E2E (a), (k)).
- [ ] **Worker / timer / systemd:** chưa nối (đúng ràng buộc). Cần trước khi CR tự chạy sau duyệt.
- [ ] **Giờ cấm:** mặc định `00:00-06:00` theo giờ ad account. Dry-run ban đêm sẽ thấy CR `ON_HOLD [BLACKOUT]`.
- [ ] **Tham số null cần chủ sở hữu chốt:** `incrementality.*`, `creative_bandit.max_new_ads_per_batch / max_explore_share
  / pause_below_prob_best`. Khi còn null, A/B không start được và bandit không đề xuất creative mới.
- [ ] **UI:** chưa có màn D12 (A/B, Audience, Bandit) trên ops-web.

## 8. Còn thiếu cho pilot thật

Phần từ D11 §12 vẫn còn nguyên:
- token `ads_management` thật qua cổng pilot;
- transport Graph thật cho tạo/upload;
- diễn tập trên ad account thử;
- reader đọc lại từ Graph;
- rollback / archive nháp (`archive_draft` R2);
- ghi `meta_api_calls` cho nháp;
- write gate trong cr_api.

Phần D12 thêm:
- Transport Graph thật cho Custom Audience (`/act_{id}/customaudiences` + `/users` theo lô). Hiện chỉ có `MetaAudienceMock`.
- Nguồn danh sách CRM thật: xuất từ CRM ra thư mục nội bộ, có quy trình ghi consent của admin.
- Bảng riêng (bản nháp SQL ở §3.2) nếu sổ trên `meta_policies` không đủ cho truy vấn hoặc báo cáo.
- Nhãn creative (hook / cta / format / offer_presentation) chưa có nguồn DB. Hiện bandit nhận nhãn qua spec của ad set.
- Số liệu A/B lấy từ `daily_performance` (`arm_metrics_pg`). Chưa có reader insights theo ngày tách riêng cho nhánh test.
- CR R3 "bật nhánh test" (`ab_test`) và CR thêm creative (`bandit_add_creative`) đã có ánh xạ change_type nhưng chưa có
  route hay luồng tạo.
- `frequency_7d` gần đúng (impressions/reach); nên lấy frequency thật từ insights.

## 9. Ràng buộc đã giữ

- Nhánh tách từ `be106240`; worktree D11 không đổi (`git status` sạch sau so sánh).
- 16 cờ GĐ3 và `PTT_META_AGENT_KILL_K0` mặc định OFF; cờ chỉ bật trong env của test.
- Không gọi Meta / LLM / Zalo thật, không thông báo thật, không mạng ra ngoài trong test. Transport duy nhất là fake
  trong tiến trình.
- PII và token trong test là giả, đánh dấu FAKE, sinh ngẫu nhiên trong tiến trình. Không đọc `.env`. Không in khoá ra log.
- Không tạo role BYPASSRLS, không nới RLS, không tắt trigger. Không sửa migration cũ, không thêm `.sql`.
- Snapshot D3 vẫn khớp từng byte. `meta_response.cr_edits` / `kill_switch_halt` không bị ghi đè.
  `GET /api/v1/meta/budget-recommendations` và route B15 không đổi. Hành vi D11 chỉ đổi đúng A1/A2.
- Không nối worker / timer / systemd. Không commit `html-templates*`, `.DS_Store`, `releases/`, `database.db`,
  PDF khách, `test-results/`, `playwright-report/`, trace.
- Chỉ dùng PG tạm cổng 55459. Không đụng `rs.pttads.vn`, `portal.pttads.vn`, cổng 5432/5433.
- pytest, Jest, Vitest, tsc chạy tuần tự từng lệnh.

## 10. Không merge, không deploy, không bật cờ

D12 là mốc cuối của chuỗi D0–D14. Sau PR này không còn đợt code nào; việc tiếp theo là gộp nhánh, dry-run và pilot,
mỗi bước chờ anh duyệt.

## 11. Câu hỏi cần anh duyệt

1. **AM ở `creative.upload`:** có giữ AM ở bước kiểm file này không? Bước này không tạo CR và không gọi Meta.
2. **Vai trò route D12:** tạo/chạy cho DECIDE (không có AM), xem cho VIEW, ghi consent chỉ admin_tenant. Anh có duyệt không?
3. **Start/stop A/B là hành động trực tiếp** (DECIDE, có audit, cần policy live), không phải CR. Có cần đổi thành CR
   (ví dụ R2) không?
4. **Nơi lưu:** giữ sổ trên `meta_policies` (không migration), hay lên lịch bảng riêng theo bản nháp §3.2?
5. **Sổ hỏng thì khoá cả tenant:** khi cờ experiments bật, một dòng sổ hỏng chặn mọi CR của tenant. Có chấp nhận
   fail closed ở phạm vi tenant không, hay muốn thu hẹp về ad account?
6. **Lookalike từ CRM list → `customer_list_upload` (R3):** có đồng ý không?
7. **Tham số bandit mới** `creative_bandit.pause_below_prob_best` (null): giữ thêm không, và giá trị nào?
8. **Ánh xạ `ab_test` / `bandit_add_creative`** đã khai nhưng chưa có route tạo: giữ để đợt sau dùng, hay bỏ?
9. **Seed E2E tắt blackout** để test không phụ thuộc giờ chạy: anh có đồng ý sửa test cũ này không?
