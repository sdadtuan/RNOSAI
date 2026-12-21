-- t475 — Sample staff for quote roles with zero active coverage (idempotent, LOCAL)
-- Source: CRM quote library roles (19) + applied_hourly from Excel QA124

BEGIN;

-- ---------------------------------------------------------------------------
-- 1) Optional positions (code = role_id) — never touch SUPER-ADMIN/CEO/GDKD/AE/MKL/ACM/TDM
-- ---------------------------------------------------------------------------
INSERT INTO crm_positions (code, name, active, description)
SELECT r.role_id,
       r.name,
       TRUE,
       'Vị trí thư viện dịch vụ — dữ liệu mẫu'
  FROM crm_quote_roles r
 WHERE r.role_id <> 'CEO'
   AND NOT EXISTS (
         SELECT 1
           FROM crm_positions p
          WHERE upper(btrim(p.code)) = upper(btrim(r.role_id))
       );

-- ---------------------------------------------------------------------------
-- 2) Map existing staff (conservative) — never GDKD / Super Admin / sales director titles
-- ---------------------------------------------------------------------------
WITH cfg AS (
  SELECT standard_monthly_hours::numeric AS h FROM crm_impl_config WHERE id = 1
),
blocked AS (
  SELECT s.id
    FROM crm_staff s
    LEFT JOIN crm_positions p ON p.id = s.position_id
   WHERE upper(btrim(COALESCE(p.code, ''))) IN ('SUPER-ADMIN', 'GDKD', 'TDM')
      OR upper(btrim(COALESCE(s.job_title, ''))) IN ('SUPER-ADMIN', 'GDKD', 'SUPER ADMIN')
      OR lower(btrim(COALESCE(s.job_title, ''))) LIKE '%giám đốc kinh doanh%'
      OR lower(btrim(COALESCE(s.job_title, ''))) LIKE '%giam doc kinh doanh%'
),
role_map AS (
  SELECT * FROM (VALUES
    ('ADS', ARRAY['ADS', 'PERFORMANCE ADS SPECIALIST', 'PERFORMANCE ADS']),
    ('AIE', ARRAY['AIE', 'AI ENGINEER']),
    ('AM',  ARRAY['AM', 'ACM', 'ACCOUNT MANAGER']),
    ('AUTO', ARRAY['AUTO', 'MARKETING AUTOMATION SPECIALIST', 'MARKETING AUTOMATION']),
    ('BA',  ARRAY['BA', 'BUSINESS ANALYST']),
    ('BI',  ARRAY['BI', 'DATA ANALYST / BI SPECIALIST', 'DATA ANALYST', 'BI SPECIALIST']),
    ('CC',  ARRAY['CC', 'CONTENT CREATOR']),
    ('CRM', ARRAY['CRM', 'CRM SPECIALIST']),
    ('EM',  ARRAY['EM', 'EMAIL MARKETING SPECIALIST', 'EMAIL MARKETING']),
    ('GD',  ARRAY['GD', 'GRAPHIC DESIGNER']),
    ('MKE', ARRAY['MKE', 'MARKETING EXECUTIVE']),
    ('SEO', ARRAY['SEO', 'SEO/AEO SPECIALIST', 'SEO AEO']),
    ('TM',  ARRAY['TM', 'TRADE MARKETING SPECIALIST', 'TRADE MARKETING']),
    ('VE',  ARRAY['VE', 'VIDEO EDITOR']),
    ('WEB', ARRAY['WEB', 'WEB DEVELOPER']),
    ('ZOA', ARRAY['ZOA', 'ZALO OA SPECIALIST', 'ZALO OA'])
  ) AS t(role_id, tokens)
),
candidates AS (
  SELECT DISTINCT ON (s.id)
         s.id AS staff_id,
         m.role_id
    FROM crm_staff s
    LEFT JOIN crm_positions p ON p.id = s.position_id
    JOIN role_map m ON TRUE
    JOIN crm_quote_roles r ON r.role_id = m.role_id
   WHERE s.active IS TRUE
     AND s.quote_role_id IS NULL
     AND s.id NOT IN (SELECT id FROM blocked)
     AND (
       upper(btrim(COALESCE(p.code, ''))) = ANY (SELECT upper(btrim(x)) FROM unnest(m.tokens) x)
       OR upper(btrim(COALESCE(s.job_title, ''))) = ANY (SELECT upper(btrim(x)) FROM unnest(m.tokens) x)
       OR upper(btrim(COALESCE(s.job_title, ''))) = upper(btrim(r.name))
     )
   ORDER BY s.id, m.role_id
)
UPDATE crm_staff s
   SET quote_role_id = c.role_id,
       monthly_salary_vnd = COALESCE(
         s.monthly_salary_vnd,
         (SELECT (qr.applied_hourly::numeric * cfg.h)::bigint
            FROM crm_quote_roles qr, cfg
           WHERE qr.role_id = c.role_id
             AND qr.applied_hourly IS NOT NULL)
       ),
       notes = CASE
         WHEN btrim(COALESCE(s.notes, '')) = '' THEN 'Dữ liệu mẫu — gán vai trò từ thư viện'
         WHEN s.notes NOT LIKE '%Dữ liệu mẫu%' THEN s.notes || E'\nDữ liệu mẫu — gán vai trò từ thư viện'
         ELSE s.notes
       END,
       can_receive_project = CASE WHEN c.role_id = 'MKL' THEN TRUE ELSE s.can_receive_project END,
       updated_at = NOW()
  FROM candidates c
 WHERE s.id = c.staff_id;

-- ---------------------------------------------------------------------------
-- 3) One sample staff per role still with zero active staff
-- ---------------------------------------------------------------------------
WITH cfg AS (
  SELECT standard_monthly_hours::numeric AS h FROM crm_impl_config WHERE id = 1
),
samples AS (
  SELECT * FROM (VALUES
    ('ADS', 'Nguyễn Minh Đức (mẫu)', 'specialist'),
    ('AIE', 'Trần Quốc Bảo (mẫu)', 'specialist'),
    ('AUTO', 'Lê Thị Hương (mẫu)', 'specialist'),
    ('BA', 'Phạm Văn Nam (mẫu)', 'specialist'),
    ('BI', 'Hoàng Thị Lan (mẫu)', 'specialist'),
    ('CC', 'Vũ Minh Châu (mẫu)', 'specialist'),
    ('CRM', 'Đỗ Quang Huy (mẫu)', 'specialist'),
    ('EM', 'Bùi Thị Mai (mẫu)', 'specialist'),
    ('GD', 'Phạm Quốc Huy (mẫu)', 'specialist'),
    ('MKE', 'Ngô Thành Đạt (mẫu)', 'specialist'),
    ('SEO', 'Trịnh Minh Tuấn (mẫu)', 'specialist'),
    ('TM', 'Lý Thị Hạnh (mẫu)', 'specialist'),
    ('VE', 'Cao Minh Khôi (mẫu)', 'specialist'),
    ('WEB', 'Đinh Quốc Vinh (mẫu)', 'specialist'),
    ('ZOA', 'Mai Thị Linh (mẫu)', 'specialist')
  ) AS t(role_id, staff_name, job_fn)
)
INSERT INTO crm_staff (
  name, phone, email, job_title, department, internal_code, active, notes,
  sort_order, can_receive_leads, position_id, job_function_primary, employment_type,
  can_receive_solution, can_receive_project, quote_role_id, monthly_salary_vnd
)
SELECT smp.staff_name,
       '',
       'mau.' || lower(smp.role_id) || '@sample.invalid',
       qr.name,
       'Marketing',
       'SAMPLE-' || smp.role_id,
       TRUE,
       'Dữ liệu mẫu — nhân sự mẫu cho vai trò thư viện dịch vụ ' || qr.name || '.',
       9000,
       FALSE,
       pos.id,
       smp.job_fn,
       'full_time',
       FALSE,
       (smp.role_id = 'MKL'),
       smp.role_id,
       CASE
         WHEN qr.applied_hourly IS NULL THEN NULL
         ELSE (qr.applied_hourly::numeric * cfg.h)::bigint
       END
  FROM samples smp
  JOIN crm_quote_roles qr ON qr.role_id = smp.role_id
  CROSS JOIN cfg
  LEFT JOIN crm_positions pos ON upper(btrim(pos.code)) = upper(btrim(smp.role_id)) AND pos.active IS TRUE
 WHERE NOT EXISTS (
         SELECT 1 FROM crm_staff s
          WHERE s.active IS TRUE AND s.quote_role_id = smp.role_id
       )
   AND NOT EXISTS (
         SELECT 1 FROM crm_staff s
          WHERE upper(btrim(s.internal_code)) = upper('SAMPLE-' || smp.role_id)
       );

COMMIT;

INSERT INTO schema_migrations (version, description) VALUES
  ('2026-11-23-sample-staff-roles', 'Sample CRM staff for quote library roles (t475)')
ON CONFLICT (version) DO NOTHING;