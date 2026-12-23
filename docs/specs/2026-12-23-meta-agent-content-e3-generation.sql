-- Content Agent E3 (TC.2, TC.5): nullable columns for briefs, generated copy and claim checks.
-- Run the whole file in ONE transaction (psql -1 / the test runner). Safe to run again.
-- Adds columns only. Does not create tables, change RLS, or assign anyone.
-- Requires: content-e2-planning (E2).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e2-planning') THEN
    RAISE EXCEPTION 'content-e3-generation needs content-e2-planning (E2) first';
  END IF;
END $$;

ALTER TABLE content_items ADD COLUMN IF NOT EXISTS brief JSONB;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS hashtags JSONB;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS cta TEXT;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS claim_verdict TEXT;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS claim_check JSONB;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS claim_checked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'content_items_claim_verdict_check') THEN
    ALTER TABLE content_items ADD CONSTRAINT content_items_claim_verdict_check
      CHECK (claim_verdict IS NULL OR claim_verdict IN ('PASS', 'NEEDS_EDIT', 'BLOCK'));
  END IF;
END $$;

COMMENT ON COLUMN content_items.brief IS 'E3: brief the draft was generated from.';
COMMENT ON COLUMN content_items.claim_verdict IS 'E3: PASS, NEEDS_EDIT or BLOCK. NEEDS_EDIT does not change status.';

ALTER TABLE content_variants ADD COLUMN IF NOT EXISTS claim_verdict TEXT;
ALTER TABLE content_variants ADD COLUMN IF NOT EXISTS claim_check JSONB;
ALTER TABLE content_variants ADD COLUMN IF NOT EXISTS claim_checked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'content_variants_claim_verdict_check') THEN
    ALTER TABLE content_variants ADD CONSTRAINT content_variants_claim_verdict_check
      CHECK (claim_verdict IS NULL OR claim_verdict IN ('PASS', 'NEEDS_EDIT', 'BLOCK'));
  END IF;
END $$;

ALTER TABLE content_generation_costs ADD COLUMN IF NOT EXISTS role TEXT;
ALTER TABLE content_generation_costs ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE content_generation_costs ADD COLUMN IF NOT EXISTS input_tokens INT;
ALTER TABLE content_generation_costs ADD COLUMN IF NOT EXISTS output_tokens INT;
ALTER TABLE content_generation_costs ADD COLUMN IF NOT EXISTS brief_hash TEXT;

INSERT INTO schema_migrations (version, description)
VALUES ('content-e3-generation', 'Content Agent E3: brief, claim verdict and generation cost columns')
ON CONFLICT (version) DO NOTHING;
