-- B5 down. Does not drop tenants or hub_campaign_map.target_cpl_vnd.

DROP TABLE IF EXISTS meta_kpi_targets;
DROP TABLE IF EXISTS meta_ad_account_settings;
DROP TABLE IF EXISTS meta_api_calls;
DELETE FROM schema_migrations WHERE version = 'b5-gateway';
