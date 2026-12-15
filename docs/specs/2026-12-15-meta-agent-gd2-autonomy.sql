-- C7: L0/L1 settings, playbook limits, and pins. No L2/L3 values.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_autonomy_settings (
    id              UUID PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    client_id       UUID NOT NULL,
    ad_account_id   TEXT NOT NULL,
    level           TEXT NOT NULL,
    actor_id        TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (level IN ('L0', 'L1'))
);

CREATE TABLE IF NOT EXISTS meta_playbooks (
    id              UUID PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    client_id       UUID NOT NULL,
    playbook_code   TEXT NOT NULL,
    enabled         BOOLEAN NOT NULL,
    max_level       TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, client_id, playbook_code),
    CHECK (max_level IN ('L0', 'L1'))
);

CREATE TABLE IF NOT EXISTS meta_object_pins (
    id              UUID PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    client_id       UUID NOT NULL,
    object_id       TEXT NOT NULL,
    actor_id        TEXT NOT NULL,
    until_at        TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_meta_object_pins_scope
    ON meta_object_pins (tenant_id, client_id, object_id);

ALTER TABLE meta_autonomy_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_autonomy_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_autonomy_settings ON meta_autonomy_settings;
CREATE POLICY ptt_meta_tenant_meta_autonomy_settings ON meta_autonomy_settings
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

ALTER TABLE meta_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_playbooks ON meta_playbooks;
CREATE POLICY ptt_meta_tenant_meta_playbooks ON meta_playbooks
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

ALTER TABLE meta_object_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_object_pins FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_object_pins ON meta_object_pins;
CREATE POLICY ptt_meta_tenant_meta_object_pins ON meta_object_pins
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
VALUES ('c7-autonomy', 'L0/L1 autonomy, playbooks, and pins')
ON CONFLICT (version) DO NOTHING;
