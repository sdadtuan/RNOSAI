-- Phase 1 — Triển Khai Flow B/C/D foundation (idempotent, LOCAL)
-- standard_monthly_hours=198 for staff capacity / real hourly cost (NOT quote library 140h).

CREATE TABLE IF NOT EXISTS crm_impl_config (
  id INT PRIMARY KEY DEFAULT 1,
  standard_monthly_hours NUMERIC(8, 2) NOT NULL DEFAULT 198,
  updated_at TIMESTAMPTZ,
  updated_by TEXT,
  CONSTRAINT crm_impl_config_singleton CHECK (id = 1)
);

INSERT INTO crm_impl_config (id, standard_monthly_hours, updated_at)
VALUES (1, 198, NOW())
ON CONFLICT (id) DO NOTHING;

ALTER TABLE crm_staff ADD COLUMN IF NOT EXISTS can_receive_project BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE crm_staff ADD COLUMN IF NOT EXISTS quote_role_id VARCHAR(64);
ALTER TABLE crm_staff ADD COLUMN IF NOT EXISTS monthly_salary_vnd BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'crm_staff_quote_role_id_fkey'
  ) THEN
    ALTER TABLE crm_staff
      ADD CONSTRAINT crm_staff_quote_role_id_fkey
      FOREIGN KEY (quote_role_id) REFERENCES crm_quote_roles (role_id);
  END IF;
END $$;

UPDATE crm_staff s
   SET quote_role_id = r.role_id
  FROM crm_positions p
  JOIN crm_quote_roles r
    ON upper(replace(replace(p.code, ' ', ''), '_', '-'))
     = upper(replace(replace(r.position_code, ' ', ''), '_', '-'))
 WHERE s.position_id = p.id
   AND s.quote_role_id IS NULL
   AND r.position_code IS NOT NULL
   AND trim(r.position_code) <> '';

CREATE TABLE IF NOT EXISTS crm_impl_projects (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL UNIQUE,
  contract_id BIGINT,
  status TEXT NOT NULL DEFAULT 'CHO_TRIEN_KHAI',
  marketing_leader_id BIGINT REFERENCES crm_staff (id),
  assigned_at TIMESTAMPTZ,
  plan_sla_due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS crm_impl_projects_status_idx ON crm_impl_projects (status);