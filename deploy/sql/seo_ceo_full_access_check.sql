-- Read-only check for deploy/sql/seo_ceo_full_access.sql (run before and after apply / rollback).
-- psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo_ceo_full_access_check.sql

BEGIN TRANSACTION READ ONLY;

-- 1. CEO positions the script targets.
SELECT p.id, p.code, p.active, COALESCE(p.grants_customized, FALSE) AS grants_customized
FROM crm_positions p
WHERE (lower(regexp_replace(p.code, '\s+', '', 'g')) = 'ceo' OR left(lower(regexp_replace(p.code, '\s+', '', 'g')), 4) IN ('ceo-', 'ceo_'))
ORDER BY p.code;

-- 2. Each of the 18 SEO grants per active position: present or missing.
WITH script_grants(section_id, action) AS (
  VALUES
    ('crm_seo_aeo', 'approve'),
    ('crm_seo_aeo', 'configure'),
    ('crm_seo_aeo', 'create'),
    ('crm_seo_aeo', 'edit'),
    ('crm_seo_aeo', 'export'),
    ('crm_seo_aeo', 'view'),
    ('crm_seo_aeo_approve', 'approve'),
    ('crm_seo_aeo_write', 'create'),
    ('crm_seo_aeo_write', 'edit'),
    ('crm_seo_aeo_write', 'view'),
    ('crm_seo_aeo_settings', 'configure'),
    ('crm_seo_aeo_settings', 'edit'),
    ('crm_seo_aeo_settings', 'view'),
    ('crm_seo_aeo_technical', 'create'),
    ('crm_seo_aeo_technical', 'edit'),
    ('crm_seo_aeo_technical', 'view'),
    ('crm_seo_aeo_reports', 'export'),
    ('crm_seo_aeo_reports', 'view')
)
SELECT p.code, g.section_id, g.action, (s.id IS NOT NULL) AS present
FROM crm_positions p
CROSS JOIN script_grants g
LEFT JOIN staff_section_permissions s
  ON s.position_id = p.id AND s.section_id = g.section_id AND s.action = g.action
WHERE (lower(regexp_replace(p.code, '\s+', '', 'g')) = 'ceo' OR left(lower(regexp_replace(p.code, '\s+', '', 'g')), 4) IN ('ceo-', 'ceo_')) AND p.active
ORDER BY p.code, g.section_id, g.action;

-- 3. Summary per position: SEO grants present (target 18) and automation_workflows grants (must not change).
SELECT p.code,
  count(*) FILTER (WHERE s.section_id LIKE 'crm_seo_aeo%') AS seo_grants,
  count(*) FILTER (WHERE s.section_id = 'automation_workflows') AS automation_workflows_grants,
  count(s.id) AS all_grants
FROM crm_positions p
LEFT JOIN staff_section_permissions s ON s.position_id = p.id
WHERE (lower(regexp_replace(p.code, '\s+', '', 'g')) = 'ceo' OR left(lower(regexp_replace(p.code, '\s+', '', 'g')), 4) IN ('ceo-', 'ceo_')) AND p.active
GROUP BY p.code
ORDER BY p.code;

-- 4. Audit rows written by apply / rollback.
SELECT a.id, a.actor_email, p.code AS position_code, jsonb_array_length(a.diff_json->'added') AS added,
  jsonb_array_length(a.diff_json->'removed') AS removed, a.created_at
FROM staff_permission_audit a
LEFT JOIN crm_positions p ON p.id = a.position_id
WHERE a.actor_email IN ('deploy/sql/seo_ceo_full_access.sql', 'deploy/sql/seo_ceo_full_access_rollback.sql')
ORDER BY a.created_at, a.id;

ROLLBACK;
