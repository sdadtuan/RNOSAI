-- Read-only. Lists (client_id, domain) pairs that would block seo-agent-batch2.sql.
-- Do not delete or merge from this file. Fix the rows, then run the migration.

SELECT client_id, domain, COUNT(*) AS n
  FROM seo_agent_sites
 WHERE client_id IS NOT NULL
 GROUP BY client_id, domain
HAVING COUNT(*) > 1
 ORDER BY n DESC, domain;
