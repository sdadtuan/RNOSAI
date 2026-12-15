# Cờ Meta Ads AI Agent

Mọi cờ dưới đây mặc định **OFF**. Python đọc qua `ptt_meta/agent_flags.py` (`flag_enabled`). NestJS đọc qua `MetaAgentFlagsService` trong `services/ptt-crm-api/src/meta-agent/` (module `MetaAgentFlagsModule`).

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

Ngưỡng số (phần trăm, số phút, số lần) không nằm trong module cờ. Khi một đợt sau cần ngưỡng, ngưỡng là cấu hình, giá trị mặc định lấy theo spec và ghi "mặc định đề xuất, cần duyệt". Trần tự áp dụng 10% (quyết định D2) là trần nền tảng, không đặt ở B0.
