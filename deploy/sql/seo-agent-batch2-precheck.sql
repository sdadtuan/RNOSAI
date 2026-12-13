-- Read-only. Lists (client_id, domain) pairs that would block seo-agent-batch2.sql.
-- Do not delete or merge from this file. Fix the rows, then run the migration.

-- Groups www. and case variants. Lists them only. Do not delete or merge here.
SELECT client_id,
       regexp_replace(lower(domain), '^www\.', '') AS domain_key,
       COUNT(*) AS n,
       array_agg(domain ORDER BY domain) AS domains
  FROM seo_agent_sites
 WHERE client_id IS NOT NULL
 GROUP BY client_id, regexp_replace(lower(domain), '^www\.', '')
HAVING COUNT(*) > 1
 ORDER BY n DESC, domain_key;
