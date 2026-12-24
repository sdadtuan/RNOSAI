-- Content Agent E5 (TC.3): asset candidates, generation jobs, prompts and reviews.
-- Run the whole file in ONE transaction (psql -1 / the test runner). Safe to run again.
-- Adds columns and tables only. Does not assign anyone.
-- Requires: content-e4-compliance (E4).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e4-compliance') THEN
    RAISE EXCEPTION 'content-e5-assets needs content-e4-compliance (E4) first';
  END IF;
END $$;

ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES clients (id);
ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS selected BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS source_asset_id UUID;
ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS width INTEGER;
ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS height INTEGER;
ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS content_sha256 TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_assets_source_fk'
  ) THEN
    ALTER TABLE content_assets
      ADD CONSTRAINT content_assets_source_fk
      FOREIGN KEY (tenant_id, source_asset_id) REFERENCES content_assets (tenant_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_content_assets_client ON content_assets (tenant_id, client_id);

CREATE OR REPLACE FUNCTION ptt_content_asset_client_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  item_client uuid;
  source_client uuid;
  source_tenant uuid;
BEGIN
  IF NEW.client_id IS NOT NULL THEN
    PERFORM 1 FROM public.clients c WHERE c.id = NEW.client_id AND c.tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'content_assets row: client % is not visible or not in this tenant', NEW.client_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.content_item_id IS NOT NULL AND NEW.client_id IS NOT NULL THEN
    SELECT i.client_id INTO item_client FROM content_items i
      WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.content_item_id;
    IF item_client IS NULL OR item_client <> NEW.client_id THEN
      RAISE EXCEPTION 'content_assets client_id must match the content item client'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.source_asset_id IS NOT NULL THEN
    SELECT a.tenant_id, a.client_id INTO source_tenant, source_client
      FROM content_assets a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.source_asset_id;
    IF source_tenant IS NULL OR source_client IS DISTINCT FROM NEW.client_id THEN
      RAISE EXCEPTION 'content_assets source_asset_id must be the same tenant and client'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_content_assets_client_guard ON content_assets;
CREATE TRIGGER trg_content_assets_client_guard
  BEFORE INSERT OR UPDATE OF client_id, tenant_id, content_item_id, source_asset_id
  ON content_assets
  FOR EACH ROW EXECUTE FUNCTION ptt_content_asset_client_guard();

CREATE TABLE IF NOT EXISTS asset_generation_jobs (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID NOT NULL REFERENCES tenants (id),
    client_id         UUID NOT NULL REFERENCES clients (id),
    content_item_id   UUID NOT NULL,
    variant_id        UUID,
    job_kind          TEXT NOT NULL CHECK (job_kind IN ('still_image', 'image_edit', 'short_video', 'text_overlay')),
    provider_profile  TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN (
                        'queued', 'leased', 'submitted', 'succeeded', 'failed', 'failed_unknown', 'blocked')),
    idempotency_key   TEXT NOT NULL,
    lease_until       TIMESTAMPTZ,
    vendor_job_id     TEXT,
    reserved_cost     NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (reserved_cost >= 0),
    error_code        TEXT,
    created_by        TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    submitted_at      TIMESTAMPTZ,
    reserved_at       TIMESTAMPTZ,
    seed              BIGINT,
    workflow_hash     TEXT,
    model_or_workflow TEXT,
    input_assets      JSONB NOT NULL DEFAULT '[]'::jsonb,
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, client_id, idempotency_key),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id),
    FOREIGN KEY (tenant_id, variant_id) REFERENCES content_variants (tenant_id, id)
);
ALTER TABLE asset_generation_jobs ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
ALTER TABLE asset_generation_jobs ADD COLUMN IF NOT EXISTS reserved_at TIMESTAMPTZ;
ALTER TABLE asset_generation_jobs ADD COLUMN IF NOT EXISTS seed BIGINT;
ALTER TABLE asset_generation_jobs ADD COLUMN IF NOT EXISTS workflow_hash TEXT;
ALTER TABLE asset_generation_jobs ADD COLUMN IF NOT EXISTS model_or_workflow TEXT;
ALTER TABLE asset_generation_jobs ADD COLUMN IF NOT EXISTS input_assets JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
DECLARE
  cname text;
BEGIN
  SELECT c.conname INTO cname
    FROM pg_constraint c
   WHERE c.conrelid = 'public.asset_generation_jobs'::regclass
     AND c.contype = 'u'
     AND pg_get_constraintdef(c.oid) = 'UNIQUE (tenant_id, idempotency_key)';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE asset_generation_jobs DROP CONSTRAINT %I', cname);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid = 'public.asset_generation_jobs'::regclass
       AND c.contype = 'u'
       AND pg_get_constraintdef(c.oid) = 'UNIQUE (tenant_id, client_id, idempotency_key)'
  ) THEN
    ALTER TABLE asset_generation_jobs
      ADD CONSTRAINT asset_generation_jobs_client_idempotency_key
      UNIQUE (tenant_id, client_id, idempotency_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_asset_generation_jobs_tenant
  ON asset_generation_jobs (tenant_id, status, created_at);

CREATE TABLE IF NOT EXISTS asset_prompts (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID NOT NULL REFERENCES tenants (id),
    client_id         UUID NOT NULL REFERENCES clients (id),
    job_id            UUID NOT NULL,
    asset_id          UUID,
    prompt            TEXT,
    negative_prompt   TEXT,
    prompt_hash       TEXT NOT NULL,
    negative_prompt_hash TEXT,
    expires_at        TIMESTAMPTZ NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES asset_generation_jobs (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, asset_id) REFERENCES content_assets (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_asset_prompts_tenant ON asset_prompts (tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS asset_reviews (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID NOT NULL REFERENCES tenants (id),
    client_id         UUID NOT NULL REFERENCES clients (id),
    asset_id          UUID NOT NULL,
    content_sha256    TEXT NOT NULL,
    reviewed_by       TEXT NOT NULL,
    reviewed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    hands_face_ok     BOOLEAN NOT NULL,
    text_ok           BOOLEAN NOT NULL,
    logo_ok           BOOLEAN NOT NULL,
    figures_ok        BOOLEAN NOT NULL,
    identifiable_real_person BOOLEAN NOT NULL,
    passed            BOOLEAN NOT NULL,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES content_assets (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_asset_reviews_tenant ON asset_reviews (tenant_id, asset_id, reviewed_at DESC);

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['asset_generation_jobs', 'asset_prompts', 'asset_reviews']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
      'trg_' || tbl || '_tenant_from_client', tbl
    );
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING (tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), '''')) '
      || 'WITH CHECK (tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      'ptt_content_tenant_' || tbl, tbl
    );
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ptt_content_purge_expired_prompts() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  removed integer;
BEGIN
  UPDATE asset_prompts
     SET prompt = NULL, negative_prompt = NULL
   WHERE expires_at <= NOW()
     AND (prompt IS NOT NULL OR negative_prompt IS NOT NULL);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('content-e5-assets', 'Content Agent E5: asset candidates, generation jobs, prompts, reviews')
ON CONFLICT (version) DO NOTHING;
