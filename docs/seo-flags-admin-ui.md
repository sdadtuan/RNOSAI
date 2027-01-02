# Bật/tắt cờ báo cáo SEO trên `/crm/ceo/feature-flags?tab=seo`

Chưa deploy. Mọi cờ SEO vẫn mặc định TẮT. Thay đổi này không bật sẵn cờ nào và không tạo cron.

## Cách hoạt động

12 cờ báo cáo SEO (GĐ1–GĐ4) áp dụng cho toàn hệ thống. Giá trị lưu trong `feature_flag_states` dưới tenant `PTT_META_AGENT_DEFAULT_TENANT_ID` với scope `platform`. Lịch sử ghi vào `feature_flag_audit_log`.

Thứ tự ưu tiên:

1. Env `SEO_*_ENABLED` là `0`, `false`, `no`, `off` hoặc `locked` → TẮT (`env_locked_off`). Đây là công tắc khẩn cấp.
2. Có dòng DB → theo DB (`db`).
3. Env là `1` hoặc `true` → BẬT (`env_override`).
4. Còn lại → TẮT (`default_off`).

Khác với cờ Meta, env bật **không** ghi đè dòng DB, nên CEO tắt được từ UI một cờ đang bật bằng env.

- Lỗi đọc DB khi đã có tenant mặc định → mọi cờ SEO tạm TẮT.
- Chưa đặt tenant mặc định hoặc chưa có bảng cờ → không thể có dòng DB, nên cờ theo env như trước để deploy không làm đổi hành vi (mặc định TẮT). Trang quản lý hiện cảnh báo và không cho ghi.
- API và worker Nest nạp lại cờ mỗi 15 giây; giá trị cũ quá 30 giây không được dùng. Python đọc cùng dòng với cache 30 giây.
- ops-web đọc `GET /api/v1/feature-flags/seo/effective` (mọi nhân sự đã đăng nhập, chỉ trả bật/tắt). Đang tải hoặc lỗi thì coi là TẮT. ops-web không còn đọc `NEXT_PUBLIC_SEO_*`.

Quyền xem giữ nguyên như trang cờ Meta. Quyền ghi cần vai trò `admin_tenant` trong tenant mặc định và vị trí CEO (`ceo`, `ceo-*`, `ceo_*`). Tài khoản `super-admin` chỉ xem. Cap `ceo_command:configure` không được dùng cho quyền ghi vì `super-admin` cũng có cap này.

## Migration

Không có migration mới. Cần sẵn `docs/specs/2027-01-04-meta-agent-feature-flags.sql` (bản `meta-feature-flags`). Điều kiện của từng cờ dựa trên các file `deploy/sql/seo-report-*.sql` đã có.

## Tenant mặc định

Đặt cùng một UUID `PTT_META_AGENT_DEFAULT_TENANT_ID` cho:

- `ptt-crm-api`;
- worker automation Nest;
- worker và cron Python chạy đồng bộ GA4.

Tiến trình nào thiếu biến này sẽ bỏ qua dòng DB và chỉ theo env. Khi đó một cờ CEO đã tắt trên UI vẫn có thể bật trong tiến trình đó nếu env của nó đang bật. Tài khoản CEO phải có `admin_tenant` trong đúng tenant đó.

## Thứ tự deploy đề xuất

1. Ghi lại cờ SEO nào đang bật ở backend và ở bản build ops-web. Sau khi deploy, giao diện theo backend, nên cặp cờ lệch nhau sẽ đổi hành vi giao diện.
2. Kiểm tra tenant mặc định và bảng cờ (mục kiểm tra bên dưới).
3. Deploy `ptt-crm-api`, worker Nest và worker Python. Giữ nguyên env `SEO_*_ENABLED`.
4. Build lại và deploy ops-web. Bước này bắt buộc một lần vì bundle cũ vẫn dùng `NEXT_PUBLIC_SEO_*` gắn lúc build.
5. Mở tab SEO, xác nhận trạng thái và nguồn của từng cờ.
6. Chuyển cờ đang bật bằng env sang DB nếu muốn.

## Chuyển env sang DB

- Env đang bật: tạo dòng DB bật **trước**, rồi mới bỏ env và khởi động lại tiến trình. Nút "Bật" và "Bật tất cả đủ điều kiện" bỏ qua cờ đang bật, nên CEO gọi `PUT /api/v1/feature-flags/seo/<TÊN_CỜ>` với `{"enabled": true, "reason": "Chuyển từ env sang DB"}`. Server vẫn kiểm tra điều kiện và ghi audit. Xác nhận nguồn đã là `db` trước khi bỏ env.
- Env đang tắt để khoá: giữ nguyên.
- Các biến `NEXT_PUBLIC_SEO_*_ENABLED` của 12 cờ này có thể bỏ sau khi ops-web mới đã chạy.

## Kiểm tra chỉ đọc

```sql
SELECT to_regclass('public.feature_flag_states'), to_regclass('public.feature_flag_audit_log');

BEGIN READ ONLY;
SELECT set_config('app.tenant_id', '<PTT_META_AGENT_DEFAULT_TENANT_ID>', true);
SELECT flag_name, scope, enabled, updated_by, updated_at
  FROM feature_flag_states WHERE flag_name LIKE 'SEO\_%' ORDER BY flag_name;
SELECT created_at, flag_name, old_state, new_state, actor_email, reason
  FROM feature_flag_audit_log WHERE flag_name LIKE 'SEO\_%' ORDER BY created_at DESC LIMIT 20;
ROLLBACK;
```

Qua API: `GET /api/v1/feature-flags/seo` (trạng thái, nguồn, điều kiện) và `GET /api/v1/feature-flags/seo/effective`.

## Rollback

Code cũ chỉ đọc env. Trước khi quay lại code cũ, đặt env `SEO_*_ENABLED` và `NEXT_PUBLIC_SEO_*` khớp với trạng thái mong muốn. Dòng DB có thể để nguyên vì code cũ không đọc chúng.

## Điều kiện bật

Nguồn chính xác: `services/ptt-crm-api/src/feature-flags/seo-flag-catalog.ts`. Điều kiện bắt buộc chưa đạt hoặc không kiểm được sẽ chặn bật (409 `prerequisites_failed`). Tắt luôn được phép.

| Cờ | Bắt buộc | Cảnh báo |
|---|---|---|
| `SEO_REPORT_MANUAL_INPUTS_ENABLED` | `seo_report_manual_inputs`, `seo_report_source_status` | — |
| `SEO_GSC_INDEX_ENABLED` | `seo_report_source_status`, 3 bảng gd1b, `seo_gsc_sitemap_urls`, node `seo_index_coverage` | GSC service account, WF16 |
| `SEO_GA4_REPORT_ENABLED` | `seo_ga4_channel_daily`, `seo_ga4_property_daily` | Refresh token, OAuth client, `PTT_GA4_SYNC_ENABLED`, lần đồng bộ GA4 gần nhất |
| `SEO_PSI_DESKTOP_ENABLED` | 5 cột gd1d của `seo_aeo.seo_cwv_snapshots` | PageSpeed key, WF02 |
| `SEO_CONTENT_AUDIT_DETAIL_ENABLED` | `seo_agent_page_content_stats` + 12 cột gd1e, `seo_content_period_plans`, `published_url`, `seo_gsc_url_inspections` | Cờ GSC index, WF01 |
| `SEO_KEYWORD_MAPPING_ENABLED` | `seo_keyword_url_map` | — |
| `SEO_COMPETITOR_ENABLED` | 2 bảng gd1a, gd2a (bảng + CHECK), gd2b, gd2c, node `seo_competitor_links` | DataForSEO, WF17 |
| `SEO_TRENDS_ENABLED` | `seo_trends_snapshots`, 2 bảng gd1a, CHECK gd2a, node `seo_trends` | DataForSEO, cờ nhập tay, WF20 |
| `SEO_RANK_DEPTH_100_ENABLED` | `seo_agent_rank_history.depth_used` | DataForSEO, WF15 |
| `SEO_GSC_AI_ENABLED` | `seo_gsc_ai_daily`, node `seo_gsc_ai_pull` | GSC service account, WF21 |
| `SEO_AI_OVERVIEW_ENABLED` | `seo_ai_overview_checks`, `seo_report_manual_inputs`, node `seo_ai_overview_check` | DataForSEO, WF18 |
| `SEO_REPORT_FULL_ENABLED` | 4 bảng gd4a–gd4d, trigger gd4e, đủ 5 node type | 11 cờ nguồn, cron nháp (chỉ thông tin) |

Credential chỉ được kiểm tra sự có mặt trong env của tiến trình API.

## CL13

Số khác 0 có trị tuyệt đối dưới 0,5 không còn sinh khoá 0. Số kèm `%` được so với tỷ lệ × 100 (KPI 6, 9, 17 và các trường `*rate`, `*ratio`, `*ctr`, trừ `mention_rate` và `cite_rate` của WF05) và với nhãn thay đổi phiên GA4. Các số khác từ 0,5 trở lên vẫn khớp như trước. `0%` chỉ hợp lệ khi có tỷ lệ hoặc giá trị phần trăm bằng 0 thật.
