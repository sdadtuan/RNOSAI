-- B6 down for the new unique index. Run outside a transaction.
-- Does not drop idx_daily_performance_grain_unique.

DROP INDEX CONCURRENTLY IF EXISTS idx_daily_performance_grain_ad_unique;
