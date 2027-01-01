# Triển khai SQL GĐ3 báo cáo SEO

Chưa chạy trên production. Chưa bật cờ.

## Điều kiện trước khi chạy

- SQL GĐ1 đã áp: `seo_report_manual_inputs`, `seo_report_source_status`
- SQL GĐ2 đã áp: `seo_competitor_profiles`
- Có `crm_customers`, `seo_agent_sites`, `seo_agent_geo_results`, `seo_agent_geo_prompts`
- Không chạy trên cổng 5432. Production `rnosaidb` dùng cổng 5433 và chỉ chạy khi owner duyệt deploy

## Thứ tự áp

1. `deploy/sql/seo-report-gd3a.sql`
2. `deploy/sql/seo-report-gd3b.sql`

Rollback ngược: `seo-report-gd3b-rollback.sql`, rồi `seo-report-gd3a-rollback.sql`.

## Kết quả chu kỳ trên DB tạm

Chạy ngày 01/01/2027 trên Postgres 17, cổng 55438, database `seo_gd3_test`, role `seo_gd3_tester`.

- `current_user = seo_gd3_tester`, `rolsuper = false`, `rolbypassrls = false`, `rolcreatedb = false`, `rolcreaterole = false`. Role tạo với `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`.
- up `gd3a` → `gd3b`: đạt
- up lại: đạt
- rollback ngược `gd3b` → `gd3a`: đạt. Sau rollback, `seo_gsc_ai_daily` và `seo_ai_overview_checks` không còn
- up lại: đạt

Không chạy trên cổng 5432 hay 5433. Chưa áp production.

## Lệnh kiểm tra chỉ đọc

```sql
SELECT current_user, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
  FROM pg_roles WHERE rolname = current_user;

SELECT to_regclass('public.seo_gsc_ai_daily'),
       to_regclass('public.seo_ai_overview_checks');

SELECT conname, pg_get_constraintdef(oid)
  FROM pg_constraint
 WHERE conrelid = 'public.seo_ai_overview_checks'::regclass;
```

## Thứ tự bật cờ đề xuất

Chỉ sau khi owner duyệt: `SEO_GSC_AI_ENABLED`, rồi `SEO_AI_OVERVIEW_ENABLED`. Mỗi cờ có bản `NEXT_PUBLIC_` gắn lúc build ops-web.
