# GĐ3b D11 — M10 (Phần 1): campaign nháp luôn PAUSED, upload creative, pre-flight trước CR, facts phía máy chủ cho cr_api

Nhánh `feat/meta-agent-gd3-d11`, tách từ `feat/meta-agent-gd3-d14` tại `b99764a6`. Ba commit: Phần A `866407fa`, Phần B `237ec2fb`, Phần C (commit 3, kèm báo cáo này). Không merge, không deploy, không bật cờ, không đụng server hay DB production.

## Tóm tắt

- **Campaign nháp luôn PAUSED.** Code tự đặt `status = "PAUSED"` ở cả ba cấp campaign → ad set → ad. Trước mọi lệnh gọi transport, gateway quét đệ quy toàn bộ payload. Chỉ cần một trường status khác `PAUSED` ở bất kỳ đâu là bị từ chối cứng với mã `draft_status_not_paused`, có audit và không tạo đối tượng nào. Sau khi tạo, status trả về được đọc lại; nếu khác PAUSED thì coi là lỗi nghiêm trọng.
- **Pre-flight BLOCK không tạo CR (AC-19).** Cả 5 loại mẫu vi phạm đều BLOCK và số CR không đổi, trên bộ nhớ lẫn Postgres tạm. WARN vẫn tạo CR nhưng bắt buộc người duyệt.
- **Một đường ghi duy nhất.** Nháp đi qua ChangeRequest `create_draft` / `create_campaign`, rồi policy D5, duyệt D6, executor có K0–K5, breaker, quota và token ghi `ads_management`. Upload creative gắn vào `meta_ad_creative_links`.
- **API:** 4 route mới trên cr_api và Nest (đều là đề xuất), nằm sau cờ `PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED` (mặc định OFF). Route B15 `/api/v1/meta/ads-ops/*` không đổi. **Không có UI mới ở D11.**
- **Kết quả test:**
  - D11 không DB + DB: 67/67, chạy 2 lần trên DB sạch.
  - E2E Nest → cr_api → Postgres: 16/16, 2 lần (D14 là 8/8).
  - NFR-R.5: 37/37. AC-29: `llm_paths == []`.
  - So sánh tuần tự với D14: không có lỗi mới ở bộ nào.
- **Phát hiện chính, cần anh quyết (§13):**
  1. `account_manager` gọi được route tạo nháp (đúng RBAC đề xuất). Nhưng facts máy chủ không cấp cap `meta_agent_rec:decide` cho vai trò này, nên policy D5 từ chối CR với `DENY(CAP)`. Hệ thống đóng an toàn, em không nới luật.
  2. K4/K5 không chặn CR nháp do người tạo. Đây là thiết kế D3 (K4 so theo playbook_code, K5 chỉ chặn nguồn agent/playbook).

## 1. Cách chia phạm vi

- **Phần A (commit 1):** các điểm đã chốt từ review D14.
  - A1: facts phía máy chủ cho `cr_api.build_deps` + E2E duyệt R2/R3.
  - A2: sửa lỗi "React is not defined" của Vitest portal.
  - A3: câu chữ L2 và định dạng tiền vi-VN.
- **Phần B (commit 2):** lõi Python nháp PAUSED, pre-flight, executor, upload creative, registry, test không DB và DB.
- **Phần C (commit 3):** route cr_api + Nest, E2E draft, AC-29, so sánh tuần tự với D14, báo cáo này.
- **Không làm ở D11:** D12 (A/B test, audience, creative bandit); FR-10.2 "LLM gợi ý cấu trúc"; đường bật campaign (FR-10.9, CR R3 riêng); UI.
- **Các câu đã chốt từ D14 nhưng KHÔNG làm code ở D11:**
  - #3: `GRANT SELECT, INSERT ON meta_recommendations` là bước deploy sau.
  - #4: giữ nguyên 32 ảnh QA của D14.
  - #5: KHÔNG mở tab CR cho account_manager / media_buyer.
  - #7: `SHIFT_PCT` để dành tới khi có CR dịch chuyển ngân sách thật.

## 2. Bước 0 — khảo sát

1. **Hiện trạng trên `b99764a6` khớp đề bài:**
   - Cờ draft đã khai báo nhưng chưa có code nào đọc.
   - `GD3_FLAGS` chưa có cờ draft.
   - `ads_ops.py`: payload không có trường status, không gọi Graph.
   - `creative_upload.py`: chỉ trả stub.
   - `write_gateway` / `meta_write_mock` chỉ sửa đối tượng đã có.
   - `CHANGE_TYPE_BY_ACTION` chưa có `create_draft`.
   - `CREATE_PAUSED` chỉ nhìn `action.status` ở cấp trên cùng.
   - `PREFLIGHT_CODES` chưa có `create_draft`.
2. **Nơi gọi `ads_ops` / `creative_upload` / `meta-ads-ops`:**
   - Python: chỉ `creative_upload.py` (import `ads_ops_enabled`) và mới thêm `draft_campaigns.py`. Các file `ptt_crm/*`, `ptt_channel/*`, `scripts/*` chỉ nhắc tên trong cấu hình, cổng kiểm và RBAC catalog.
   - Nest: `src/meta-ads-ops/*`, `app.module.ts`.
   - ops-web: `OpsNav`, `nav-icons`, `ops-nav-tree`, `lib/meta/ads-ops-url.ts`, `lib/meta/api.ts`, `MetaAlertsTable`, `MetaEditAdLink`.
   - D11 không sửa `ads_ops.py` hay `src/meta-ads-ops/*`. Hook trong `creative_upload.py` chỉ chạy khi cờ draft bật và không ở chế độ stub. Test `test_off_keeps_the_old_stubs_and_writes_nothing` so từng khoá của kết quả stub.
3. **Schema thật trên Postgres tạm (`rnosai_d3_tpl_test`, sau migration):**
   - `meta_ad_creative_links` và `creative_submissions` **không có `tenant_id`, không bật RLS**.
   - `clients`, `client_channel_accounts`, `meta_preflight_checks`, `meta_client_preflight_config`, `meta_client_context` có `tenant_id` và RLS.
   - CHECK `change_type` nhận: `daily_budget`, `status`, `name`, `create_campaign`, `create_adset`, `create_ad`, `update_ad_creative`, `update_ad_copy`.
   - Template không có GRANT nào cho role ứng dụng trên ba bảng `meta_ad_creative_links`, `creative_submissions`, `clients`. Test tự cấp khi chạy (§5.7).
4. **Executor D7 với `create_draft` trước D11:** không có field ghi nên rơi vào `write_field_unknown`. Khi cờ draft tắt vẫn giữ nguyên như vậy (có test). Rollback D8 khôi phục giá trị cũ của trường; đối tượng vừa tạo không có giá trị cũ nên rollback D8 không áp dụng cho nháp (xem §5.5).
5. **cr_api facts:**
   - Trước D11, `approve` / `edit-approve` truyền `context=_facts(c, row)` và `build_deps` không đặt facts.
   - Không handler nào nhận context từ body; body có khoá lạ vẫn trả 400 `unknown_fields`.

## 3. Phần A1 — facts phía máy chủ cho cr_api

- `ptt_meta/cr_api_facts.py`; `build_deps` đặt `server_facts=cr_api_facts`. Deps do test tiêm (`facts=`) vẫn được ưu tiên như cũ.
- **Nguồn của từng fact:**
  - `caps`: vai trò của người ký đọc từ `tenant_role_assignments` trong DB. Nhóm DECIDE (`admin_tenant`, `approver`, `media_buyer`) được `["meta_agent_rec:decide"]`, các vai trò khác được `[]`.
  - `in_client_scope`: true khi phạm vi đã ký là `*` (toàn tenant) hoặc chứa `client_id` của CR (không phân biệt hoa thường). Thiếu client hoặc phạm vi rỗng → false.
  - `data_age_minutes`: `MAX(captured_at)` của `meta_entity_snapshots` cùng tenant, cùng ad account và client, không lấy snapshot ở tương lai, tính theo đồng hồ máy chủ. Không có snapshot → `None`, khi đó policy FAIL `E_STALE_DATA` cho CR agent/playbook.
  - Các fact khác (learning, velocity…) chưa có nguồn DB nên để trống, policy đóng an toàn. Test `test_agent_cr_freshness_comes_from_the_snapshot_other_facts_stay_fail_closed` kiểm điều này.
- **Bằng chứng không nhận từ body:**
  - `test_cr_api_facts_ignores_the_body` (DB): body có `caps` / `in_client_scope` / `data_age_minutes` vẫn ra `caps=[]`.
  - E2E (e): 4 khoá giả trong body → 400, DB không đổi.
  - Em không thêm `caps` / `in_client_scope` vào `FORBIDDEN_FACT_KEYS`, vì provider chỉ đọc DB và danh tính đã ký, không đọc body.
- **E2E duyệt qua Nest so với gọi D6 trực tiếp:**

| Ca | Kết quả |
|---|---|
| (b) R2, approver | chữ ký được ghi, `REQUIRE_APPROVAL(R2)` giống gọi trực tiếp; sau đó `ON_HOLD [WRITE_QUOTA]` vì cr_api chưa có write gate (fail closed) |
| (b) R3 | người thứ nhất: `PENDING_APPROVAL`, thiếu `media_buyer`; cùng người ký lại: `replayed`; người thứ hai khác người: đủ chữ ký |
| (c) media_buyer trong phạm vi | `APPROVED → SCHEDULED`; ký lại là replay |
| (c) ngoài phạm vi / vai trò bị gỡ | 403, không ghi chữ ký |
| (c) account_manager | 403 `role_forbidden` |
| (e) body có caps/actor giả | 400 `unknown_fields` |
| (f) K1 bật | duyệt xong vẫn `ON_HOLD` với `KILL_SWITCH` |

- Assertion cũ của B7 (409 `approval_blocked_by_policy` chỉ vì thiếu facts) đã được thay bằng các ca trên.

## 4. Phần A2, A3

- **A2:** thêm `esbuild: { jsx: 'automatic' }` vào `services/portal-web/vitest.config.ts` (giống ops-web), không sửa nội dung test.
  - `npm run test:unit` của portal: D14 có 2 lỗi / 98 pass (21 file) → D11 103/103 (22 file).
- **A3:**
  - Thẻ tóm tắt Portal (`PortalAgentSummaryCounts`) đổi sang câu đúng cả khi L2 tự áp dụng, không lộ `autonomy_level`.
  - Banner Hàng duyệt: `PendingNotice({ context: 'approvals-gd3' })` chỉ dùng khi tab CR GĐ3 hiện. Trang đề xuất GĐ2 và trường hợp cờ tắt giữ nguyên chữ cũ từng byte (có Vitest).
  - Tiền trong `Gd3Parts.tsx` dùng `changeValueText`: CR có tiền tệ hiện `5.000.000 → 6.100.000 VND`; giá trị không phải số hiện như cũ.
  - Playwright D14 được cập nhật ở 3 spec, chỉ phần assertion chữ.

## 5. Phần B — thiết kế

**Mô-đun mới:**
- `ptt_meta/draft_gateway.py`: đường tạo, quét status, đọc lại.
- `ptt_meta/draft_campaigns.py`: spec, SAC, dựng nháp, pre-flight, CR, executor, upload, registry.
- `ptt_meta/meta_draft_mock.py`: fake Meta cho nháp, có idempotency và tiêm lỗi.

**Hook nhỏ:** `change_type_for`, `build_policy_action`, `CREATE_PAUSED` lồng, `PREFLIGHT_CODES += create_draft`, `cr_api_facts.preflight`, `executor` (uỷ quyền khi cờ bật và CR là nháp), `creative_upload` (cờ tắt giữ nguyên).

### 5.1 B1 — dựng nháp

- Dùng lại `LAUNCH_TEMPLATES`, `build_create_campaign_payload`, `validate_launch_payload` của `ads_ops.py`.
- `build_draft_structure` dựng campaign → ad set → ad (+ creative). Code đặt `status: "PAUSED"` ở cả ba cấp, bỏ qua status người gọi đưa vào.
- `special_ad_categories` luôn được gửi. Category do `decide_sac` (luật cứng FR-10.22 từ `meta_client_context` + quốc gia) quyết, người tạo không chọn được.
  - Ví dụ: advertiser VN với quốc gia VN → NONE. Quốc gia US kèm hồ sơ HOUSING → HOUSING. Trường hợp `manual` → BLOCK.
- **Kiểm trước khi tạo:**
  - ngân sách ≤ trần policy đã resolve (`draft_budget_over_cap` / `_currency_mismatch`);
  - targeting hợp lệ (tuổi, quốc gia);
  - creative thuộc đúng client và có status `approved`;
  - ad account thuộc client và client thuộc tenant.
  - Naming/UTM/pixel chưa có kiểm sẵn nên chỉ ghi đề xuất, không đặt luật mới.
- **Idempotency:**
  - `idempotency_key` của yêu cầu: cùng key, cùng nội dung → trả CR cũ; cùng key, khác nội dung → `idempotency_conflict`.
  - Mỗi bước có `meta_call_key = draft:{cr}:{step}:{cycle}`; id đã tạo được ghi vào `meta_response.draft` nên chạy lại không tạo trùng.

### 5.2 B2 — từ chối cứng mọi status khác PAUSED

- **Ba chỗ kiểm:**
  1. `refuse_status` ở đầu yêu cầu (API: 400 `draft_status_not_paused` + audit `gd3_api.draft.refused`).
  2. `find_non_paused` trong `DraftGateway.create` trước transport.
  3. Bước 5 của policy: `CREATE_PAUSED` nhìn cả cấu trúc lồng trong `action["draft"]`. Kiểm cũ trên `action.status` giữ nguyên.
- **Các trường được quét:**
  - khoá `status`, `configured_status`, `effective_status`, không phân biệt hoa thường;
  - ở mọi độ sâu: dict lồng, `adsets[]`, `ads[]`, creative lồng;
  - chuỗi JSON bên trong chuỗi; chuỗi trông như JSON có status nhưng không parse được → từ chối;
  - lồng sâu quá 12 cấp → từ chối.
  - Giá trị phải đúng chuỗi `"PAUSED"`; `ACTIVE`, `ARCHIVED`, `DELETED`, rỗng, `null`, chữ thường hay kiểu lạ đều bị từ chối.
  - Campaign/ad set/ad không có status cũng bị từ chối (`missing_status`).
- Audit ghi tenant, actor, request_id và vị trí trường vi phạm, không ghi token. Không gọi transport, không tạo đối tượng.
- **Đọc lại sau khi tạo:** status trả về khác PAUSED → `draft_readback_not_paused`, là lỗi nghiêm trọng: có audit, báo kết quả cho breaker, không tính là thành công.
- **AC-19 và tiêu chí D11 là hai việc khác nhau:**
  - AC-19 (spec v2.6) = pre-flight chặn 100% mẫu vi phạm và không tạo CR khi BLOCK.
  - "Lệnh tạo có ACTIVE bị gateway từ chối cứng" là tiêu chí xong của D11 (FR-10.1).
  - Hai việc có test riêng.

### 5.3 B3 — pre-flight trước CR

- `run_preflight` dùng cấu hình tin cậy `load_trusted` và lưu bằng `save_check` (`meta_preflight_checks`).
- BLOCK → không tạo CR, không gọi transport, trả `E_PREFLIGHT_BLOCK` kèm `rule_ids`. Không đọc được kết quả → coi như BLOCK. WARN → tạo CR, bắt buộc người duyệt.
- `create_draft` được thêm vào `PREFLIGHT_CODES`; kết quả lưu ở `meta_response.preflight` và được facts máy chủ đưa vào ở bước approve / pre_execute.
- **Mẫu AC-19:** từ cấm ("chữa khỏi"), thiếu SAC (bị buộc `manual`), URL chết (503), tên miền lạ, ngoài địa lý cho phép. Cả 5 đều BLOCK, số CR không đổi.
- Trên DB, kết quả tốt nhất là WARN, vì luật ngành (`restricted_industries`) chưa có nguồn DB.

### 5.4 B4 — ChangeRequest và thực thi

- CR có `action=create_draft`, `change_type=create_campaign`, items campaign/adset/ad, rủi ro R1, đi qua policy D5 → duyệt D6 → K3 → breaker D4. Không tự áp dụng ngoài luật L2 hiện có.
- **`execute_draft_change_request`:**
  1. kiểm lại cờ draft, cờ write, K0–K5, breaker, quota, token ghi;
  2. upload creative;
  3. tạo campaign PAUSED → ad set PAUSED → ad PAUSED, đọc lại từng bước;
  4. ghi `meta_response.draft` (các id, `image_hash`, `status`, `link_id`). `cr_edits` và `kill_switch_halt` không bị ghi đè (có test);
  5. gắn `meta_ad_creative_links`.
- **Lỗi giữa chừng:**
  - Không xoá, không bật gì; đối tượng đã tạo vẫn PAUSED.
  - Trạng thái PARTIAL (đã tạo một phần) hoặc FAILED (bước đầu lỗi), kèm danh sách id để xử lý tay.
  - Timeout / 5xx → kết quả `unknown`, không tự thử lại.
- Thiếu token hoặc token sai → `ON_HOLD`, tự hết hạn sau 24 giờ; sửa xong thì tiếp tục được.

### 5.5 Rollback nháp (đề xuất, không làm)

D11 không xoá hay archive gì trên Meta. Đề xuất: "rollback" nháp nghĩa là giữ PAUSED và đánh dấu bỏ trên CR. Nếu cần dọn trên Meta thì làm một CR R2 riêng `archive_draft`, có duyệt, chỉ cho đối tượng do CR nháp tạo ra (đối chiếu id trong `meta_response.draft`).

### 5.6 B5 — lớp bảo vệ

- **Kill switch và breaker:** kiểm ngay trước mỗi lệnh tạo/upload (qua `WriteQuotaGate.write`, thứ tự K0 env → cờ write → kill switch → breaker → 30 s/đối tượng → quota).
  - K1–K3 giữ CR; K3 bật giữa chừng → dừng trước lệnh kế tiếp, kết quả PARTIAL, campaign vẫn PAUSED. K0 env và breaker CB-01 cũng chặn.
  - **K4/K5 không chặn nháp do người tạo** (thiết kế D3, xem câu hỏi §13).
- **Token:**
  - Chỉ qua `resolve_meta_write_token` (scope `ads_management`, cổng pilot `PTT_META_CAMPAIGN_WRITE_PILOT*`, mục đích `draft_create`). Token chỉ đọc → từ chối.
  - Test sinh token giả ngẫu nhiên `FAKE-…` trong tiến trình và quét 7 bảng + audit: không thấy token ở đâu.
- **Quota:** mỗi lệnh đi qua bộ đếm điểm ghi D4; khoảng 30 giây áp theo `draft:{meta_call_key}`. Bản ghi `meta_api_calls` dùng kết nối `ptt_jobs`; test chạy với `persist_calls=False`, nên đường ghi `meta_api_calls` cho nháp **chưa được test trên DB** (thiếu cho pilot).
- **Tenant:** mọi đọc/ghi đặt tenant context như code GĐ3, SQL lọc `tenant_id`. Client phải thuộc tenant, ad account phải thuộc client (`client_channel_accounts` JOIN `clients`, `channel='meta'`, `status='active'`).

### 5.7 B6 — upload creative và registry

- **Nguồn file:**
  - Chỉ đọc trong thư mục gốc `PTT_META_CREATIVE_UPLOAD_ROOT` (đề xuất tên; không đặt thì từ chối với `creative_upload_root_missing`).
  - Chặn: đường dẫn ra ngoài gốc (`realpath` + `commonpath`, `..`, đường dẫn tuyệt đối), symlink (`O_NOFOLLOW`), file không phải file thường.
  - URL http(s) → `creative_remote_url_unsupported`, không tải từ mạng (tránh SSRF).
- **Định dạng và kích thước:**
  - Chỉ JPEG/PNG, kiểm bằng magic bytes; video chưa làm.
  - Kích thước tối đa `PTT_META_CREATIVE_UPLOAD_MAX_BYTES` (đề xuất tên), mặc định 8 MiB vì repo chưa có cấu hình sẵn.
  - sha256 dùng để chống trùng.
- Fake trả `image_hash`. Kết quả lưu ở `meta_response.draft` hoặc trong response, không thêm cột.
- **`meta_ad_creative_links` (không có `tenant_id`/RLS):**
  - Mọi truy vấn JOIN `clients` và lọc `clients.tenant_id = tenant hiện tại`.
  - Ghi với `link_source='campaign_write'`. Idempotency dựa vào unique index một-link-active `idx_meta_ad_creative_links_active_ad` + `ON CONFLICT DO NOTHING` + đọc lại. Ad đã gắn creative khác → `creative_link_conflict`, không ghi đè.
  - Không dùng `FOR UPDATE` vì role ứng dụng không có quyền UPDATE trên bảng.
  - Tenant B không đọc hay ghi được link của tenant A (có test DB).
- **Quyền hiện có của role ứng dụng:** không có GRANT nào trên các bảng nháp. **GRANT đề xuất khi deploy** (test tự cấp rồi thu hồi):

```sql
GRANT SELECT ON creative_submissions, meta_client_preflight_config, meta_client_context,
                meta_preflight_dictionaries, meta_object_pins TO <app_role>;
GRANT SELECT, INSERT ON meta_ad_creative_links, meta_preflight_checks TO <app_role>;
```

- **Đề xuất schema để bàn (không làm, không có file `.sql`):** thêm `tenant_id` + RLS cho `meta_ad_creative_links` và `creative_submissions`, thay cho việc dựa vào JOIN `clients`.

## 6. Phần C1 — route mới (đề xuất)

| Route (Nest `/api/v1/meta-agent/…` → cr_api `/api/v1/meta-gd3/…`) | Cờ | Vai trò | Body | Mã lỗi chính |
|---|---|---|---|---|
| `POST /draft-campaigns` (`draft.create`) | draft + cr_core | admin_tenant, approver, media_buyer, account_manager | spec nháp (18 trường, có `status` chỉ để từ chối) | 404 `gd3_draft_campaigns_disabled`; 400 `unknown_fields` / `draft_status_not_paused` / `draft_invalid`; 403 `role_forbidden` / `client_scope_denied`; 404 `ad_account_not_in_client` / `creative_not_found`; 409 `creative_not_approved` / `E_PREFLIGHT_BLOCK` / `idempotency_conflict` / `draft_budget_over_cap` |
| `POST /draft-campaigns/preflight` (`draft.preflight`) | draft + cr_core | như trên | như trên | như trên; không ghi CR |
| `GET /draft-campaigns/{id}` (`draft.detail`) | draft + cr_core | VIEW (admin_tenant, approver, media_buyer, account_manager) | — | 400 `cr_id_invalid`; 403 `client_scope_denied`; 404 `not_found` (gồm tenant khác) |
| `POST /creatives/upload` (`creative.upload`) | draft | admin_tenant, approver, media_buyer, account_manager | `client_id`, `creative_submission_id` | 400 `creative_*` (gồm `creative_remote_url_unsupported`); 404 `creative_not_found`; 409 `creative_not_approved` |

- Khách (`client_viewer`, `client_approver`) không dùng được: route `kind=staff`, Portal không có route này.
- Thứ tự kiểm giống D13: route → cờ (404, không chạm DB) → kind → khoá lạ (400) → vai trò lấy từ DB → handler → audit.
- Audit `gd3_api.draft.create|preflight|detail|refused`, `gd3_api.creative.upload` kèm `request_id`.
- `POST /creatives/upload` **chỉ kiểm** creative và file (tenant, gốc, magic bytes, kích thước, sha256). Upload lên Meta chỉ diễn ra trong executor sau khi CR được duyệt; API không bao giờ ghi lên Meta.
- `GD3_FLAGS` có thêm `draft`. Chỉ bật cờ draft cũng nạp được `MetaGd3Module`, nhưng các route khác vẫn 404 theo cờ riêng. Controller mới là `Gd3DraftController`.
- Ba danh sách trường body (`draft_campaigns.SPEC_FIELDS`, Python `DRAFT_BODY`, TS `DRAFT_BODY`) khớp nhau đúng từng phần tử.
- Route B15 `/api/v1/meta/ads-ops/*` và `ads_ops.py` không đổi. **Không có UI ở D11.**

## 7. Bảng test (yêu cầu → test → kết quả)

D11 không DB + DB: 2 lần trên DB sạch, mỗi lần 67/67. E2E: 2 lần, mỗi lần 16/16.

| Yêu cầu | Test | Lần 1 / Lần 2 |
|---|---|---|
| FR-10.1 ba đối tượng PAUSED + link | `TestDraftCreate.test_three_paused_objects_and_a_link`, DB `test_full_flow_three_paused_objects_link_and_preflight_row`, E2E (h) | ✅ ✅ |
| PAUSED do code đặt, SAC theo luật | `test_code_sets_paused_and_sac_ignoring_the_caller` | ✅ ✅ |
| Status khác PAUSED bị từ chối cứng + audit | `TestStatusScan.*`, `test_non_paused_requests_are_refused_and_audited`, `test_gateway_refuses_nested_status_before_the_transport`, DB `test_non_paused_refused_audited_and_nothing_written`, API `test_non_paused_refused_with_audit`, E2E (g) | ✅ ✅ |
| Đọc lại ACTIVE là lỗi nghiêm trọng | `test_readback_active_is_critical` | ✅ ✅ |
| Policy CREATE_PAUSED lồng | `test_policy_create_paused_checks_nested_statuses` | ✅ ✅ |
| AC-19 BLOCK → 0 CR | `TestPreflightAc19.*`, DB `test_ac19_samples_block_with_zero_crs`, API `test_preflight_route_and_block`, E2E (g) | ✅ ✅ |
| WARN → CR cần duyệt | `test_warn_creates_a_cr_that_needs_a_person`, E2E (h) | ✅ ✅ |
| Idempotency | `test_idempotency_same_key`, DB `test_idempotent_create_and_conflict` | ✅ ✅ |
| Lỗi giữa chừng → vẫn PAUSED, PARTIAL/FAILED, unknown không thử lại | `TestDraftExecution.test_midway_*`, `test_first_step_*`, `test_timeout_and_5xx_*`, DB `test_k3_engaged_midway_*` | ✅ ✅ |
| K0–K5, breaker | `test_kill_switches_and_breaker_stop_before_the_transport`, `test_kill_switch_k1_in_store`, DB `test_kill_switches_k1_to_k5_and_breaker_hold_without_transport` | ✅ ✅ |
| Token chỉ đọc bị từ chối, không lưu token | `test_read_only_token_is_refused`, DB `test_read_only_token_refused_and_never_stored`, E2E `token_rows = 0` | ✅ ✅ |
| Upload: hash, định dạng sai, quá lớn, path traversal, symlink, URL | `TestCreativeFile.*`, `TestCreativeUpload.*`, API `test_creative_upload_check_never_calls_meta`, E2E (g) | ✅ ✅ |
| Registry idempotent, xung đột, cô lập tenant | `TestRegistry.*`, DB `test_registry_idempotent_conflict_and_tenant_isolation` | ✅ ✅ |
| Tenant B không thấy CR / preflight / link của A | DB `test_tenant_b_sees_and_changes_nothing_of_tenant_a`, `test_other_tenant_cannot_execute_or_read`, API `test_create_audit_detail_and_isolation` | ✅ ✅ |
| Cờ tắt → stub cũ, không thực thi CR nháp | `TestDraftFlagOff.*`, DB `test_flag_off_creates_nothing_and_executor_keeps_old_behaviour`, API `test_flag_off_404_without_database`, Jest + E2E (g) | ✅ ✅ |
| Route: khoá giả 400, vai trò, phạm vi | API `test_identity_fields_in_the_body_are_refused`, `test_roles_and_scope`, Jest `D11 draft routes …`, E2E (g) | ✅ ✅ |
| A1 facts máy chủ | `TestServerFacts*`, `TestApproveWithServerFacts*`, DB `TestServerFactsOnPostgres`, E2E (b)(c)(e)(f) | ✅ ✅ |
| Không có file `.sql` D11 | `TestNoD11Migration` | ✅ ✅ |

**E2E C2** (`meta-gd3.cr-api.e2e.spec.ts` + `tests/gd3_e2e_draft_seed.py`): Nest TestingModule thật → `python -m ptt_meta.cr_api` thật → Postgres tạm, Meta là `MetaDraftMock`.
- (g) cờ draft tắt → 404 ở cả 4 route, DB không đổi.
- (g) kiểm creative → png + sha256; preflight → WARN; ACTIVE → 400, có dòng audit `gd3_api.draft.refused` đúng request id, actor, tenant; BLOCK → 409; 4 khoá giả → 400; client ngoài phạm vi → 403; số CR và số link không đổi.
- (h) account_manager tạo → CR `REJECTED_BY_POLICY` (`DENY(CAP)`), không có đối tượng nào.
- (h) media_buyer tạo → `PENDING_APPROVAL`, `create_campaign`, WARN; detail cho thấy PAUSED; account_manager duyệt → 403; approver duyệt → 200; executor (fake) tạo creative → campaign → ad set → ad, ba đối tượng PAUSED, có link `campaign_write`, không có token trong DB; chạy lại → `replayed`, không tạo thêm.
- Tenant B → 404 và khoá giả → 400 cho route CR đã có ở các ca (c) của D14/A1.
- Sau test, `afterAll` dừng Python (SIGTERM rồi SIGKILL nếu cần), xoá role và thư mục upload tạm. `pgrep` không còn `cr_api` hay jest. Thông báo "Jest did not exit one second after…" vẫn hiện như ở D14, nhưng tiến trình đã thoát hẳn.

## 8. AC-29

- `PY_PATTERNS` có thêm `ads_ops*`, `creative_upload*`, `draft_gateway*`, `draft_campaigns*`, `meta_draft_mock*`, `cr_api_facts*`.
- Thêm `D11_MODULES` vào `assertIn` và `llm_paths`. `tests.gd3_e2e_draft_seed` và `tests.meta_agent_gd3_d11_support` được thêm vào danh sách module test được lần theo import.
- Kết quả: `tests/test_meta_agent_gd3_d0_no_llm.py` 7 passed; `llm_paths == []` cho cả 6 module D11. Không có đường bắc cầu nào tới LLM.

## 9. Lệnh đã chạy (tuần tự từng lệnh, Postgres tạm 127.0.0.1:55458)

- **DB D11, 2 lần:**
  - `DROP/CREATE DATABASE rnosai_d11_test TEMPLATE rnosai_d3_tpl_test`
  - `PTT_META_GD3_D11_TEST_DATABASE_URL=… /tmp/d10venv/bin/python -m pytest tests/test_meta_agent_gd3_d11_db.py tests/test_meta_agent_gd3_d11.py -q`
- **E2E, 2 lần:**
  - `DROP/CREATE DATABASE rnosai_d11e2e_test TEMPLATE rnosai_d3_tpl_test`
  - `PTT_META_GD3_E2E_TEST_DATABASE_URL=… PTT_META_GD3_E2E_PYTHON=/tmp/d10venv/bin/python npx jest src/meta-agent/meta-gd3.cr-api.e2e.spec.ts`
- **NFR-R.5:** `PTT_META_GD3_SAFETY_TEST_DATABASE_URL=… pytest tests/test_meta_agent_gd3_safety.py` → 37 passed.
- **Jest route:** `npx jest src/meta-agent/meta-gd3.http.spec.ts` → 14 passed.
- **So sánh:** cùng lệnh như §9 báo cáo D14 (pytest có DB venv / python3, không DB, studio, token, GĐ2; Jest `--maxWorkers=4`; Vitest ops-web, portal-web; tsc), chạy trên D14 rồi tới D11. Thêm `npm run test:unit` của portal và test snapshot D3.
- **Log:** trong store của agent (`gd3-d11/*.txt`). Không có khoá trong log.

## 10. So sánh tuần tự D14 (`b99764a6`) với D11

D11 là working tree trên `237ec2fb` cộng thay đổi của commit 3. Số D14 là số thực tế của lần chạy này.

| Bộ | D14 | D11 | Ghi chú |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB (venv) | 7 / 977 / 1 | 7 / 1044 / 1 | +67 (49 không DB + 18 DB); cùng tập lỗi |
| pytest có DB (python3) | 7 / 945 / 33 | 7 / 1012 / 33 | +67; cùng tập lỗi |
| pytest không DB | 2 / 798 / 185 | 2 / 848 / 202 | +50 pass, +17 skip (test DB D11 khi thiếu biến); cùng tập lỗi |
| pytest `test_meta_studio*.py` | 49 | 49 | — |
| Token venv / python3 | 27 / 1 · 3 / 24 / 1 | 27 / 1 · 3 / 24 / 1 | cùng 3 lỗi có sẵn |
| GĐ2 autonomy/trust/backtest/shadow | 29 / 17 | 29 / 17 | — |
| Snapshot D3 khi cờ D5 tắt | 1 passed | 1 passed | vẫn khớp từng byte |
| Jest ptt-crm-api (`--maxWorkers=4`) | 32 / 6323 / 18 | 32 / 6325 / 26 | +2 (route draft); +8 skip (E2E khi thiếu biến); cùng tập lỗi |
| Vitest ops-web | 9 / 1789 | 9 / 1793 | +4 (A3); cùng tập lỗi |
| Vitest portal (meta-changes, PortalMetaChanges) | 8 | 8 | — |
| Portal `npm run test:unit` | 2 lỗi / 98 (21 file) | 103 / 103 (22 file) | A2 sửa "React is not defined"; +1 file (A3) |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | cùng danh sách lỗi |
| NFR-R.5 | 37 / 37 | 37 / 37 | — |
| E2E Nest → cr_api → PG | 8 / 8 | 16 / 16 | +4 A1, +4 C2 |

- **Không có lỗi mới.** Danh sách test lỗi được so bằng `diff`, kết quả `SAME_FAILURES` ở mọi bộ pytest, `SAME_JEST_FAILURES`, `SAME_VITEST_FAILURES`, `SAME_TSC`.
- **Test cũ đã sửa:**
  - `meta-gd3.cr-api.e2e.spec.ts`: A1 thay assertion 409 do thiếu facts. C2 nạp `Gd3DraftController` và bật thêm cờ draft trong env của test.
  - `meta-gd3.http.spec.ts`: thêm 4 tên route vào bảng so với Python, thêm 2 test.
  - `tests/gd3_e2e_seed.py`: A1 thêm user/CR.
  - 3 spec Playwright D14: chỉ phần chữ A3.
  - `test_meta_agent_gd3_d0_no_llm.py`: AC-29.

## 11. C5 — dọn dẹp

- Đã dừng Postgres tạm (`pg_ctl -D /tmp/pgd11 stop -m fast`) và xoá `/tmp/pgd11` (kiểm lại: không còn thư mục, không còn tiến trình postgres).
- `pgrep` không còn tiến trình Nest/Jest, Python GĐ3 (`cr_api`), Next dev, Chromium hay Playwright. D11 không chạy Playwright hay Next dev.
- E2E tự xoá role `gd3_e2e_rls_app` và thư mục upload tạm trong `afterAll`.
- Script tạm chỉ chứa lệnh, không chứa khoá: `/tmp/gd3_d11_build_dbs.sh`, `/tmp/gd3_d11_db_clean_run.sh`, `/tmp/gd3_d11_e2e_run.sh` (để lại cho anh xem).
- Worktree D14 sạch; `tsconfig.tsbuildinfo` đã được trả về như cũ.

## 12. Còn thiếu cho pilot thật

- Token `ads_management` thật cho ad account thử, qua cổng pilot.
- Transport Graph thật cho tạo/upload. D11 cố ý chỉ nhận fake; `DraftGateway` từ chối mọi transport khác.
- Diễn tập trên ad account thử: tạo nháp, kiểm PAUSED trên Business Manager, dọn tay.
- Reader đọc lại từ Graph sau khi tạo; hiện chỉ đọc lại phản hồi của fake.
- Rollback / archive nháp (§5.5).
- Ghi `meta_api_calls` cho nháp trên DB thật (§5.6) để bộ đếm D9 đếm được.
- Write gate trong tiến trình cr_api: khi cờ write gateway bật, CR được duyệt qua API sẽ `ON_HOLD [WRITE_QUOTA]` tới khi worker có gate xử lý. Worker/timer chưa được nối (đúng ràng buộc).
- GRANT ở §5.7; đề xuất thêm `tenant_id`/RLS cho `meta_ad_creative_links` và `creative_submissions`.
- `landing_probe` do người gọi gửi lên nên có thể bị giả; cần probe phía máy chủ (ngoài D11, tránh gọi mạng).
- `load_trusted` đọc `meta_client_context` mới nhất mà không lọc theo trạng thái duyệt (có sẵn từ trước).
- Luật ngành chưa có nguồn DB nên pre-flight trên DB luôn WARN.
- Kiểm naming/UTM/pixel; upload video.

## 13. Câu hỏi cần anh duyệt

1. **account_manager tạo nháp.**
   - RBAC route cho phép (theo đề xuất), nhưng facts máy chủ chỉ cấp cap `decide` cho nhóm DECIDE, nên policy D5 từ chối CR (`REJECTED_BY_POLICY`, `DENY(CAP)`).
   - Chọn: (a) bỏ account_manager khỏi `DRAFT_CREATE`; hoặc (b) thêm cap riêng cho "đề xuất nháp" ở bước create của policy (phải đổi luật D5, cần anh duyệt).
   - Em giữ nguyên, không nới.
2. **K4/K5 với nháp do người tạo.** K4 chỉ so theo `playbook_code`, K5 chỉ chặn nguồn agent/playbook, nên một CR nháp do người tạo không bị K4/K5 giữ (đúng thiết kế D3). Có cần K5 (pin/khoá đối tượng) chặn cả nháp của người không?
3. **Tên route, vai trò và tên biến** `PTT_META_CREATIVE_UPLOAD_ROOT` / `PTT_META_CREATIVE_UPLOAD_MAX_BYTES` (mặc định 8 MiB) là đề xuất.
4. **GRANT §5.7 và đề xuất `tenant_id`/RLS** cho hai bảng creative: duyệt để làm ở bước deploy hoặc một đợt schema riêng?
5. **Rollback nháp** theo §5.5 (giữ PAUSED; archive là CR R2 riêng) có được không?
6. **Có nên trả 409 khi CR nháp vừa tạo đã bị policy từ chối?** Hiện API trả 200 kèm `status: REJECTED_BY_POLICY`.

## 14. Xác nhận ràng buộc

- Nhánh tách từ `b99764a6`; nhánh D14 không bị sửa (worktree D14 sạch).
- 16 cờ GĐ3 (gồm cờ draft) và `PTT_META_AGENT_KILL_K0` mặc định OFF; cờ chỉ bật trong env của test.
- Không gọi Meta, LLM hay Zalo thật; không gửi thông báo; test không kết nối mạng ra ngoài (fake trong tiến trình, chỉ loopback).
- Không dùng khoá/token/mật khẩu thật; không đọc `.env`. Khoá ký và token giả sinh ngẫu nhiên trong tiến trình test.
- Không tạo role BYPASSRLS, không nới RLS, không tắt trigger append-only, không sửa migration cũ, không thêm file `.sql`.
- Snapshot D3 vẫn khớp từng byte khi cờ D5 tắt. `meta_response.cr_edits` và `kill_switch_halt` không bị ghi đè. `GET /api/v1/meta/budget-recommendations` không bị đụng. Route B15 ads-ops không đổi.
- Không nối worker, timer, systemd. Không làm D12. Không commit `html-templates*`, `.DS_Store`, `releases/`, `database.db`, PDF khách, `test-results/`, `playwright-report/`, trace.
- Mọi test DB chạy trên Postgres tạm 127.0.0.1:55458, tên DB có chữ "test"; không đụng cổng 5432/5433 hay rs/portal.pttads.vn.
- Pytest, Jest, Vitest, tsc chạy tuần tự từng lệnh một.
