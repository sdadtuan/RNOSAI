-- S2-4 down. Run the whole file in ONE transaction. Safe to run again.
-- Removes only what s2-4-schema-rls added and puts back the C1 legacy policy of meta_recommendations.
-- Data loss on purpose: meta_entities.parent_* and the tenant_id columns of the creative tables are dropped
-- (tenant_id can be backfilled again from clients by the up file).
-- Not undone: the REVOKE of UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER on meta_policies from rnosai_meta_app.
-- The pilot role never had those rights; widening them again needs an explicit GRANT by the owner.

-- 4. Role-scoped policies (dropped whether or not the role still exists).
DROP POLICY IF EXISTS ptt_meta_app_tenant_meta_ad_account_settings ON meta_ad_account_settings;
DROP POLICY IF EXISTS ptt_meta_app_tenant_meta_entities ON meta_entities;

-- 3. meta_recommendations: back to the C1 policy (2026-12-15-meta-agent-gd2-recommendations.sql).
DROP POLICY IF EXISTS ptt_meta_tenant_meta_recommendations ON meta_recommendations;
CREATE POLICY ptt_meta_tenant_meta_recommendations ON meta_recommendations
    USING (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
            AND (
                COALESCE(current_setting('app.client_id', true), '') = ''
                OR client_id::text = current_setting('app.client_id', true)
            )
        )
    )
    WITH CHECK (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
            AND (
                COALESCE(current_setting('app.client_id', true), '') = ''
                OR client_id::text = current_setting('app.client_id', true)
            )
        )
    );

-- 2. Creative tables: no RLS, no tenant_id (as before S2-4).
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['creative_submissions', 'meta_ad_creative_links']
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format('DROP INDEX IF EXISTS %I', 'idx_' || tbl || '_tenant_client');
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', tbl, 'fk_' || tbl || '_tenant');
    EXECUTE format('ALTER TABLE %I DROP COLUMN IF EXISTS tenant_id', tbl);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS ptt_meta_tenant_from_client();

-- 1. meta_entities parents.
DROP INDEX IF EXISTS idx_meta_entities_tenant_external;
ALTER TABLE meta_entities DROP COLUMN IF EXISTS parent_campaign_id;
ALTER TABLE meta_entities DROP COLUMN IF EXISTS parent_adset_id;

DELETE FROM schema_migrations WHERE version = 's2-4-schema-rls';
