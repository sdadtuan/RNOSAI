-- B6: unique index for ad-level rows. Run outside a transaction.
-- Keeps idx_daily_performance_grain_unique. Run the duplicate-count query first.

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_daily_performance_grain_ad_unique
    ON daily_performance (
        tenant_id,
        client_id,
        channel,
        external_campaign_id,
        external_adset_id,
        insight_level,
        performance_date,
        (COALESCE(external_ad_id, ''))
    );
