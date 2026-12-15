-- B6 up: ad-level columns. Does not drop idx_daily_performance_grain_unique.
-- Requires daily_performance.tenant_id from B3. The unique index is a separate
-- file because CREATE INDEX CONCURRENTLY cannot run inside a transaction.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
BEGIN
    IF to_regclass('public.daily_performance') IS NULL THEN
        RAISE EXCEPTION 'daily_performance is required';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'daily_performance' AND column_name = 'tenant_id'
    ) THEN
        RAISE EXCEPTION 'daily_performance.tenant_id is required (apply B3 first)';
    END IF;
END $$;

ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS external_adset_id VARCHAR(128);
ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS external_adset_name VARCHAR(255);
ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS external_ad_id VARCHAR(128);
ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS external_ad_name VARCHAR(255);

INSERT INTO schema_migrations (version, description)
VALUES ('b6-ad-insights', 'daily_performance external_ad_id columns')
ON CONFLICT (version) DO NOTHING;
