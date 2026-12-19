-- GĐ3 D1 (2/3): kill switches and circuit breakers. Spec v2.6 section 5.3, GĐ3 plan 4.3.
--
-- Strict tenant RLS like meta_studio_items (C24). No code reads these tables in D1;
-- PTT_META_AGENT_KILL_SWITCH_ENABLED and PTT_META_AGENT_BREAKERS_ENABLED stay OFF.
-- The process-level emergency stop PTT_META_AGENT_KILL_K0 (env) does not depend on these rows.
--
-- K0 (whole platform) is stored as a row of the platform tenant: tenant_id stays NOT NULL. How the D3 code
-- reads a K0 row across tenants under RLS is an open question for the project owner.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
BEGIN
  IF to_regclass('public.tenants') IS NULL THEN
    RAISE EXCEPTION 'gd3-d1-risk-controls needs table tenants (B3 tenant migration)';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS meta_kill_switches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants (id),
    level           VARCHAR(2) NOT NULL,
    scope_id        TEXT,
    active          BOOLEAN NOT NULL DEFAULT FALSE,
    reason          TEXT,
    actor           TEXT,
    activated_at    TIMESTAMPTZ,
    deactivated_at  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (level IN ('K0', 'K1', 'K2', 'K3', 'K4', 'K5'))
);
-- proposal: one active switch per (tenant, level, scope)
CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_kill_switches_one_active
    ON meta_kill_switches (tenant_id, level, COALESCE(scope_id, '')) WHERE active;

-- The spec names the breaker kind column `type`; it is `breaker_code` here (CB-01..CB-11).
CREATE TABLE IF NOT EXISTS meta_circuit_breakers (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    scope         VARCHAR(32) NOT NULL,
    scope_id      TEXT,
    breaker_code  VARCHAR(8) NOT NULL,
    state         VARCHAR(16) NOT NULL DEFAULT 'closed',
    opened_at     TIMESTAMPTZ,
    reason        TEXT,
    meta          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (breaker_code IN ('CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06',
                            'CB-07', 'CB-08', 'CB-09', 'CB-10', 'CB-11')),
    CHECK (state IN ('closed', 'open', 'half_open'))
);
-- proposal: one breaker row per (tenant, scope, scope_id, code)
CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_circuit_breakers_scope_code
    ON meta_circuit_breakers (tenant_id, scope, COALESCE(scope_id, ''), breaker_code);

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['meta_kill_switches', 'meta_circuit_breakers']
  LOOP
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

INSERT INTO schema_migrations (version, description)
VALUES ('gd3-d1-risk-controls', 'GĐ3 kill switches and circuit breakers with strict tenant RLS')
ON CONFLICT (version) DO NOTHING;
