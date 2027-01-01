# Triển khai SQL GĐ3 báo cáo SEO

Chưa chạy trên production. Chưa bật cờ.

## Điều kiện trước khi chạy

- SQL GĐ1 đã áp: `seo_report_manual_inputs`, `seo_report_source_status`
- SQL GĐ2 đã áp: `seo_competitor_profiles`
- Có `crm_customers`, `seo_agent_sites`, `seo_agent_geo_results`, `seo_agent_geo_prompts`
- Không chạy trên cổng 5432. Production `rnosaidb` dùng cổng 5433 và chỉ chạy khi owner duyệt deploy

## Thứ tự áp

Chạy `deploy/sql/seo-report-node-types.sql` trước khi tạo hoặc kích hoạt WF16, WF17, WF18, WF20, WF21. File này chỉ cho phép thêm giá trị `node_type`, nên an toàn với code `189c43e1`.

1. `deploy/sql/seo-report-node-types.sql`
2. `deploy/sql/seo-report-gd3a.sql`
3. `deploy/sql/seo-report-gd3b.sql`

Rollback ngược: `seo-report-gd3b-rollback.sql`, rồi `seo-report-gd3a-rollback.sql`.

## Kết quả chu kỳ node type

Chạy lại ngày 01/01/2027 trên Postgres 17, cổng 55438, database `seo_gd3_fix_test`, role `seo_gd3_tester` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`).

- up `seo-report-node-types.sql`, up lại: CHECK nhận 5 loại mới
- rollback khi chưa có dòng loại mới: về CHECK của `seo-agent.sql`
- rollback lại, up lại: đạt
- sau up, `insertDraftWorkflow` tạo được WF16, WF17, WF18, WF20, WF21
- insert thử 5 loại mới: thành công
- rollback khi đã có dòng loại mới: không lỗi, giữ CHECK mở rộng, có NOTICE

## Kết quả chu kỳ trên DB tạm

Chạy ngày 01/01/2027 trên Postgres 17, cổng 55438, database `seo_gd3_test`, role `seo_gd3_tester`. Chu kỳ `gd3a`/`gd3b` được chạy lại trên `seo_gd3_fix_test` và vẫn đạt.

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
