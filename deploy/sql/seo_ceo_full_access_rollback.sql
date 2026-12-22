-- Rollback for deploy/sql/seo_ceo_full_access.sql.
--
-- Deletes only rows that the apply script inserted, as recorded in staff_permission_audit
-- (actor_email 'deploy/sql/seo_ceo_full_access.sql', diff_json.added), and only for the
-- 18 grants below on the positions that apply touched (ceo / ceo-* / ceo_*).
-- Grants that existed before apply were not inserted by it, are not in the audit, and stay.
-- Apply runs older than the last rollback for the same position are ignored.
--
--   crm_seo_aeo            approve, configure, create, edit, export, view
--   crm_seo_aeo_approve    approve
--   crm_seo_aeo_write      create, edit, view
--   crm_seo_aeo_settings   configure, edit, view
--   crm_seo_aeo_technical  create, edit, view
--   crm_seo_aeo_reports    export, view
--
-- If someone re-granted these in the RBAC admin page after apply, run
-- deploy/sql/seo_ceo_full_access_check.sql first and review.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo_ceo_full_access_rollback.sql

BEGIN;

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
),
last_rollback AS (
  SELECT position_id, max(created_at) AS at
  FROM staff_permission_audit
  WHERE actor_email = 'deploy/sql/seo_ceo_full_access_rollback.sql'
  GROUP BY position_id
),
added_by_script AS (
  SELECT DISTINCT a.position_id, e->>'section_id' AS section_id, e->>'action' AS action
  FROM staff_permission_audit a
  CROSS JOIN LATERAL jsonb_array_elements(a.diff_json->'added') AS e
  LEFT JOIN last_rollback r ON r.position_id = a.position_id
  WHERE a.actor_email = 'deploy/sql/seo_ceo_full_access.sql'
    AND a.created_at > COALESCE(r.at, '-infinity'::timestamptz)
),
removed AS (
  DELETE FROM staff_section_permissions s
  USING added_by_script x, script_grants g, crm_positions p
  WHERE s.position_id = x.position_id
    AND s.section_id = x.section_id
    AND s.action = x.action
    AND g.section_id = x.section_id
    AND g.action = x.action
    AND p.id = x.position_id
    AND (lower(regexp_replace(p.code, '\s+', '', 'g')) = 'ceo' OR left(lower(regexp_replace(p.code, '\s+', '', 'g')), 4) IN ('ceo-', 'ceo_'))
  RETURNING s.position_id, s.section_id, s.action
)
INSERT INTO staff_permission_audit (actor_email, position_id, diff_json)
SELECT 'deploy/sql/seo_ceo_full_access_rollback.sql', r.position_id,
  jsonb_build_object(
    'source', 'deploy/sql/seo_ceo_full_access_rollback.sql',
    'position_id', r.position_id,
    'position_code', p.code,
    'added', '[]'::jsonb,
    'removed', jsonb_agg(jsonb_build_object('section_id', r.section_id, 'action', r.action) ORDER BY r.section_id, r.action)
  )
FROM removed r
JOIN crm_positions p ON p.id = r.position_id
GROUP BY r.position_id, p.code;

COMMIT;
