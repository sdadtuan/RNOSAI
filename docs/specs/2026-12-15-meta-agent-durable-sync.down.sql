-- B12 durability down. Does not drop notification_outbox or meta_alerts.notified_at.

ALTER TABLE meta_insights_sync_state DROP COLUMN IF EXISTS last_hot_sync_at;
DROP TABLE IF EXISTS meta_hot_sync_freshness;
