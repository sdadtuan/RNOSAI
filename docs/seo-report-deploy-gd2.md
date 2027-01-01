# Triển khai SQL GĐ2 báo cáo SEO

Chưa chạy trên production. Chưa bật cờ.

## Điều kiện trước khi chạy

- SQL GĐ1 đã áp: `seo_report_manual_inputs`, `seo_report_source_status`
- Có `crm_customers`, `seo_agent_sites`, `seo_agent_rank_history`
- Không chạy trên cổng 5432. Production `rnosaidb` dùng cổng 5433 và chỉ chạy khi owner duyệt deploy

## Thứ tự áp

1. `deploy/sql/seo-report-gd2a.sql`
2. `deploy/sql/seo-report-gd2b.sql`
3. `deploy/sql/seo-report-gd2c.sql`
4. `deploy/sql/seo-report-gd2d.sql`
5. `deploy/sql/seo-report-gd2e.sql`

`depth_used` nằm trong `seo-report-gd2e.sql`. Không có file `gd2f`.

Rollback ngược: e, d, c, b, a.

## Kết quả chu kỳ trên DB tạm

Chạy ngày 01/01/2027 trên Postgres 17, cổng 55437, database `seo_gd2_test`, role `seo_gd2_tester`.

- `current_user = seo_gd2_tester`, `rolsuper = false`, `rolbypassrls = false`. Role tạo với `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`.
- up `gd2a` → `gd2e`: đạt
- up lại: đạt
- rollback ngược `gd2e` → `gd2a`: đạt. Sau rollback, `seo_competitor_profiles` và `seo_trends_snapshots` không còn
- up lại: đạt. `seo_keyword_url_map` có lại

Không chạy trên cổng 5432 hay 5433. Chưa áp production.

## Lệnh kiểm tra chỉ đọc

```sql
SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;

SELECT to_regclass('public.seo_competitor_profiles'),
       to_regclass('public.seo_backlink_snapshots'),
       to_regclass('public.seo_keyword_gap'),
       to_regclass('public.seo_competitor_traffic_snapshots'),
       to_regclass('public.seo_keyword_url_map'),
       to_regclass('public.seo_trends_snapshots');

SELECT column_name FROM information_schema.columns
 WHERE table_name = 'seo_agent_rank_history' AND column_name = 'depth_used';
```

## Thứ tự bật cờ đề xuất

Chỉ sau khi owner duyệt: mapping → đối thủ/backlink → Trends → depth 100.
