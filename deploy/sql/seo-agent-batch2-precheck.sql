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

-- Duplicate project names that would block uq_seo_projects_customer_name.
-- query_to_xml plans the inner SELECT only when seo_aeo.seo_projects exists,
-- so this still runs on a database that has not created that table.
-- Columns: customer_id, lower(name), n, array_agg(id), array_agg(name). Groups with n > 1 only.
SELECT CASE
         WHEN to_regclass('seo_aeo.seo_projects') IS NULL THEN NULL
         ELSE query_to_xml(
           $q$SELECT customer_id,
                     lower(name) AS lower_name,
                     COUNT(*) AS n,
                     array_agg(id ORDER BY id) AS ids,
                     array_agg(name ORDER BY id) AS names
                FROM seo_aeo.seo_projects
               GROUP BY customer_id, lower(name)
              HAVING COUNT(*) > 1$q$,
           true,
           false,
           ''
         )
       END AS duplicate_project_names;
