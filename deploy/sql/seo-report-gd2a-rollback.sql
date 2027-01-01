-- Rollback for deploy/sql/seo-report-gd2a.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

UPDATE seo_report_source_status
   SET status = 'lỗi nguồn',
       reason = CASE WHEN reason = '' THEN 'rollback gd2a: vượt ngân sách' ELSE reason END
 WHERE status = 'vượt ngân sách';

ALTER TABLE seo_report_source_status DROP CONSTRAINT IF EXISTS seo_report_source_status_status_chk;
ALTER TABLE seo_report_source_status ADD CONSTRAINT seo_report_source_status_status_chk CHECK (
  status IN ('ok', 'chưa đồng bộ', 'chưa nhập', 'lỗi nguồn', 'vượt hạn mức', 'tắt cờ')
);

DROP TABLE IF EXISTS seo_competitor_profiles;

COMMIT;
