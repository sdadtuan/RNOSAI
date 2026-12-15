-- B6 down for the ad columns. Run the index down first.
-- Does not drop external_adset_id or the old unique index.

ALTER TABLE daily_performance DROP COLUMN IF EXISTS external_ad_name;
ALTER TABLE daily_performance DROP COLUMN IF EXISTS external_ad_id;

DELETE FROM schema_migrations WHERE version = 'b6-ad-insights';
