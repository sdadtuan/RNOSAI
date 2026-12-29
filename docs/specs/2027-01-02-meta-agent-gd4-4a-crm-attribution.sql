-- GĐ4 đợt 4A (W4.1–W4.3): conversion_value_platform, UTM/ID trên crm_leads, meta_lead_attribution.
-- File tự mở transaction. Không GRANT. Không thêm tenant_id/RLS lên crm_leads.
-- Requires: c18-utm, tenants, clients.tenant_id, crm_leads, daily_performance.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'c18-utm') THEN
    RAISE EXCEPTION 'gd4-4a-crm-attr needs c18-utm first';
  END IF;
  IF to_regclass('public.tenants') IS NULL OR to_regclass('public.clients') IS NULL THEN
    RAISE EXCEPTION 'gd4-4a-crm-attr needs tenants and clients';
  END IF;
  IF to_regclass('public.crm_leads') IS NULL OR to_regclass('public.daily_performance') IS NULL THEN
    RAISE EXCEPTION 'gd4-4a-crm-attr needs crm_leads and daily_performance';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'tenant_id'
  ) THEN
    RAISE EXCEPTION 'gd4-4a-crm-attr needs clients.tenant_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'gd4-4a-crm-attr') THEN
    IF to_regclass('public.meta_lead_attribution') IS NOT NULL THEN
      RAISE EXCEPTION 'gd4-4a-crm-attr: table meta_lead_attribution already exists without this migration';
    END IF;
  END IF;
END $$;

ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS conversion_value_platform NUMERIC(18, 2);
ALTER TABLE daily_performance ADD COLUMN IF NOT EXISTS conversions_platform NUMERIC(18, 4);

UPDATE daily_performance
   SET conversion_value_platform = conversion_value
 WHERE channel = 'meta'
   AND conversion_value_platform IS NULL;

UPDATE daily_performance
   SET conversions_platform = conversions
 WHERE channel = 'meta'
   AND conversions_platform IS NULL;

ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS fbclid TEXT;
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS meta_campaign_id VARCHAR(128);
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS meta_adset_id VARCHAR(128);
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS meta_ad_id VARCHAR(128);
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS meta_leadgen_id VARCHAR(128);
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS utm_captured_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS meta_lead_attribution (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID NOT NULL REFERENCES tenants (id),
    client_id         UUID NOT NULL,
    lead_id           BIGINT NOT NULL,
    lead_source       TEXT,
    lead_created_at   TIMESTAMPTZ,
    campaign_id       VARCHAR(128),
    adset_id          VARCHAR(128),
    ad_id             VARCHAR(128),
    match_method      TEXT NOT NULL
                      CHECK (match_method IN ('lead_ads_id', 'utm_id', 'utm_name', 'manual', 'unmatched')),
    match_level       TEXT CHECK (match_level IS NULL OR match_level IN ('ad', 'adset', 'campaign')),
    confidence        NUMERIC(4, 3),
    unmatched_reason  TEXT,
    matched_at        TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, lead_id)
);

CREATE INDEX IF NOT EXISTS idx_meta_lead_attribution_tenant_client_created
  ON meta_lead_attribution (tenant_id, client_id, lead_created_at);
CREATE INDEX IF NOT EXISTS idx_meta_lead_attribution_tenant_ad
  ON meta_lead_attribution (tenant_id, ad_id);

CREATE OR REPLACE FUNCTION ptt_meta_lead_attr_tenant_from_client() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  client_tenant uuid;
BEGIN
  SELECT c.tenant_id INTO client_tenant FROM public.clients c WHERE c.id = NEW.client_id;
  IF client_tenant IS NULL THEN
    RAISE EXCEPTION 'meta_lead_attribution row: client % is not visible or has no tenant', NEW.client_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := client_tenant;
  ELSIF NEW.tenant_id <> client_tenant THEN
    RAISE EXCEPTION 'meta_lead_attribution row tenant_id does not match the tenant of its client'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE meta_lead_attribution ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_attribution FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_lead_attribution_tenant ON meta_lead_attribution;
CREATE POLICY ptt_meta_lead_attribution_tenant ON meta_lead_attribution
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));

DROP TRIGGER IF EXISTS trg_meta_lead_attribution_tenant_from_client ON meta_lead_attribution;
CREATE TRIGGER trg_meta_lead_attribution_tenant_from_client
  BEFORE INSERT OR UPDATE OF client_id, tenant_id ON meta_lead_attribution
  FOR EACH ROW EXECUTE FUNCTION ptt_meta_lead_attr_tenant_from_client();

-- Lead calendar date uses the matched ad-account timezone, then tenant timezone
-- if that column exists, then Asia/Ho_Chi_Minh. Unknown IANA names fall through.
CREATE OR REPLACE FUNCTION public.ptt_meta_iana_timezone(raw text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN raw IS NULL OR BTRIM(raw) = '' THEN NULL
    WHEN EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = BTRIM(raw)) THEN BTRIM(raw)
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION public.ptt_meta_lead_timezone(
  p_tenant uuid,
  p_client uuid,
  p_campaign text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  zone text;
  account_ext text;
BEGIN
  IF p_client IS NOT NULL
     AND NULLIF(BTRIM(COALESCE(p_campaign, '')), '') IS NOT NULL
     AND to_regclass('public.hub_campaign_map') IS NOT NULL
     AND to_regclass('public.client_channel_accounts') IS NOT NULL THEN
    SELECT NULLIF(BTRIM(h.external_account_id), '')
      INTO account_ext
      FROM hub_campaign_map h
     WHERE h.client_id = p_client
       AND h.channel = 'meta'
       AND h.external_campaign_id = BTRIM(p_campaign)
       AND COALESCE(h.active, TRUE) IS TRUE
     LIMIT 1;
    IF account_ext IS NOT NULL THEN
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
      IF zone IS NOT NULL THEN
        RETURN zone;
      END IF;
    END IF;
  END IF;

  IF p_client IS NOT NULL
     AND to_regclass('public.client_channel_accounts') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'client_channel_accounts'
          AND column_name = 'timezone_name'
     ) THEN
    SELECT public.ptt_meta_iana_timezone(a.timezone_name)
      INTO zone
      FROM client_channel_accounts a
     WHERE a.client_id = p_client
       AND a.channel = 'meta'
       AND public.ptt_meta_iana_timezone(a.timezone_name) IS NOT NULL
     ORDER BY a.updated_at DESC NULLS LAST
     LIMIT 1;
    IF zone IS NOT NULL THEN
      RETURN zone;
    END IF;
  END IF;

  IF p_tenant IS NOT NULL AND EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'tenants' AND column_name = 'timezone'
  ) THEN
    EXECUTE 'SELECT public.ptt_meta_iana_timezone(timezone) FROM public.tenants WHERE id = $1'
      INTO zone USING p_tenant;
    IF zone IS NOT NULL THEN
      RETURN zone;
    END IF;
  END IF;

  RETURN 'Asia/Ho_Chi_Minh';
END;
$$;

INSERT INTO schema_migrations (version, description)
VALUES ('gd4-4a-crm-attr', 'GĐ4 4A: platform conversion columns, crm_leads UTM/IDs, meta_lead_attribution')
ON CONFLICT (version) DO NOTHING;

COMMIT;
