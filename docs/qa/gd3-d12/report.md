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
