-- GĐ4 đợt 4B (W4.4–W4.7): meta_quality_definitions, meta_lead_quality_snapshots,
-- meta_revenue_attribution, daily_performance.leads_qualified.
-- File tự mở transaction. Không GRANT. Không thêm tenant_id/RLS lên crm_leads, crm_contracts, crm_cases.
-- Requires: gd4-4a-crm-attr, crm_contracts, crm_cases, crm_leads.converted_case_id.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'gd4-4a-crm-attr') THEN
    RAISE EXCEPTION 'gd4-4b-cpql-rev needs gd4-4a-crm-attr first';
  END IF;
  IF to_regclass('public.crm_contracts') IS NULL OR to_regclass('public.crm_cases') IS NULL THEN
    RAISE EXCEPTION 'gd4-4b-cpql-rev needs crm_contracts and crm_cases';
  END IF;
  IF to_regclass('public.crm_leads') IS NULL OR to_regclass('public.daily_performance') IS NULL THEN
    RAISE EXCEPTION 'gd4-4b-cpql-rev needs crm_leads and daily_performance';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'crm_leads' AND column_name = 'converted_case_id'
  ) THEN
    RAISE EXCEPTION 'gd4-4b-cpql-rev needs crm_leads.converted_case_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'gd4-4b-cpql-rev') THEN
    IF to_regclass('public.meta_quality_definitions') IS NOT NULL
       OR to_regclass('public.meta_lead_quality_snapshots') IS NOT NULL
       OR to_regclass('public.meta_revenue_attribution') IS NOT NULL THEN
      RAISE EXCEPTION 'gd4-4b-cpql-rev: 4B tables already exist without this migration';
    END IF;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS meta_quality_definitions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    client_id        UUID NULL,
    min_lead_score   INTEGER NOT NULL DEFAULT 80 CHECK (min_lead_score >= 0 AND min_lead_score <= 100),
    score_source     TEXT NOT NULL DEFAULT 'crm_leads.lead_score',
    maturity_days    INTEGER NOT NULL DEFAULT 7 CHECK (maturity_days > 0),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_quality_definitions_tenant_client
  ON meta_quality_definitions (tenant_id, client_id)
  WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_quality_definitions_tenant_default
  ON meta_quality_definitions (tenant_id)
  WHERE client_id IS NULL;

CREATE TABLE IF NOT EXISTS meta_lead_quality_snapshots (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants (id),
    client_id             UUID NOT NULL,
    lead_id               BIGINT NOT NULL,
    lead_created_at       TIMESTAMPTZ,
    lead_score            NUMERIC NULL,
    score_missing         BOOLEAN NOT NULL DEFAULT FALSE,
    min_lead_score_used   INTEGER NOT NULL,
    maturity_days_used    INTEGER NOT NULL,
    is_qualified          BOOLEAN NOT NULL,
    captured_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, lead_id)
);

CREATE INDEX IF NOT EXISTS idx_meta_lead_quality_snapshots_tenant_client_created
  ON meta_lead_quality_snapshots (tenant_id, client_id, lead_created_at);

CREATE TABLE IF NOT EXISTS meta_revenue_attribution (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               UUID NOT NULL REFERENCES tenants (id),
    client_id               UUID NOT NULL,
    lead_id                 BIGINT NOT NULL,
    source_type             TEXT NOT NULL CHECK (source_type IN ('contract', 'case', 'lead_meta', 'none')),
    source_id               BIGINT NULL,
    amount_vnd              NUMERIC(18, 2) NOT NULL DEFAULT 0,
    revenue_date            DATE,
    lead_created_at         TIMESTAMPTZ,
    campaign_id             VARCHAR(128),
    adset_id                VARCHAR(128),
    ad_id                   VARCHAR(128),
    match_level             TEXT,
    status                  TEXT NOT NULL CHECK (status IN ('counted', 'unmatched_ad', 'missing_value', 'no_revenue', 'frozen')),
    reason                  TEXT,
    lead_age_days_at_sync   INTEGER,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_revenue_attribution_lead_source
  ON meta_revenue_attribution (tenant_id, lead_id, source_type, (COALESCE(source_id, 0)));
CREATE INDEX IF NOT EXISTS idx_meta_revenue_attribution_tenant_client_date
  ON meta_revenue_attribution (tenant_id, client_id, revenue_date);

ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS leads_qualified INTEGER NULL;

CREATE OR REPLACE FUNCTION ptt_meta_gd4_4b_tenant_from_client() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  client_tenant uuid;
BEGIN
  IF NEW.client_id IS NULL THEN
    IF NEW.tenant_id IS NULL THEN
      RAISE EXCEPTION 'gd4-4b row: tenant_id is required'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT c.tenant_id INTO client_tenant FROM public.clients c WHERE c.id = NEW.client_id;
  IF client_tenant IS NULL THEN
    RAISE EXCEPTION 'gd4-4b row: client % is not visible or has no tenant', NEW.client_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := client_tenant;
  ELSIF NEW.tenant_id <> client_tenant THEN
    RAISE EXCEPTION 'gd4-4b row tenant_id does not match the tenant of its client'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE meta_quality_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_quality_definitions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_quality_definitions_tenant ON meta_quality_definitions;
CREATE POLICY ptt_meta_quality_definitions_tenant ON meta_quality_definitions
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));
DROP TRIGGER IF EXISTS trg_meta_quality_definitions_tenant_from_client ON meta_quality_definitions;
CREATE TRIGGER trg_meta_quality_definitions_tenant_from_client
  BEFORE INSERT OR UPDATE OF client_id, tenant_id ON meta_quality_definitions
  FOR EACH ROW EXECUTE FUNCTION ptt_meta_gd4_4b_tenant_from_client();

ALTER TABLE meta_lead_quality_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_quality_snapshots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_lead_quality_snapshots_tenant ON meta_lead_quality_snapshots;
CREATE POLICY ptt_meta_lead_quality_snapshots_tenant ON meta_lead_quality_snapshots
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));
DROP TRIGGER IF EXISTS trg_meta_lead_quality_snapshots_tenant_from_client ON meta_lead_quality_snapshots;
CREATE TRIGGER trg_meta_lead_quality_snapshots_tenant_from_client
  BEFORE INSERT OR UPDATE OF client_id, tenant_id ON meta_lead_quality_snapshots
  FOR EACH ROW EXECUTE FUNCTION ptt_meta_gd4_4b_tenant_from_client();

ALTER TABLE meta_revenue_attribution ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_revenue_attribution FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_revenue_attribution_tenant ON meta_revenue_attribution;
CREATE POLICY ptt_meta_revenue_attribution_tenant ON meta_revenue_attribution
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));
DROP TRIGGER IF EXISTS trg_meta_revenue_attribution_tenant_from_client ON meta_revenue_attribution;
CREATE TRIGGER trg_meta_revenue_attribution_tenant_from_client
  BEFORE INSERT OR UPDATE OF client_id, tenant_id ON meta_revenue_attribution
  FOR EACH ROW EXECUTE FUNCTION ptt_meta_gd4_4b_tenant_from_client();

-- Lead calendar date uses the matched ad-account timezone, then tenant timezone
-- if that column exists, then Asia/Ho_Chi_Minh. IANA names are copied once from
-- pg_timezone_names; later lookups hit this table, not information_schema.
CREATE TABLE IF NOT EXISTS public.ptt_meta_iana_timezones (
    name text PRIMARY KEY
);
INSERT INTO public.ptt_meta_iana_timezones (name)
SELECT name FROM pg_timezone_names
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.ptt_meta_lead_tz_caps (
    id boolean PRIMARY KEY DEFAULT TRUE CHECK (id),
    has_account_timezone boolean NOT NULL,
    has_tenant_timezone boolean NOT NULL,
    has_hub_map boolean NOT NULL DEFAULT FALSE,
    has_channel_accounts boolean NOT NULL DEFAULT FALSE
);
ALTER TABLE public.ptt_meta_lead_tz_caps
    ADD COLUMN IF NOT EXISTS has_hub_map boolean NOT NULL DEFAULT FALSE;
ALTER TABLE public.ptt_meta_lead_tz_caps
    ADD COLUMN IF NOT EXISTS has_channel_accounts boolean NOT NULL DEFAULT FALSE;
INSERT INTO public.ptt_meta_lead_tz_caps (
    id, has_account_timezone, has_tenant_timezone, has_hub_map, has_channel_accounts
)
VALUES (
    TRUE,
    EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'client_channel_accounts'
           AND column_name = 'timezone_name'
    ),
    EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'tenants'
           AND column_name = 'timezone'
    ),
    to_regclass('public.hub_campaign_map') IS NOT NULL,
    to_regclass('public.client_channel_accounts') IS NOT NULL
)
ON CONFLICT (id) DO UPDATE
  SET has_account_timezone = EXCLUDED.has_account_timezone,
      has_tenant_timezone = EXCLUDED.has_tenant_timezone,
      has_hub_map = EXCLUDED.has_hub_map,
      has_channel_accounts = EXCLUDED.has_channel_accounts;

CREATE OR REPLACE FUNCTION public.ptt_meta_iana_timezone(raw text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT t.name
    FROM public.ptt_meta_iana_timezones t
   WHERE raw IS NOT NULL
     AND BTRIM(raw) <> ''
     AND t.name = BTRIM(raw);
$$;

CREATE OR REPLACE FUNCTION public.ptt_meta_lead_timezone(
  p_tenant uuid,
  p_client uuid,
  p_campaign text DEFAULT NULL,
  p_account text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  zone text;
  account_ext text;
  caps public.ptt_meta_lead_tz_caps%ROWTYPE;
BEGIN
  SELECT * INTO caps FROM public.ptt_meta_lead_tz_caps WHERE id IS TRUE;
  account_ext := NULLIF(BTRIM(COALESCE(p_account, '')), '');

  IF account_ext IS NULL
     AND p_client IS NOT NULL
     AND NULLIF(BTRIM(COALESCE(p_campaign, '')), '') IS NOT NULL
     AND COALESCE(caps.has_hub_map, FALSE) THEN
    SELECT NULLIF(BTRIM(h.external_account_id), '')
      INTO account_ext
      FROM hub_campaign_map h
     WHERE h.client_id = p_client
       AND h.channel = 'meta'
       AND h.external_campaign_id = BTRIM(p_campaign)
       AND COALESCE(h.active, TRUE) IS TRUE
     LIMIT 1;
  END IF;

  IF p_client IS NOT NULL
     AND account_ext IS NOT NULL
     AND COALESCE(caps.has_account_timezone, FALSE)
     AND COALESCE(caps.has_channel_accounts, FALSE) THEN
    SELECT public.ptt_meta_iana_timezone(a.timezone_name)
      INTO zone
      FROM client_channel_accounts a
     WHERE a.client_id = p_client
       AND a.channel = 'meta'
       AND (
         a.external_account_id = account_ext
         OR REPLACE(a.external_account_id, 'act_', '') = REPLACE(account_ext, 'act_', '')
       )
     ORDER BY a.updated_at DESC NULLS LAST
     LIMIT 1;
    zone := public.ptt_meta_iana_timezone(zone);
    IF zone IS NOT NULL THEN
      RETURN zone;
    END IF;
  END IF;

  IF p_client IS NOT NULL
     AND COALESCE(caps.has_account_timezone, FALSE)
     AND COALESCE(caps.has_channel_accounts, FALSE) THEN
    SELECT public.ptt_meta_iana_timezone(a.timezone_name)
      INTO zone
      FROM client_channel_accounts a
     WHERE a.client_id = p_client
       AND a.channel = 'meta'
       AND public.ptt_meta_iana_timezone(a.timezone_name) IS NOT NULL
     ORDER BY a.updated_at DESC NULLS LAST
     LIMIT 1;
    zone := public.ptt_meta_iana_timezone(zone);
    IF zone IS NOT NULL THEN
      RETURN zone;
    END IF;
  END IF;

  IF p_tenant IS NOT NULL AND COALESCE(caps.has_tenant_timezone, FALSE) THEN
    EXECUTE 'SELECT public.ptt_meta_iana_timezone(timezone) FROM public.tenants WHERE id = $1'
      INTO zone USING p_tenant;
    IF zone IS NOT NULL THEN
      RETURN zone;
    END IF;
  END IF;

  RETURN 'Asia/Ho_Chi_Minh';
END;
$$;

-- Portal JWT has client_id only. clients is RLS-protected, so tenant lookup
-- uses this narrow SECURITY DEFINER helper, then Nest re-checks inside the tenant.
CREATE OR REPLACE FUNCTION public.ptt_meta_portal_client_tenant(p_client uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT tenant_id FROM public.clients WHERE id = p_client;
$$;

-- EXECUTE stays with PUBLIC: Nest looks up tenant before app.tenant_id is set.
-- The function returns only tenant_id for one client id.

INSERT INTO schema_migrations (version, description)
VALUES ('gd4-4b-cpql-rev', 'GĐ4 4B: quality definitions, lead quality snapshots, revenue attribution, leads_qualified')
ON CONFLICT (version) DO NOTHING;

COMMIT;
