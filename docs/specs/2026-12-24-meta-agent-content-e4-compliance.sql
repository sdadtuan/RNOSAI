-- Content Agent E4 (TC.4): Compliance Checker columns.
-- Run the whole file in ONE transaction (psql -1 / the test runner). Safe to run again.
-- Adds content_variants.ai_disclosure_required only. Placement is inferred from channel and format; see content_compliance.py.
-- Asset facts stay in asset_provenance.params. Does not create tables, change RLS, or assign anyone.
-- Requires: content-e3-generation (E3).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e3-generation') THEN
    RAISE EXCEPTION 'content-e4-compliance needs content-e3-generation (E3) first';
  END IF;
END $$;

ALTER TABLE content_variants
  ADD COLUMN IF NOT EXISTS ai_disclosure_required BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN content_variants.ai_disclosure_required IS
  'E4: set true when an asset needs an AI disclosure. E4 never sets it back to false.';

INSERT INTO schema_migrations (version, description)
VALUES ('content-e4-compliance', 'Content Agent E4: variant AI disclosure flag')
ON CONFLICT (version) DO NOTHING;
