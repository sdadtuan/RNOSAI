-- B12 first commit: persist hot-sync freshness. Outbox tables already exist from B7.

CREATE TABLE IF NOT EXISTS meta_hot_sync_freshness (
    tenant_id       TEXT NOT NULL,
    ad_account_id   TEXT NOT NULL,
    object_id       TEXT NOT NULL,
    last_synced_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, ad_account_id, object_id)
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'meta_insights_sync_state'
    ) THEN
        ALTER TABLE meta_insights_sync_state
            ADD COLUMN IF NOT EXISTS last_hot_sync_at TIMESTAMPTZ;
    END IF;
END $$;
