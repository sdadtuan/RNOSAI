-- SEO report GĐ4-E. Approved snapshots stay immutable at the database.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires seo_report_period_snapshots from seo-report-gd4b.sql.

BEGIN;

CREATE OR REPLACE FUNCTION seo_report_snapshot_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('approved', 'superseded') OR OLD.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'approved report snapshot cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.approved_at IS NOT NULL OR OLD.status IN ('approved', 'superseded') THEN
    IF NEW.data_json IS DISTINCT FROM OLD.data_json
       OR NEW.data_hash IS DISTINCT FROM OLD.data_hash
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
       OR NEW.period IS DISTINCT FROM OLD.period THEN
      RAISE EXCEPTION 'approved report snapshot data is immutable';
    END IF;
    IF OLD.status = 'approved'
       AND NEW.status = 'superseded'
       AND NEW.withdrawn_by IS NOT NULL
       AND NEW.withdrawn_at IS NOT NULL
       AND NEW.withdraw_reason IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'approved report snapshot only allows approved to superseded';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS seo_report_snapshot_guard_trg ON seo_report_period_snapshots;
CREATE TRIGGER seo_report_snapshot_guard_trg
  BEFORE UPDATE OR DELETE ON seo_report_period_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION seo_report_snapshot_guard();

COMMIT;
