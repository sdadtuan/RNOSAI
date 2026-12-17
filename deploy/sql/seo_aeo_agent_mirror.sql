-- Batch 3: SEO Agent -> seo_aeo mirror (PG seo_aeo). Additive and idempotent.
-- Lets the mirror de-duplicate technical issues copied from public.seo_agent_issues.
-- Apply BEFORE deploying the mirror code. Without it the issue mirror is skipped with a warning (42703).

ALTER TABLE seo_aeo.seo_technical_issues
    ADD COLUMN IF NOT EXISTS fingerprint TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_issues_customer_fingerprint
    ON seo_aeo.seo_technical_issues (customer_id, fingerprint)
    WHERE fingerprint IS NOT NULL;
