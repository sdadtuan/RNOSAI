# Triển khai SQL GĐ1 báo cáo SEO

Chưa chạy trên production. Chưa bật cờ. File này chỉ ghi thứ tự đã thử trên Postgres 17 tạm.

Ngày thử: 01/01/2027. Cluster tạm cổng 55436, database `seo_gd1f_mig_test`. Role `seo_gd1f_tester`: `NOSUPERUSER`, `NOBYPASSRLS`, `NOCREATEDB`, `NOCREATEROLE`.

## Điều kiện trước khi chạy

Các bảng sau phải đã có, và role chạy SQL phải là owner hoặc được phép `ALTER`:

- `crm_customers`
- `seo_agent_sites`
- schema `seo_aeo`, bảng `seo_aeo.seo_content`
- `seo_aeo.seo_cwv_snapshots`

Không chạy trên cổng 5432. Production `rnosaidb` dùng cổng 5433, và chỉ chạy khi owner nói OK deploy.

## Node type CHECK

Chạy `deploy/sql/seo-report-node-types.sql` trước khi tạo hoặc kích hoạt WF16. File này chỉ cho phép thêm giá trị `node_type`, nên an toàn với code `189c43e1`. Rollback: `deploy/sql/seo-report-node-types-rollback.sql`. Nếu đã có node loại mới, rollback giữ CHECK mở rộng và ghi NOTICE.

## Thứ tự áp

Up, đúng thứ tự này:

1. `deploy/sql/seo-report-gd1a.sql`
2. `deploy/sql/seo-report-gd1b.sql`
3. `deploy/sql/seo-report-gd1b2.sql`
4. `deploy/sql/seo-report-gd1c.sql`
5. `deploy/sql/seo-report-gd1d.sql`
6. `deploy/sql/seo-report-gd1e.sql`

Rollback, đúng thứ tự ngược:

1. `deploy/sql/seo-report-gd1e-rollback.sql`
2. `deploy/sql/seo-report-gd1d-rollback.sql`
3. `deploy/sql/seo-report-gd1c-rollback.sql`
4. `deploy/sql/seo-report-gd1b2-rollback.sql`
5. `deploy/sql/seo-report-gd1b-rollback.sql`
6. `deploy/sql/seo-report-gd1a-rollback.sql`

Ví dụ, khi đã có `DATABASE_URL` của role ứng dụng:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo-report-gd1a.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo-report-gd1b.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo-report-gd1b2.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo-report-gd1c.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo-report-gd1d.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo-report-gd1e.sql
```

## Lệnh kiểm tra chỉ đọc

Chạy trước up, sau up, sau rollback, và sau up lại. Chỉ `SELECT`.

```sql
SELECT current_user,
       rolsuper,
       rolbypassrls
FROM pg_roles
WHERE rolname = current_user;

SELECT to_regclass('public.seo_report_manual_inputs') AS manual_inputs,
       to_regclass('public.seo_report_source_status') AS source_status,
       to_regclass('public.seo_gsc_sitemap_snapshots') AS sitemap_snapshots,
       to_regclass('public.seo_gsc_url_inspections') AS url_inspections,
       to_regclass('public.seo_gsc_sitemap_urls') AS sitemap_urls,
       to_regclass('public.seo_ga4_channel_daily') AS ga4_channel,
       to_regclass('public.seo_ga4_property_daily') AS ga4_property,
       to_regclass('public.seo_agent_page_content_stats') AS content_stats,
       to_regclass('public.seo_content_period_plans') AS period_plans;

SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'seo_aeo'
  AND table_name = 'seo_cwv_snapshots'
  AND column_name IN ('device', 'field_lcp_ms', 'field_inp_ms', 'field_cls', 'field_available')
ORDER BY column_name;

SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'seo_aeo'
  AND table_name = 'seo_content'
  AND column_name = 'published_url';

SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'seo_agent_page_content_stats'
  AND column_name IN ('h2_count', 'https', 'quality_score')
ORDER BY column_name;
```

Trước up và sau rollback: các `to_regclass` trả về null, các cột mới không có. Sau mỗi lần up: bảng có mặt, cột `device`, `published_url`, `h2_count` có mặt.

## Kết quả chu kỳ trên DB tạm

Role xác nhận `super=false`, `bypassrls=false`.

| Bước | Kết quả |
|---|---|
| Kiểm tra trước | Bảng và cột GĐ1 chưa có |
| Up gd1a → gd1e | Đạt |
| Up lại gd1a → gd1e | Đạt. Postgres chỉ báo `already exists, skipping` |
| Rollback gd1e → gd1a | Đạt. Bảng và cột GĐ1 biến mất |
| Up lại gd1a → gd1e | Đạt |

## Thứ tự bật cờ đề xuất

CEO bật/tắt các cờ này trên `/crm/ceo/feature-flags?tab=seo`. ops-web đọc cờ lúc chạy từ API, nên các biến `NEXT_PUBLIC_SEO_*_ENABLED` trong tài liệu này không còn được dùng. Xem `docs/seo-flags-admin-ui.md`.

Chưa bật. Mọi cờ vẫn TẮT. Chỉ `1` hoặc `true` mới bật. Bật cả cờ backend và cờ `NEXT_PUBLIC_` cùng tên ý nghĩa. Chỉ làm sau khi owner duyệt deploy và SQL đã áp.

1. `SEO_REPORT_MANUAL_INPUTS_ENABLED` và `NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED` — MH20, dữ liệu nhập tay.
2. `SEO_GSC_INDEX_ENABLED` và `NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED` — MH04, KPI 11 và KPI 12.
3. `SEO_GA4_REPORT_ENABLED` và `NEXT_PUBLIC_SEO_GA4_REPORT_ENABLED` — MH05.
4. `SEO_PSI_DESKTOP_ENABLED` và `NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED` — MH03.
5. `SEO_CONTENT_AUDIT_DETAIL_ENABLED` và `NEXT_PUBLIC_SEO_CONTENT_AUDIT_DETAIL_ENABLED` — MH06 và MH07. Bật sau cờ GSC index, vì trạng thái index của bài đọc `seo_gsc_url_inspections`.

Khi một cờ còn tắt, trang cha, menu SEO, báo cáo tuần, báo cáo tháng và xuất Excel giữ hành vi cũ.
