-- Full SEO / AEO section grants for CEO positions (code ceo, ceo-*, ceo_*; same match as the API
-- isCeoAutomationPosition: whitespace removed, lower case; admin / super-admin are not included).
-- Additive only: ON CONFLICT DO NOTHING, no DELETE, no automation_workflows grant.
-- Same SEO set as MKL in scripts/data/rnosai_handover_rbac_grants.json.
--
-- Each inserted row is listed in staff_permission_audit (actor_email below, diff_json in the
-- Nest admin format), so deploy/sql/seo_ceo_full_access_rollback.sql removes only those rows.
--
-- Check first and after: deploy/sql/seo_ceo_full_access_check.sql
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/seo_ceo_full_access.sql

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
inserted AS (
  INSERT INTO staff_section_permissions (position_id, section_id, action)
  SELECT p.id, g.section_id, g.action
  FROM crm_positions p
  CROSS JOIN script_grants g
  WHERE (lower(regexp_replace(p.code, '\s+', '', 'g')) = 'ceo' OR left(lower(regexp_replace(p.code, '\s+', '', 'g')), 4) IN ('ceo-', 'ceo_')) AND p.active
  ON CONFLICT (position_id, section_id, action) DO NOTHING
  RETURNING position_id, section_id, action
)
INSERT INTO staff_permission_audit (actor_email, position_id, diff_json)
SELECT 'deploy/sql/seo_ceo_full_access.sql', i.position_id,
  jsonb_build_object(
    'source', 'deploy/sql/seo_ceo_full_access.sql',
    'position_id', i.position_id,
    'position_code', p.code,
    'added', jsonb_agg(jsonb_build_object('section_id', i.section_id, 'action', i.action) ORDER BY i.section_id, i.action),
    'removed', '[]'::jsonb
  )
FROM inserted i
JOIN crm_positions p ON p.id = i.position_id
GROUP BY i.position_id, p.code;

COMMIT;
