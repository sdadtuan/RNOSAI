-- B4 up: append-only meta_agent_audit_log.
-- Requires the B3 tenants table. The platform tenant id is not hardcoded.
-- The trigger blocks UPDATE and DELETE for the table owner as well.
-- RLS uses the same GUCs as B3. FORCE is on because the app role owns the table.

CREATE TABLE IF NOT EXISTS meta_agent_audit_log (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL REFERENCES tenants (id),
    seq         BIGINT NOT NULL,
    actor       TEXT NOT NULL,
    action      TEXT NOT NULL,
    object_ref  TEXT NOT NULL,
    before_state JSONB,
    after_state  JSONB,
    request_id  TEXT,
    prev_hash   TEXT NOT NULL,
    hash        TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    UNIQUE (tenant_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_meta_agent_audit_log_tenant_seq
    ON meta_agent_audit_log (tenant_id, seq);

CREATE OR REPLACE FUNCTION ptt_meta_audit_log_no_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit_log_append_only';
END;
$$;

DROP TRIGGER IF EXISTS ptt_meta_audit_log_block ON meta_agent_audit_log;
CREATE TRIGGER ptt_meta_audit_log_block
    BEFORE UPDATE OR DELETE ON meta_agent_audit_log
    FOR EACH ROW
    EXECUTE PROCEDURE ptt_meta_audit_log_no_change();

REVOKE UPDATE, DELETE ON meta_agent_audit_log FROM PUBLIC;

ALTER TABLE meta_agent_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_agent_audit_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_agent_audit_log ON meta_agent_audit_log;
CREATE POLICY ptt_meta_tenant_meta_agent_audit_log ON meta_agent_audit_log
    USING (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
        )
    )
    WITH CHECK (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
        )
    );

INSERT INTO schema_migrations (version, description)
VALUES ('b4-audit-log', 'append-only meta_agent_audit_log')
ON CONFLICT (version) DO NOTHING;
