# Cờ Meta Ads AI Agent

Mọi cờ dưới đây mặc định **OFF**. Python đọc qua `ptt_meta/agent_flags.py` (`flag_enabled`). NestJS đọc qua `MetaAgentFlagsService` trong `services/ptt-crm-api/src/meta-agent/` (module `MetaAgentFlagsModule`).

## Thứ tự ưu tiên khi có màn hình quản lý cờ (đề xuất)

1. Env khóa cứng tắt (`0`, `false`, `no`, `off`, `locked`) và mọi giá trị không rỗng ngoài `1/true/yes/on`: luôn tắt.
2. Env đặt bật (`1`, `true`, `yes`, `on`): bật, nguồn `env_override`. UI không tắt được cho đến khi bỏ biến khỏi env.
3. Env không đặt hoặc rỗng: lấy giá trị DB `feature_flag_states` của tenant.
4. Không có dòng DB hoặc lỗi đọc DB: mặc định tắt.

`flag_enabled` / `content_flag_enabled` / `gd4_flag_enabled` vẫn chỉ đọc env khi process chưa gắn DB reader, để unit test cũ không đổi. Worker gắn reader và kiểm lại theo từng tenant. Nest nạp module Meta/Content lúc boot, rồi trả 404 ở thời điểm request khi cờ hiệu lực tắt. Cache bộ nhớ 30 giây, xóa khi ghi cờ.

`PTT_META_CONTENT_PILOT_TARGET_IDS`: nếu biến được đặt (kể cả rỗng) thì dùng env; rỗng chặn tất cả. Nếu biến không đặt, owner có thể lưu `config_json.pilot_target_ids` (chỉ chữ số ASCII).

`ops-web` và `portal-web` đọc `GET /api/v1/feature-flags/effective` (portal: `/api/v1/portal/feature-flags/effective`). `NEXT_PUBLIC_*` khóa tắt vẫn ẩn trang. Giá trị `NEXT_PUBLIC_*` không rỗng mà không thuộc `1/true/yes/on` cũng ẩn trang, không lấy cờ DB.

Route `/api/v1/meta/brand-kb/claims` không có phiên tenant. Khi env `PTT_META_AGENT_BRAND_KB_ENABLED` chưa đặt, route chỉ đọc cờ DB của `PTT_META_AGENT_DEFAULT_TENANT_ID`. Thiếu tenant mặc định thì route giữ 404. Nếu API không trả lời, UI giữ giá trị lúc build. Không có cờ máy chủ nào bắt buộc restart sau khi module được nạp lúc boot và kiểm tra lúc request.

Giá trị được coi là bật: `1`, `true`, `yes`, `on` (không phân biệt hoa thường, có cắt khoảng trắng). Mọi giá trị khác, kể cả biến chưa đặt, là tắt. Tên không có trong danh sách cũng trả về tắt.

Đợt B0 chỉ khai báo tên. Chưa có đoạn code Meta cũ nào đọc các cờ này, và module NestJS **chưa** được gắn vào `AppModule`, nên hành vi đang chạy không đổi. Cột "Đợt gắn hành vi" là đợt được phép bắt đầu đọc cờ.

Không ghi giá trị bật vào file `.env` commit lên repo. Mẫu OFF nằm ở `services/ptt-crm-api/.env.example`. Process Python đọc cùng tên biến từ môi trường process (không có file `.env` riêng trong repo).

`PTT_META_GRAPH_VERSION` không phải cờ bật/tắt và không có giá trị mặc định. Dạng hợp lệ là `v<số>.<số>`. Code không tự chọn phiên bản thay thế. Module meta agent chỉ đọc biến mới: thiếu hoặc sai dạng thì hàm đọc trả null và lời gọi Meta trả `graph_version_unset`, không gọi mạng. Đường CRM (lead sync, webhook, page token, pixel test) đọc biến mới, rồi `CRM_FACEBOOK_GRAPH_VERSION` nếu biến mới để trống; thiếu cả hai thì cảnh báo mã `graph_version_unset` và trả null. Portal, OAuth Page, đăng bài, insights và business token dùng `getGraphVersion()` với cùng thứ tự đọc, nhưng ném `GraphVersionError` lúc sắp gọi Graph: `graph_version_unset` khi cả hai biến trống, `graph_version_invalid` khi có giá trị mà sai dạng. Giá trị sai dạng không rơi sang biến còn lại. Process không kiểm tra lúc khởi động. Log lỗi chỉ ghi mã, không ghi giá trị biến. Mẫu tên biến nằm ở `services/ptt-crm-api/.env.example`. Production đặt `PTT_META_GRAPH_VERSION` và để `CRM_FACEBOOK_GRAPH_VERSION` trống; không ghi số phiên bản vào file commit.

| Tên cờ | Mặc định | Đợt gắn hành vi | Tác dụng (khi bật; B0 chưa gắn) |
|---|---|---|---|
| `PTT_META_AGENT_ACCOUNT_CURRENCY_ENABLED` | OFF | B1 | Đã gắn trong `insights_sync.py`. Bật thì `currency` và ngày insights lấy theo ad account (`currency`, `timezone_name`). Tắt thì record vẫn `VND` và ngày vẫn là hôm qua theo UTC |
| `PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED` | OFF | B2 | Đã gắn trong `token_vault.py`. Bật thì chỉ trả token giải mã từ `access_token_encrypted`; từ chối JSONB thô, `credential_ref` và token env. Tắt thì thứ tự đọc cũ giữ nguyên |
| `PTT_META_AGENT_TENANT_RLS_ENABLED` | OFF | B3 | Đã gắn. Tắt thì policy RLS cho mọi dòng đi qua và SQL ứng dụng không thêm `tenant_id`. Bật thì chỉ thấy/ghi tenant của phiên (`app.tenant_id`), kèm FORCE ROW LEVEL SECURITY vì role ứng dụng là owner |
| `PTT_META_AGENT_AUDIT_LOG_ENABLED` | OFF | B4 | Đã gắn. Bật thì `record_audit` ghi `meta_agent_audit_log` (append-only, băm chuỗi). Tắt thì sink mặc định vẫn bỏ sự kiện |
| `PTT_META_AGENT_TENANT_RBAC_ENABLED` | OFF | B4 | Đã gắn. Bật thì API gán và kiểm vai trò mẫu theo tenant của phiên. Tắt thì API trả `tenant_rbac_disabled` và không ghi |
| `PTT_META_AGENT_GATEWAY_ENABLED` | OFF | B5 | Đã gắn cho lệnh đọc insights và ad account. Bật thì MetaGateway giải mã token, ghi `meta_api_calls` không kèm token, và chặn khi hết điểm. Tắt thì `graph_insights` gọi Graph như trước |
| `PTT_META_AGENT_AD_LEVEL_INSIGHTS_ENABLED` | OFF | B6 | Đã gắn. Bật thì sync `level=ad` và upsert dùng index mới gồm `tenant_id` và `external_ad_id`. Tắt thì upsert giữ grain cũ, dòng campaign/ad set không đổi |
| `PTT_META_AGENT_ALERT_DISPATCH_ENABLED` | OFF | B7 | Đã gắn. Bật thì cảnh báo vào outbox rồi in-app. Tắt thì không gửi tin và `_insert_alert` giữ như cũ |
| `PTT_META_AGENT_ZALO_ENABLED` | OFF | B7 | Đã gắn. Bật cùng cờ dispatch thì Critical/High gửi Zalo webhook theo URL tenant. `oa_zns` là NotImplemented. Tắt thì không gọi Zalo |
| `PTT_META_AGENT_HOT_SYNC_ENABLED` | OFF | B8 | Đã gắn. Bật thì job `meta_hot_sync` chạy theo chu kỳ (mặc định 15 phút, không dưới 10) và đọc qua gateway. Tắt thì lịch `PTT_META_INSIGHTS_HOURLY` giữ nguyên |
| `PTT_META_AGENT_DIGEST_ENABLED` | OFF | B9 | Đã gắn. Bật thì báo cáo ngày/tuần đi outbox in-app và Zalo. Tắt thì `run_schedule` giữ đường email cũ |
| `PTT_META_AGENT_AUDIT_RULES_ENABLED` | OFF | B10 | Đã gắn. Bật thì `run_audit` trả phát hiện và điểm, không ghi Meta. Tắt thì không chạy |
| `PTT_META_AGENT_LEARNING_SYNC_ENABLED` | OFF | B10 | Đã gắn. Bật thì đọc `learning_stage_info` qua gateway hoặc reader mock. Thiếu trường thì UNKNOWN. Tắt thì không đọc |
| `PTT_META_AGENT_ACCOUNT_HEALTH_ENABLED` | OFF | B11 | Đã gắn. Bật thì job đọc sức khoẻ ad account qua gateway và cảnh báo outbox. Tắt thì job không đọc |
| `PTT_META_AGENT_SEASONALITY_ENABLED` | OFF | B12 | Đã gắn. Bật thì ngày trong lịch được đánh dấu. Lịch trống, không có ngày lễ sẵn. Tắt thì ngưỡng bất thường không đổi |
| `PTT_META_AGENT_HANDOFF_ENABLED` | OFF | B12 | Đã gắn. Bật thì lỗi sync lặp hoặc quota tạo một handoff và outbox. Tắt thì không tạo |
| `PTT_META_AGENT_SIGNAL_QUALITY_ENABLED` | OFF | B13 | Đã gắn. Bật thì đọc chất lượng tín hiệu từ fixture hoặc mock gateway. Tắt thì job không chạy. Không thu fbc/fbp/IP/UA |
| `PTT_META_AGENT_DECISION_LOG_ENABLED` | OFF | B14 | Đã gắn. Bật thì chỉnh tay ghi `meta_human_decisions`. Tắt thì không ghi. Không tạo đề xuất |
| `PTT_META_AGENT_BRAND_KB_ENABLED` | OFF | B15 | Đã gắn. Tắt thì AppModule không gắn route Brand Kit. Bật thì nhập và duyệt nguồn. Không sinh nội dung |
| `PTT_META_AGENT_SAC_AUDIT_ENABLED` | OFF | B16 | Đã gắn. Bật thì audit SAC đọc danh sách quốc gia từ cấu hình. Tắt thì không chạy và màn hình không hiện form |

## Cờ GĐ2 (khai ở C0, chưa gắn hành vi)

C0 chỉ thêm dòng. Không sửa dòng GĐ1 ở trên. Chưa có code nào đọc các cờ này để đổi hành vi. Tác dụng khi bật là việc của đợt ghi trong cột "Đợt gắn hành vi".

| Tên cờ | Mặc định | Đợt gắn hành vi | Tác dụng (khi bật; C0 chưa gắn) |
|---|---|---|---|
| `PTT_META_AGENT_RECOMMENDATIONS_ENABLED` | OFF | C1 | Đã gắn. Bật thì ghi `meta_recommendations` từ `budget_recommend` và mở API phản hồi. Tắt thì `budget_recommend` trả về y hệt và không ghi. Chấp nhận chỉ tạo việc tay, chờ Q-N2, không tạo CR |
| `PTT_META_AGENT_PACING_FORECAST_ENABLED` | OFF | C3 | Dự báo pacing tháng. Tắt thì không tính |
| `PTT_META_AGENT_POLICY_SIM_ENABLED` | OFF | C4 | Đã gắn. Bật thì `simulate_policy` chấm đề xuất và có thể lưu đánh giá giai đoạn `simulate`. Tắt thì ghi "chưa đánh giá policy" và không lưu. Không tạo CR |
| `PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED` | OFF | C7 | Đã gắn. Bật thì cấu hình L0/L1, playbook và ghim. Tắt thì mức hiệu lực là L0 và không ghi. Không mở L2/L3 |
| `PTT_META_AGENT_PREFLIGHT_ENABLED` | OFF | C8 | Đã gắn. Bật thì chấm đề xuất và nháp. Tên miền, địa lý và ngành lấy từ cấu hình khách đã được Approver duyệt. Tắt thì không chạy và không tải landing page. Khách chưa khai thì không PASS |
| `PTT_META_AGENT_AUDIT_FULL_ENABLED` | OFF | C9 | Luật AUD bổ sung và PDF. Tắt thì chỉ luật GĐ1 |
| `PTT_META_AGENT_AGENT_LOOP_ENABLED` | OFF | C10 | Đã gắn. Bật thì chạy một vòng trong `ptt_jobs`: độ tươi lấy từ cổng C4, engine playbook đọc dữ liệu trong tenant, dòng `running` rồi `completed` hoặc `failed`. Không cài timer. Tắt thì không chạy. Không ghi Meta và không tạo CR. Quyết định sống không bao giờ là ALLOW_AUTO |
| `PTT_META_AGENT_SHADOW_ENABLED` | OFF | C10 | Đã gắn. Bật thì ghi hành động xem trước và so với quyết định của người cùng tenant, cùng khách, trong cửa sổ thời gian. Tắt thì không ghi. `min_agreement_rate` null nên không kết luận đạt |
| `PTT_META_AGENT_TRUST_SCORE_ENABLED` | OFF | C11 | Đã gắn. Bật thì ghi điểm theo ad account và loại hành động. Thành phần (b) là chỉ báo yếu. Ngưỡng null thì không đủ điều kiện nâng. Tắt thì không tính. Không nâng mức, không ghi Meta |
| `PTT_META_AGENT_BACKTEST_ENABLED` | OFF | C12 | Đã gắn. Bật thì chạy lại playbook production trên snapshot trước thời điểm quyết định. Ngưỡng null thì "chưa có ngưỡng" và không gắn đủ điều kiện L2. Tắt thì không chạy. Không ghi Meta, không tạo CR, không đổi autonomy |
| `PTT_META_AGENT_CLIENT_MEMORY_ENABLED` | OFF | C13 | Đã gắn. Bật thì ghi bộ nhớ theo tenant và khách, và chỉ đổi thứ tự đề xuất. Tắt thì không ghi và thứ tự theo thời gian. Không đổi policy. Không có embedding |
| `PTT_META_AGENT_AGENT_ROLES_ENABLED` | OFF | C14 | Đã gắn. Bật thì khung bảy vai trò chạy. Vai trò cần LLM trả `llm_deferred`. Tắt thì Monitor, Compliance luật và Verifier vẫn chạy. Executor không có tool. Verifier chặn số lệch trước khi ghi |
| `PTT_META_AGENT_LLM_ENABLED` | OFF | C15 | Đã gắn. Bật thì vai trò lời kể đi qua gateway và mock hoặc transport được truyền vào. Tắt thì không gọi model. Trần hệ thống và trần tenant đều được kiểm. Không có lời gọi Anthropic trong test. Trang quản lý cờ cho bật khi có ít nhất một key LLM trong bốn hãng |
| `PTT_META_AGENT_CHAT_ENABLED` | OFF | C16 | Đã gắn. Bật thì chat chỉ đọc qua tool READ, gateway và Verifier. Tắt thì không trả lời. Không tạo CR. Lịch sử đã che PII, retention null |
| `PTT_META_AGENT_NARRATIVE_REPORT_ENABLED` | OFF | C17 | Đã gắn. Bật thì lời kể đi qua gateway nền và Verifier. Lệch số thì giữ mẫu GĐ1. Tắt thì chỉ mẫu câu. Không tự gửi Zalo hay email |
| `PTT_META_AGENT_UTM_CAPTURE_ENABLED` | OFF | C18 | Đã gắn. Bật thì mapper giữ utm_source, medium, content, term nếu không phải PII, và kiểm URL chỉ để đề xuất. Tắt thì mapper y hệt. Không ghi UTM lên Meta |
| `PTT_META_AGENT_PROJECT_DIM_ENABLED` | OFF | C18 | Đã gắn. Bật thì chỉ kiểm schema `re_project_id` và `hub_campaign_map`. Tắt thì không kiểm. Chưa tạo `meta_project_daily` vì câu 43 còn null |

## Cờ GĐ3 (khai ở D0, chưa gắn hành vi)

D0 chỉ thêm tên. Chưa có code nào đọc 16 cờ này. D1 thêm schema (migration `docs/specs/2026-12-19-meta-agent-gd3-*.sql`) nhưng không có code nào đọc bảng mới, nên bật hay tắt đều không đổi hành vi đang chạy. Cột "Đợt gắn hành vi" theo kế hoạch GĐ3 mục 6.1. GĐ3a gồm D0–D10 và D13 (API, audit, thông báo), D14 (ops-web, NFR-R.5, UI-QA). D11–D12 (M10: campaign nháp, creative, A/B test, audience, bandit) thuộc GĐ3b, chỉ mở sau cổng pilot của GĐ3a (Q-D4).

| Tên cờ | Mặc định | Đợt gắn hành vi | Tác dụng dự kiến (khi bật; chưa gắn) |
|---|---|---|---|
| `PTT_META_AGENT_CR_CORE_ENABLED` | OFF | D2 | Vòng đời ChangeRequest. Tắt thì không tạo CR |
| `PTT_META_AGENT_KILL_SWITCH_ENABLED` | OFF | D3 | Công tắc dừng theo tenant/ad account trên giao diện. Tắt thì chỉ còn `PTT_META_AGENT_KILL_K0` |
| `PTT_META_AGENT_BREAKERS_ENABLED` | OFF | D4 | Cầu dao tự ngắt khi lỗi hoặc giới hạn tốc độ lặp lại |
| `PTT_META_AGENT_WRITE_GATEWAY_ENABLED` | OFF | D4 | Cổng ghi Meta: khoá chống trùng `meta_call_key`, kiểm precondition, hạn mức tốc độ. Tắt thì không có đường ghi |
| `PTT_META_AGENT_POLICY_LIVE_ENABLED` | OFF | D5 | Policy chạy thật cho CR (GĐ2 chỉ mô phỏng) |
| `PTT_META_AGENT_CR_APPROVAL_ENABLED` | OFF | D6 | Duyệt CR theo mức rủi ro, timer SLA 4 giờ (R2) và 24 giờ (R3/R4) lưu bền trong DB |
| `PTT_META_AGENT_EXECUTOR_ENABLED` | OFF | D7 | Executor thực thi CR đã duyệt qua cổng ghi. Không có đường gọi LLM (AC-29) |
| `PTT_META_AGENT_ROLLBACK_ENABLED` | OFF | D8 | Hoàn tác CR về snapshot trước khi ghi |
| `PTT_META_AGENT_TOKEN_ROTATION_ENABLED` | OFF | D9 | Xoay vòng token ghi |
| `PTT_META_AGENT_L2_AUTO_ENABLED` | OFF | D10 | Mức tự chủ L2 (tự áp dụng trong trần). Tắt thì mức hiệu lực tối đa L1 |
| `PTT_META_AGENT_L3_PLAYBOOKS_ENABLED` | OFF | D10 | Playbook L3 |
| `PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED` | OFF | D11 (GĐ3b) | Campaign nháp ép PAUSED và upload creative. Không mở trước cổng pilot |
| `PTT_META_AGENT_AUDIENCES_ENABLED` | OFF | D12 (GĐ3b) | Custom/Lookalike audience. Không mở trước cổng pilot |
| `PTT_META_AGENT_EXPERIMENTS_ENABLED` | OFF | D12 (GĐ3b) | Thử nghiệm A/B. Không mở trước cổng pilot |
| `PTT_META_AGENT_BANDIT_ENABLED` | OFF | D12 (GĐ3b) | Creative bandit. Không mở trước cổng pilot |
| `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED` | OFF | D14 | Cờ trang ops-web cho màn GĐ3 (`metaAgentGd3Enabled` trong `services/ops-web/src/lib/meta-agent/flags.ts`). Chưa có trang nào đọc. Mẫu OFF ở `services/ops-web/.env.example` |

Python liệt kê 16 tên qua `gd3_flag_names()`, Nest qua `gd3FlagNames()`. Cờ trang không nằm trong `CATALOG` (tên không có dạng `PTT_META_AGENT_*_ENABLED`) mà ở `GD3_UI_FLAGS` / `META_AGENT_GD3_UI_FLAGS`.

**Công tắc khẩn cấp `PTT_META_AGENT_KILL_K0`** (mặc định `0`). Đây không phải cờ bật tính năng. Khi đặt `1` (hoặc `true`/`yes`/`on`), mọi lệnh ghi Meta bị chặn, **luôn có hiệu lực** bất kể các cờ GĐ3 ở trên đang bật hay tắt, kể cả khi `PTT_META_AGENT_KILL_SWITCH_ENABLED` tắt. Đọc qua `kill_k0_engaged()` (Python) và `killK0Engaged()` (Nest). D0 chưa có đường ghi nào. Cổng ghi D4 phải kiểm công tắc này trước mọi lệnh ghi, và bộ mock `ptt_meta/meta_write_mock.py` đã từ chối ghi với `E_KILL_K0` khi công tắc bật.

## Cờ Content Agent (khai ở E0)

E0 chỉ thêm tên. Cột "Đợt gắn hành vi" là hạng mục TC.x của spec v2.6 (mục 9). E1 thêm schema GĐC1 (migration `docs/specs/2026-12-22-meta-agent-content-gd1-schema.sql`) nhưng không có code nào đọc bảng mới.

E2 gắn hai cờ. `PTT_META_AGENT_CONTENT_PLANNING_ENABLED`: tắt thì module `content-planning` của ptt-crm-api không được nạp và mọi route `/api/v1/meta-agent/content/*` trả 404; `ptt_meta/content_planning.py` không mở kết nối. `NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED`: tắt thì các trang Content hiện "Tính năng đang tắt" và không có mục menu. E3 gắn thêm `PTT_META_AGENT_CONTENT_GENERATION_ENABLED` (chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` cũng bật) và `PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED`. Tắt thì route sinh hoặc verifier trả 404 và không gọi LLM. Cờ riêng `PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED` mặc định OFF, nằm ngoài 15 cờ content, và hiện trên trang quản lý cờ. Tắt thì API sinh nội dung trả `live_transport_disabled` và không gọi LLM. Bật thì chỉ Content Agent E3 gọi hãng và model đã chọn bằng key của hãng đó (mặc định Anthropic và model theo policy); các lời gọi `llm_gateway` khác giữ `default_transport` đóng. Nhà cung cấp dự phòng mặc định tắt. Key của hãng được chọn phải nạp cho cả process `ptt_meta.cr_api` lẫn `ptt-crm-api`, vì Nest kiểm tra key trong môi trường của chính nó khi bật cờ có tên chứa `GENERATION` hoặc `LLM_`. Claude Sonnet 5.5 bật suy nghĩ thích ứng mặc định và từ chối `thinking.type=disabled`; E3 gửi `thinking.type=between_tools` và `output_config.effort=low`, đồng thời đặt ước lượng đầu ra 2048 token để `max_tokens` còn chỗ cho phần suy nghĩ. Gateway tính chi phí theo ước lượng đó và trần `llm.task_cap_usd`. Tài liệu: https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration và https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5. E4 gắn `PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED`. Tắt thì route Compliance trả 404, checker không chạy, và cổng lên lịch từ chối. Compliance là code nên không cần cờ LLM. E6 gắn `PTT_META_AGENT_CONTENT_APPROVAL_ENABLED`. Tắt thì route duyệt staff, portal và Python trả 404 trước khi mở DB, worker không chạy. Bật duyệt mà compliance tắt thì gửi, duyệt và xuất trả 409. E6 không đọc `PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED` và không tự duyệt. 9 cờ còn lại chưa có code nào đọc. Cờ tắt thì hành vi phần ads không đổi.

Các cờ này nằm ở `CONTENT_CATALOG` (Python) / `META_AGENT_CONTENT_FLAG_CATALOG` (Nest), tách khỏi `CATALOG` của phần ads: `flag_enabled()` / `agentFlagEnabled()` không nhận tên content, đọc bằng `content_flag_enabled()` / `contentFlagEnabled()`. Thiếu biến, giá trị khác `1`/`true`/`yes`/`on`, hoặc tên lạ đều là OFF. Chưa thêm mẫu vào `.env.example` (đợt này không sửa file `.env*`); thiếu biến đã là OFF.

| Tên cờ | Mặc định | Đợt gắn hành vi | Tác dụng dự kiến (khi bật; chưa gắn) |
|---|---|---|---|
| `PTT_META_AGENT_CONTENT_PLANNING_ENABLED` | OFF | TC.1 | Đã gắn ở E2: pillar, lịch nội dung, đề xuất và duyệt lịch, template theo pillar (FR-17.1, 17.2, 17.7) |
| `PTT_META_AGENT_CONTENT_GENERATION_ENABLED` | OFF | TC.2 | Đã gắn ở E3: caption, kịch bản Reels, biến thể qua LLMGateway. Chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` bật. Trang quản lý cờ cho bật khi có ít nhất một key LLM trong bốn hãng |
| `PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED` | OFF | TC.2 | Cờ riêng cho transport LLM của Content Agent E3. Trang quản lý cờ cho bật khi có ít nhất một key LLM trong bốn hãng. Tắt thì không gọi mạng. Bật thì gửi model, prompt, max_tokens và trả ok, text, token. Không đổi `default_transport` của các chức năng khác |
| `PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED` | OFF | TC.2 | Cờ hãng Anthropic. Chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` bật. Nest kiểm tra `ANTHROPIC_API_KEY` |
| `PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED` | OFF | TC.2 | Cờ hãng OpenAI. Chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` bật. Nest kiểm tra `OPENAI_API_KEY` |
| `PTT_META_AGENT_LLM_PROVIDER_GEMINI_ENABLED` | OFF | TC.2 | Cờ hãng Gemini. Chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` bật. Nest kiểm tra `GEMINI_API_KEY` |
| `PTT_META_AGENT_LLM_PROVIDER_XAI_ENABLED` | OFF | TC.2 | Cờ hãng xAI. Chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` bật. Nest kiểm tra `XAI_API_KEY` |

Chọn nhà cung cấp và model cho caption, reels, biến thể nằm ở `/crm/ceo/feature-flags/llm`. Chi tiết, GRANT và process cần nạp key: `docs/meta-llm-providers.md`.

Ba cờ chung `PTT_META_AGENT_LLM_ENABLED`, `PTT_META_AGENT_CONTENT_GENERATION_ENABLED` và `PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED` qua được bước kiểm tra key `secret:llm` trên trang quản lý cờ khi ít nhất một trong bốn biến `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY` có giá trị khác rỗng sau khi bỏ khoảng trắng đầu cuối. Cả bốn thiếu hoặc rỗng thì vẫn bị chặn với `LLM key chưa có`. Không cần bật cờ hãng trước `PTT_META_AGENT_LLM_ENABLED`. Các điều kiện khác (cờ cha, migration) giữ nguyên.

Mỗi cờ `PTT_META_AGENT_LLM_PROVIDER_*_ENABLED` vẫn cần đúng key của hãng đó và vẫn phụ thuộc `PTT_META_AGENT_LLM_ENABLED`. `PTT_META_AGENT_ASSET_GENERATION_ENABLED` không cần key LLM. Trang quản lý cờ chỉ kiểm tra `PTT_META_ASSET_PROVIDERS_FILE` (biến mà `ptt_meta/asset_generation/providers.py` dùng) có giá trị khác rỗng sau khi bỏ khoảng trắng trong môi trường của `ptt-crm-api`. Nest không mở file và không trả giá trị biến. Điều kiện migration, `PTT_META_ASSET_STORAGE_DIR` và `public_media_base_url` giữ nguyên.

Khi chi phí chạm 90% trần, Content E3 chỉ hạ xuống model rẻ hơn của cùng hãng đang chọn. Anthropic vẫn hạ về `claude-haiku-5-5`. Mọi cờ vẫn mặc định OFF.

Nếu `rnosai_meta_app` không phải owner bảng, luồng E3 cần các quyền sau. Không chạy GRANT này trên production từ thay đổi này. Kiểm tra bằng `has_table_privilege`.

```sql
GRANT SELECT ON clients, content_calendar, brand_kits, kb_claims, kb_sources, meta_policies, feature_flag_states TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON content_items TO rnosai_meta_app;
GRANT SELECT, INSERT ON content_variants, content_generation_costs TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON meta_llm_spend TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON meta_llm_platform_spend TO rnosai_meta_app;

SELECT has_table_privilege('rnosai_meta_app', 'clients', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'content_calendar', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'brand_kits', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'kb_claims', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'kb_sources', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'meta_policies', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'feature_flag_states', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'content_items', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'content_items', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'content_items', 'UPDATE');
SELECT has_table_privilege('rnosai_meta_app', 'content_variants', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'content_variants', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'content_generation_costs', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'content_generation_costs', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_spend', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_spend', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_spend', 'UPDATE');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_spend', 'DELETE');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_platform_spend', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_platform_spend', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'meta_llm_platform_spend', 'UPDATE');
```
| `PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED` | OFF | TC.5 | Đã gắn ở E3: verifier claim bằng code (FR-17.22, FR-A.6b) và nối job hết hạn KB |
| `PTT_META_AGENT_ASSET_GENERATION_ENABLED` | OFF | TC.3 | `AssetGenerator` sinh ảnh/video, provenance, trần chi phí. Trang quản lý cờ cần `PTT_META_ASSET_PROVIDERS_FILE` |
| `PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED` | OFF | TC.4 | Đã gắn ở E4: Compliance Checker bằng code. Không cần cờ LLM. Tắt thì route trả 404 và cổng lên lịch từ chối |
| `PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED` | OFF | TC.4 / Đợt 2B | OCR Tesseract cục bộ và kiểm tra ảnh. Chỉ chạy khi `PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED` cũng bật. Đối chiếu claim trên ảnh cần thêm `PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED`. Tắt thì giữ luồng mock và cho test tiêm bộ đọc giả |
| `PTT_META_AGENT_CONTENT_APPROVAL_ENABLED` | OFF | TC.6 | Đã gắn ở E6: duyệt CA1–CA3, uỷ quyền, SLA giờ làm việc, khủng hoảng, shadow CA1, xuất bài. Không tự duyệt |
| `PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED` | OFF | TC.7 | Kết nối kênh FB Page/IG, quyền, PPA |
| `PTT_META_AGENT_CONTENT_PUBLISH_ENABLED` | OFF | TC.8 | Hàng đợi đăng bài (chưa gọi Meta thật) |
| `PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED` | OFF | TC.8 | Đăng thật lên Meta. Chỉ có tác dụng khi cờ đăng ở trên cũng bật |
| `PTT_META_CONTENT_PILOT_TARGET_IDS` | *(rỗng)* | Đợt 2A | Danh sách Page ID và IG user ID thử (phân tách dấu phẩy). Rỗng = từ chối mọi HTTP Graph thật kể cả khi `PUBLISH_REAL` bật. Không phải cờ ON/OFF |
| `PTT_META_AGENT_CONTENT_KILL_K6_ENABLED` | OFF | TC.9 | Công tắc K6 dừng đăng bài, huỷ bài đã hẹn trên Meta |
| `PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED` | OFF | TC.10 | Insights organic, xếp hạng bài |
| `PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED` | OFF | TC.14 | Tự duyệt CA1 có điều kiện (FR-17.37–17.43). Vẫn cần tenant bật `content_approval.ca1_auto_approve` |
| `PTT_META_AGENT_CONTENT_ENGAGEMENT_ENABLED` | OFF | TC.11 | Webhook comment/inbox, gợi ý trả lời từ KB |
| `PTT_META_AGENT_CONTENT_AUTO_REPLY_ENABLED` | OFF | TC.12 | Tự gửi trả lời có allowlist, cửa sổ 24 giờ |
| `NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED` | OFF | E0, gắn ở E2 | Cờ trang ops-web và portal-web. E2: pillar và lịch. E6: `/meta/agent/content-approvals` và portal `/meta/content-approvals` |

Python liệt kê 16 tên qua `content_flag_names()`, Nest qua `contentFlagNames()`. Đợt 2B thêm `PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED`, mặc định OFF.

## Cờ GĐ4 CRM (W4.1–W4.7)

Mặc định OFF, fail-closed. Tắt thì ingest lead, sync insights và API giữ hành vi hiện tại. W4.2 dùng lại cờ C18 `PTT_META_AGENT_UTM_CAPTURE_ENABLED`. Ngưỡng lead đạt đã chốt cho W4.4: điểm CRM ≥ 80.

Các cờ này nằm ở `GD4_CATALOG` / `META_AGENT_GD4_FLAG_CATALOG`, đọc bằng `gd4_flag_enabled()` / `gd4FlagEnabled()`. Không nằm trong `CATALOG` ads.

| Tên cờ | Mặc định | Đợt gắn hành vi | Tác dụng khi bật |
|---|---|---|---|
| `PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED` | OFF | T4.1 / W4.1 | Giá trị Meta báo ghi vào `conversion_value_platform` / `conversions_platform`. Sync không ghi đè `conversion_value`. ROAS từ `conversion_value` là ROAS thật (CRM); chưa có doanh thu deal thì hiện chưa có dữ liệu, không lấy số nền tảng thay thế |
| `PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED` | OFF | T4.3 / W4.3 | Job `meta_lead_attribution` ghép lead → ad/ad set/campaign và API coverage. Tắt thì job bỏ qua, API 404 |
| `PTT_META_AGENT_CRM_CPQL_ENABLED` | OFF | T4.4 / W4.4 | Ảnh chụp điểm lead, `daily_performance.leads_qualified`, CPQL và API `/crm/cpql`. Tắt thì job bỏ qua, API 404 |
| `PTT_META_AGENT_CRM_RULE_SCORE_ENABLED` | OFF | T4.4 / W4.4 | Nest xếp job `crm_lead_rule_score` sau khi tạo lead; job Python ghi `meta_json.lead_score` bằng cùng luật Lead Ads. Tắt thì Nest không xếp job |
| `PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED` | OFF | T4.5 / W4.5 | Job `meta_revenue_attribution_sync` ghi doanh thu CRM vào `conversion_value` khi cờ tách giá trị cũng bật. Tắt thì job bỏ qua |
| `PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED` | OFF | T4.6–T4.7 / W4.6–W4.7 | Đề xuất ngân sách và Portal dùng CPQL/ROAS thật đã chín. Tắt thì đề xuất và Portal giữ hành vi cũ |

Ngày lead GĐ4 (khi cờ attribution, CPQL, revenue hoặc KPI recommend bật) lấy theo thứ tự: `client_channel_accounts.timezone_name` của tài khoản đã ghép, rồi tài khoản Meta của client, rồi múi giờ tenant nếu cột đó có, rồi `Asia/Ho_Chi_Minh`. Tên rỗng hoặc không có trong bảng IANA (`ptt_meta_iana_timezone`) bị bỏ qua. Hàm `ptt_meta_lead_timezone` nằm ở migration 4B; cờ GĐ4 bật mà hàm chưa có thì coverage/CPQL/revenue/`count_crm_leads` fail-closed với thông báo `ptt_meta_lead_timezone missing; apply gd4-4b-cpql-rev`. `daily_performance.performance_date` là `date_start` Meta theo múi giờ tài khoản (`portal-meta-insights.graph.ts`, `insights_sync.py`). `PTT_META_AGENT_ACCOUNT_CURRENCY_ENABLED` tắt thì sync vẫn ghi ngày UTC-yesterday làm nhãn ngày lấy số, nhưng Meta vẫn trả `date_start` theo lịch tài khoản; vì vậy ngày lead vẫn phải theo múi giờ tài khoản. Cờ GĐ4 tắt thì `count_crm_leads` giữ `DATE(... AT TIME ZONE 'UTC')` như base. Tuổi lead 7/30 ngày vẫn là N×24 giờ.

Cờ giao diện ops-web (biến `NEXT_PUBLIC_*`, đọc lúc build/khởi động server, mặc định OFF, mẫu OFF ở `services/ops-web/.env.example`). Đây là cờ trang, độc lập với cờ API ở trên:

| Tên cờ | Mặc định | Đợt | Tác dụng |
|---|---|---|---|
| `NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED` | OFF | C19 | Trang `/meta/agent/recommendations`. Tắt thì trang hiện "Tính năng chưa bật", không gọi API, ẩn mục menu |
| `NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED` | OFF | C19 | Trang `/meta/agent/approvals`. Tắt thì trang hiện "Tính năng chưa bật", không gọi API, ẩn mục menu |
| `NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED` | OFF | C20 | Trang `/meta/agent/settings` (mức tự chủ, playbook, ghim, tham số, vai trò, LLM). Tắt thì trang hiện "Tính năng đang tắt", không gọi API, ẩn mục menu |
| `NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED` | OFF | C20 | Trang `/meta/agent/preflight`. Tắt thì trang hiện "Tính năng đang tắt", không gọi API, ẩn mục menu |
| `NEXT_PUBLIC_PTT_META_AGENT_AUDIT_FULL_ENABLED` | OFF | C20 | Khối "Luật AUD đầy đủ" và nút PDF trên `/meta/agent/audit`. Tắt thì trang Audit GĐ1 giữ nguyên, không dựng khối, không gọi API |

Hai trang vẫn cần `NEXT_PUBLIC_PTT_META_AGENT_ENABLED` (nhóm menu) và cờ API `PTT_META_AGENT_RECOMMENDATIONS_ENABLED`. Cờ API tắt thì API trả `recommendations_disabled` và trang hiện "Tính năng chưa bật".

Ba cờ C20 cũng cần `NEXT_PUBLIC_PTT_META_AGENT_ENABLED` và cờ API tương ứng. Các cờ API này đã có từ C7/C8/C9/C15 (bộ máy Python); C20 dùng đúng tên đó để API Nest (`/api/v1/meta-agent/settings|preflight|audit-full`) tự trả `*_disabled` khi tắt:

| Trang | Cờ API (máy chủ) | Mã lỗi khi tắt |
|---|---|---|
| Cài đặt agent | `PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED` | `settings_disabled` |
| Tab LLM | `PTT_META_AGENT_LLM_ENABLED` (thêm cờ trên) | `llm_disabled` (tab ẩn) |
| Pre-flight | `PTT_META_AGENT_PREFLIGHT_ENABLED` | `preflight_disabled` |
| Luật AUD đầy đủ | `PTT_META_AGENT_AUDIT_FULL_ENABLED` | `audit_full_disabled` |

Mọi thao tác ghi ở trang Cài đặt cần thêm `PTT_META_AGENT_AUDIT_LOG_ENABLED` bật; tắt thì máy chủ trả 409 `audit_log_disabled` và nút ghi bị ẩn (không có thay đổi nào mà không có dấu vết).

Các trang C21 (chỉ đọc, route đề xuất theo Q-N10). Mỗi trang một cờ giao diện và một cờ API, tất cả mặc định OFF. Module API C21 chỉ được nạp khi có ít nhất một cờ API C21 bật. Cờ giao diện tắt thì trang hiện "Tính năng đang tắt", không gọi API, ẩn mục menu; cờ API tắt thì API trả mã `*_disabled` trước khi đọc phiên hay DB:

| Trang | Cờ giao diện | Cờ API (máy chủ) | Mã khi tắt |
|---|---|---|---|
| `/meta/agent/trust` | `NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED` | `PTT_META_AGENT_TRUST_UI_ENABLED` | `trust_disabled` |
| `/meta/agent/shadow` | `NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED` | `PTT_META_AGENT_SHADOW_UI_ENABLED` | `shadow_disabled` |
| `/meta/agent/backtest` | `NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED` | `PTT_META_AGENT_BACKTEST_UI_ENABLED` | `backtest_disabled` |
| `/meta/agent/agent-health` | `NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED` | `PTT_META_AGENT_HEALTH_UI_ENABLED` | `agent_health_disabled` |
| `/meta/agent/chat` | `NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED` | `PTT_META_AGENT_CHAT_UI_ENABLED` | `chat_disabled` |
| `/meta/agent/memory` | `NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED` | `PTT_META_AGENT_MEMORY_UI_ENABLED` | `memory_disabled` |
| `/meta/agent/reports/client` | `NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED` | `PTT_META_AGENT_CLIENT_REPORT_UI_ENABLED` | `client_report_disabled` |
| `/meta/agent/dashboard` (tóm tắt GĐ2, trang riêng; `/meta/agent` không còn thẻ GĐ2) | `NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED` | `PTT_META_AGENT_GD2_DASHBOARD_ENABLED` | `gd2_dashboard_disabled` |
| Portal `/client/meta/agent-summary` | `NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` (portal-web) | `PTT_META_AGENT_PORTAL_SUMMARY_ENABLED` và bảng `meta_tenant_portal_settings` | `portal_summary_disabled`, `portal_summary_not_enabled` |

### C23: màn GĐ1 qua Nest chính, không header tin cậy

| Phần | Cờ / biến | Mặc định | Ghi chú |
|---|---|---|---|
| Route `/api/v1/meta-studio/*` trên Nest chính (màn GĐ1 và portal `/client/kb`) | `PTT_META_AGENT_STUDIO_ROUTES_ENABLED` | OFF (module không nạp, route 404) | Màn GĐ1 trên ops-web và `/client/kb` vẫn theo `NEXT_PUBLIC_PTT_META_AGENT_ENABLED` (OFF) |
| Khoá ký nội bộ Nest → Flask | `PTT_META_STUDIO_SIGNING_KEY` | trống | Chỉ ở máy chủ (Nest và Flask cùng giá trị), không bao giờ là `NEXT_PUBLIC_*`. Trống: Nest trả 503, Flask không khởi động và từ chối mọi yêu cầu |
| Địa chỉ Flask nội bộ | `PTT_META_STUDIO_INTERNAL_URL` | `http://127.0.0.1:5055` | |
| Cửa sổ thời gian chữ ký (Flask) | `PTT_META_STUDIO_MAX_SKEW_SECONDS` | 60 | Mặc định đề xuất, cần chủ dự án duyệt |
| Địa chỉ nghe của Flask | `PTT_META_STUDIO_HOST` | `127.0.0.1` | Chỉ nhận IP loopback hoặc mạng nội bộ; từ chối link-local (169.254.x, fe80::) từ C24 |
| DB của Flask (C24) | `PTT_META_STUDIO_DATABASE_URL` | trống, dùng `DATABASE_URL` | Role không superuser, không BYPASSRLS. Chạy migration `docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql` trước; Flask không seed, không tạo bảng |
| Chế độ test của Flask (C24) | `PTT_META_STUDIO_TEST_MODE` | trống (tắt) | `1` chỉ dùng khi test: Flask chỉ đọc `PTT_META_TENANT_TEST_DATABASE_URL` (tên có "test", không cổng 5432/5433), không lùi về `DATABASE_URL`. Không đặt trên production |

Bật theo tenant nằm ở bảng `meta_tenant_portal_settings.portal_summary_enabled` (migration `docs/specs/2026-12-18-meta-agent-gd2-tenant-portal-settings.sql`, mặc định FALSE). Không có dòng, FALSE, hoặc chưa chạy migration đều là chưa bật. Chưa có API hay giao diện để bật; vai trò nào được bật là câu hỏi mở cho chủ dự án.

Ngưỡng số (phần trăm, số phút, số lần) không nằm trong module cờ. Khi một đợt sau cần ngưỡng, ngưỡng là cấu hình, giá trị mặc định lấy theo spec và ghi "mặc định đề xuất, cần duyệt". Trần tự áp dụng 10% (quyết định D2) là trần nền tảng, không đặt ở B0. C0 nạp tham số policy ở `ptt_meta/policy_params.py`; giá trị spec để trống giữ `null`.
