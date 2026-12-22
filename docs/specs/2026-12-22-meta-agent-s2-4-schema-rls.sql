-- S2-4: Chặng 2 schema and RLS batch. Run the whole file in ONE transaction (psql -1 / the test runner); there is
-- no CONCURRENTLY here. Safe to run again: every step is IF [NOT] EXISTS, DROP ... IF EXISTS, or a no-op update.
--
-- 1. meta_entities: parent_adset_id / parent_campaign_id (nullable, written by ptt_meta.entity_sync) and an index on
--    (tenant_id, external_id). experiments.lock_facts reads these first, daily_performance only when they are empty.
-- 2. meta_ad_creative_links, creative_submissions: tenant_id from clients.tenant_id (clients.tenant_id is NOT NULL
--    since B3 and client_id is a NOT NULL FK, so every row gets one), then ENABLE + FORCE RLS with the strict GĐ3
--    policy. Existing INSERTs do not send tenant_id: a BEFORE INSERT / UPDATE trigger fills it from the client and
--    refuses a tenant_id that differs from the client's tenant. The trigger reads clients as the calling role.
-- 3. meta_recommendations: strict GĐ3 policy (always app.tenant_id, no app.meta_tenant_rls switch). The optional
--    app.client_id narrowing of the C1 policy is kept. meta_recommendation_feedback keeps its legacy policy.
-- 4. Role rnosai_meta_app, only when it exists (created by the pilot script, not by a migration):
--    - meta_policies narrowed to SELECT, INSERT (the application only reads and appends; see the PR);
--    - a RESTRICTIVE strict tenant policy for that role on meta_ad_account_settings and meta_entities, so a later
--      GRANT SELECT cannot show another tenant even if a session sets app.meta_tenant_rls = 'off'.
--    No GRANT is made here: granting SELECT on meta_ad_account_settings / meta_entities is the owner's decision.
--
-- Superusers (the ptt role) bypass RLS; the policies bind non-superuser roles and the table owner (FORCE).
-- Requires: B3 tenant migrations (tenants, clients.tenant_id NOT NULL), B10 meta_entities, B12 creative registry,
-- v3 creatives, C1 meta_recommendations, C4 meta_policies, gateway meta_ad_account_settings.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
DECLARE
  needed text;
BEGIN
  FOREACH needed IN ARRAY ARRAY['tenants', 'clients', 'meta_entities', 'meta_ad_creative_links', 'creative_submissions',
                                'meta_recommendations', 'meta_policies', 'meta_ad_account_settings']
  LOOP
    IF to_regclass('public.' || needed) IS NULL THEN
      RAISE EXCEPTION 's2-4-schema-rls needs table % first', needed;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'tenant_id'
                   AND is_nullable = 'NO') THEN
    RAISE EXCEPTION 's2-4-schema-rls needs clients.tenant_id NOT NULL (B3 tenant-notnull) first';
  END IF;
END $$;

-- 1. meta_entities parents ------------------------------------------------------------------------------------------

ALTER TABLE meta_entities ADD COLUMN IF NOT EXISTS parent_adset_id TEXT;
ALTER TABLE meta_entities ADD COLUMN IF NOT EXISTS parent_campaign_id TEXT;
CREATE INDEX IF NOT EXISTS idx_meta_entities_tenant_external ON meta_entities (tenant_id, external_id);

COMMENT ON COLUMN meta_entities.parent_adset_id IS 'S2-4: ad set of an ad entity (NULL for an ad set).';
COMMENT ON COLUMN meta_entities.parent_campaign_id IS 'S2-4: campaign of an ad or ad set entity.';

-- 2. Creative tables: tenant_id, backfill, strict RLS ------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ptt_meta_tenant_from_client() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  client_tenant uuid;
BEGIN
  SELECT c.tenant_id INTO client_tenant FROM public.clients c WHERE c.id = NEW.client_id;
  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := client_tenant;
  ELSIF client_tenant IS NOT NULL AND NEW.tenant_id <> client_tenant THEN
    RAISE EXCEPTION '% row tenant_id does not match the tenant of its client', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  tbl text;
  missing bigint;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['creative_submissions', 'meta_ad_creative_links']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS tenant_id UUID', tbl);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = format('public.%I', tbl)::regclass AND conname = 'fk_' || tbl || '_tenant') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id) REFERENCES tenants (id)',
                     tbl, 'fk_' || tbl || '_tenant');
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
                   'FOR EACH ROW EXECUTE FUNCTION ptt_meta_tenant_from_client()',
                   'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format('UPDATE %I t SET tenant_id = c.tenant_id FROM clients c '
                   'WHERE c.id = t.client_id AND t.tenant_id IS NULL', tbl);
    EXECUTE format('SELECT COUNT(*) FROM %I WHERE tenant_id IS NULL', tbl) INTO missing;
    IF missing > 0 THEN
      RAISE EXCEPTION 's2-4-schema-rls: % row(s) of % have no tenant after the backfill', missing, tbl;
    END IF;
    EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET NOT NULL', tbl);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (tenant_id, client_id)', 'idx_' || tbl || '_tenant_client', tbl);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      || 'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      'ptt_meta_tenant_' || tbl, tbl
    );
  END LOOP;
END $$;

-- 3. meta_recommendations: strict GĐ3 policy, app.client_id narrowing kept ----------------------------------------------

ALTER TABLE meta_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_recommendations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_recommendations ON meta_recommendations;
CREATE POLICY ptt_meta_tenant_meta_recommendations ON meta_recommendations
    USING (
        tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
        AND (
            COALESCE(current_setting('app.client_id', true), '') = ''
            OR client_id::text = current_setting('app.client_id', true)
        )
    )
    WITH CHECK (
        tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
        AND (
            COALESCE(current_setting('app.client_id', true), '') = ''
            OR client_id::text = current_setting('app.client_id', true)
        )
    );

-- 4. Application role rnosai_meta_app (only when it exists) ---------------------------------------------------------

DO $$
DECLARE
  tbl text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rnosai_meta_app') THEN
    RAISE NOTICE 's2-4-schema-rls: role rnosai_meta_app not found, role section skipped';
    RETURN;
  END IF;
  REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON meta_policies FROM rnosai_meta_app;
  FOREACH tbl IN ARRAY ARRAY['meta_ad_account_settings', 'meta_entities']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_app_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS RESTRICTIVE FOR ALL TO rnosai_meta_app '
      || 'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      || 'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      'ptt_meta_app_tenant_' || tbl, tbl
    );
  END LOOP;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('s2-4-schema-rls', 'S2-4 meta_entities parents, creative tables tenant + strict RLS, meta_recommendations strict RLS, rnosai_meta_app narrowing')
ON CONFLICT (version) DO NOTHING;
