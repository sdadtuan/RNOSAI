# Triển khai SQL GĐ4 báo cáo SEO

Chưa chạy trên production. Chưa bật cờ. Chưa tạo cron.

## Điều kiện trước khi chạy

- SQL GĐ1, GĐ2, GĐ3 đã áp.
- `deploy/sql/seo-report-node-types.sql` đã áp.
- Có `crm_customers`.
- Không chạy trên cổng 5432. Production `rnosaidb` dùng cổng 5433 và chỉ chạy khi owner duyệt deploy.
- Code GĐ4 chịu được thiếu bảng: MH01, báo cáo tháng cũ và màn hình GĐ1–GĐ3 vẫn chạy khi chưa áp SQL GĐ4.

## Thứ tự áp

1. `deploy/sql/seo-report-gd4a.sql` — `seo_report_periods`
2. `deploy/sql/seo-report-gd4b.sql` — `seo_report_period_snapshots`
3. `deploy/sql/seo-report-gd4c.sql` — `seo_report_reconciliation_results`
4. `deploy/sql/seo-report-gd4d.sql` — `seo_content_acceptance_checks`
5. `deploy/sql/seo-report-gd4e.sql` — trigger giữ bản đã duyệt bất biến

Rollback ngược: `gd4e`, `gd4d`, `gd4c`, `gd4b`, `gd4a`.

## Kết quả chu kỳ trên DB tạm

Chạy ngày 01/01/2027 trên Postgres 17, cổng 55439, database `seo_gd4_test`, role `seo_gd4_tester`.

- `current_user = seo_gd4_tester`, `rolsuper = false`, `rolbypassrls = false`, `rolcreatedb = false`, `rolcreaterole = false`.
- up `gd4a` → `gd4d`: đạt
- up lại: đạt
- rollback ngược: đạt. Sau rollback, bốn bảng GĐ4 không còn
- up lại: đạt

## Test tích hợp khoá và duyệt

`services/ptt-crm-api/src/seo-agent/seo-report-full.pg.spec.ts` chỉ chạy khi có `SEO_REPORT_GD4_TEST_DATABASE_URL`. Dùng một database tạm riêng trên `127.0.0.1`, tên chứa `test`, cổng khác 5432 và 5433. Test tự áp `gd4a`–`gd4e`. Xoá database tạm sau khi chạy.

## Kiểm tra chỉ đọc sau khi áp

```sql
SELECT to_regclass('public.seo_report_periods');
SELECT to_regclass('public.seo_report_period_snapshots');
SELECT to_regclass('public.seo_report_reconciliation_results');
SELECT to_regclass('public.seo_content_acceptance_checks');
```

## Cron đề xuất

Chưa tạo timer, systemd hay crontab. Sau khi owner duyệt, người vận hành có thể gọi:

```bash
curl -X POST "$API/api/v1/seo-agent/reports/full/schedule/drafts" \
  -H "Authorization: Bearer $PTT_SEO_CRON_SECRET"
```

Endpoint chỉ tạo nháp khi `SEO_REPORT_FULL_ENABLED` bật và hôm nay là một trong 3 ngày làm việc đầu tháng theo giờ Việt Nam. Đã có phiên bản của kỳ thì không tạo thêm. Kỳ là tháng trước.

## Thứ tự bật cờ

Chỉ sau khi owner duyệt:

1. Giữ các cờ GĐ1–GĐ3 theo thứ tự deploy đã duyệt, vì báo cáo GĐ4 đọc các reader đó.
2. Bật `SEO_REPORT_FULL_ENABLED` và `NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED` cùng lúc.

Không thêm cờ báo cáo SEO vào trang quản lý cờ.
