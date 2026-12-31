-- SEO report GĐ1-C. Additive only. GA4 channel daily rows and property daily totals.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_ga4_channel_daily (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  stat_date         DATE NOT NULL,
  channel           TEXT NOT NULL,
  sessions          INTEGER,
  engaged_sessions  INTEGER,
  engagement_rate   DOUBLE PRECISION,
  event_count       INTEGER,
  key_events        DOUBLE PRECISION,
  fetched_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_ga4_channel_daily_customer_date_channel
  ON seo_ga4_channel_daily (customer_id, stat_date, channel);

CREATE INDEX IF NOT EXISTS idx_seo_ga4_channel_daily_customer_date
  ON seo_ga4_channel_daily (customer_id, stat_date);

CREATE TABLE IF NOT EXISTS seo_ga4_property_daily (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  stat_date         DATE NOT NULL,
  sessions          INTEGER,
  engaged_sessions  INTEGER,
  engagement_rate   DOUBLE PRECISION,
  event_count       INTEGER,
  key_events        DOUBLE PRECISION,
  fetched_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_ga4_property_daily_customer_date
  ON seo_ga4_property_daily (customer_id, stat_date);

COMMIT;
