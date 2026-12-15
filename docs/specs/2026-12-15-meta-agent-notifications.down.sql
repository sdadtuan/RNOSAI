-- B7 down. Does not drop meta_alerts.notified_at (that column already existed).

DROP TABLE IF EXISTS zalo_recipients;
DROP TABLE IF EXISTS client_notifications;
DROP TABLE IF EXISTS notification_outbox;
DELETE FROM schema_migrations WHERE version = 'b7-notifications';
