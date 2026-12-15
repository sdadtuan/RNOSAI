-- C16: masked chat history. retention_until stays null while chat.retention_days is null.
-- No raw prompt column.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_chat_turns (
    id               UUID PRIMARY KEY,
    tenant_id        UUID NOT NULL,
    client_id        UUID NOT NULL,
    user_id          TEXT NOT NULL,
    role_name        TEXT NOT NULL,
    masked_question  TEXT NOT NULL,
    masked_answer    TEXT NOT NULL,
    retention_until  TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE meta_chat_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_chat_turns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_chat_turns ON meta_chat_turns;
CREATE POLICY ptt_meta_tenant_meta_chat_turns ON meta_chat_turns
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

INSERT INTO schema_migrations (version, description)
VALUES ('c16-chat', 'masked chat turns; retention stays null')
ON CONFLICT (version) DO NOTHING;
