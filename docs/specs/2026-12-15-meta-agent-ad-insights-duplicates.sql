-- Read-only. Prints nothing by itself; the count script selects this number only.
-- Groups that would collide on the new unique index.

SELECT COUNT(*)::int AS potential_duplicate_groups
FROM (
    SELECT 1
    FROM daily_performance
    GROUP BY tenant_id,
             client_id,
             channel,
             external_campaign_id,
             COALESCE(external_adset_id, ''),
             COALESCE(insight_level, ''),
             performance_date,
             COALESCE(external_ad_id, '')
    HAVING COUNT(*) > 1
) duplicate_groups;
