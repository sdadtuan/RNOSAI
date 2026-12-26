-- Content Agent E1: GĐC1 schema, strict tenant RLS and the editor role template. Run the whole file in ONE transaction
-- (psql -1 / the test runner); there is no BEGIN/COMMIT and no CONCURRENTLY here. Safe to run again: tables, indexes and
-- the role template are IF NOT EXISTS / ON CONFLICT, policies and triggers are dropped and created again.
--
-- 1. Fourteen new tables (spec v2.6, section 4.17 and the data table in section 5): content_pillars, content_calendar,
--    content_items (is_template marks a pillar template, FR-17.7), content_variants, content_assets, asset_provenance,
--    content_compliance_checks, content_approvals (CA3 v2.6 columns), content_generation_costs, content_auto_approvals,
--    content_trust_scores, client_delegations, business_calendars, business_holidays.
-- 2. brand_kits, kb_sources, kb_claims and meta_client_context are reused as they are: not created, not altered, and
--    their policies are not touched. Columns that point at them (claims_used, kb_claim_ids) are JSON id lists, no FK.
-- 3. Every new table: tenant_id UUID NOT NULL REFERENCES tenants (id), an index led by tenant_id, ENABLE + FORCE RLS and
--    one strict policy, the same in USING and WITH CHECK:
--        tenant_id::text = NULLIF(current_setting('app.tenant_id', true), '')
--    There is no app.meta_tenant_rls branch: without app.tenant_id a session sees no row and cannot write.
-- 4. Tables with client_id get a BEFORE INSERT / UPDATE trigger that reads public.clients as the calling role. It raises
--    when the client is not visible or has no tenant, fills a missing tenant_id, and raises when tenant_id differs from
--    the client's tenant. Child tables reference their parent with (tenant_id, parent_id), so a row cannot point at a
--    parent of another tenant (FK checks do not go through RLS).
-- 5. Role template editor with exactly content:approve_ca1 and content:approve_ca2_editor. Nobody is assigned.
--
-- People are TEXT user refs, as in tenant_role_assignments.user_ref: there is no users table to reference.
-- No GRANT is made. Superusers (the ptt role) bypass RLS; the policies bind other roles and the table owner (FORCE).
-- Requires: B3 tenants + clients.tenant_id NOT NULL, B4 tenant_role_templates, B15 brand_kits / kb_*, B16 sac.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
DECLARE
  needed text;
  found text;
BEGIN
  FOREACH needed IN ARRAY ARRAY['tenants', 'clients', 'tenant_role_templates', 'tenant_role_assignments', 'brand_kits',
                                'kb_sources', 'kb_claims', 'meta_client_context']
  LOOP
    IF to_regclass('public.' || needed) IS NULL THEN
      RAISE EXCEPTION 'content-gd1-schema needs table % first', needed;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'tenant_id'
                   AND is_nullable = 'NO') THEN
    RAISE EXCEPTION 'content-gd1-schema needs clients.tenant_id NOT NULL (B3 tenant-notnull) first';
  END IF;
  -- A first run must not adopt a table of the same name made by something else.
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-gd1-schema') THEN
    SELECT string_agg(t, ', ') INTO found
    FROM unnest(ARRAY['content_pillars', 'content_calendar', 'content_items', 'content_variants', 'content_assets',
                      'asset_provenance', 'content_compliance_checks', 'content_approvals', 'content_generation_costs',
                      'content_auto_approvals', 'content_trust_scores', 'client_delegations', 'business_calendars',
                      'business_holidays']) AS t
    WHERE to_regclass('public.' || t) IS NOT NULL;
    IF found IS NOT NULL THEN
      RAISE EXCEPTION 'content-gd1-schema: table(s) % already exist without this migration', found;
    END IF;
  END IF;
  -- E2 adds content_calendar:manage. Re-running E1 must accept that exact list and must not overwrite it.
  IF EXISTS (SELECT 1 FROM tenant_role_templates
             WHERE role_code = 'editor'
               AND caps <> '["content:approve_ca1", "content:approve_ca2_editor"]'::jsonb
               AND caps <> '["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"]'::jsonb
               AND NOT (
                 caps @> '["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"]'::jsonb
                 AND caps @> '["content_kill:view"]'::jsonb
               )) THEN
    RAISE EXCEPTION 'content-gd1-schema: role template editor already exists with other caps';
  END IF;
END $$;

-- 1. Planning: pillars, calendar, items, variants ---------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_pillars (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    client_id     UUID NOT NULL REFERENCES clients (id),
    name          TEXT NOT NULL,
    objective     TEXT NOT NULL CHECK (objective IN ('awareness', 'engagement', 'lead', 'sales')),
    target_share  NUMERIC(5, 4) CHECK (target_share >= 0 AND target_share <= 1),
    voice_notes   TEXT,
    examples      JSONB NOT NULL DEFAULT '[]'::jsonb,
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_by    TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (client_id, name)
);
CREATE INDEX IF NOT EXISTS idx_content_pillars_tenant ON content_pillars (tenant_id, client_id);

CREATE TABLE IF NOT EXISTS content_calendar (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    client_id     UUID NOT NULL REFERENCES clients (id),
    channel       TEXT NOT NULL CHECK (channel IN ('fb_page', 'ig')),
    target_id     TEXT,
    planned_at    TIMESTAMPTZ NOT NULL,
    timezone      TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
    pillar_id     UUID,
    objective     TEXT CHECK (objective IN ('awareness', 'engagement', 'lead', 'sales')),
    campaign_ref  TEXT,
    adset_ref     TEXT,
    status        TEXT NOT NULL DEFAULT 'planned',
    created_by    TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, pillar_id) REFERENCES content_pillars (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_content_calendar_tenant ON content_calendar (tenant_id, client_id, planned_at);

CREATE TABLE IF NOT EXISTS content_items (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               UUID NOT NULL REFERENCES tenants (id),
    client_id               UUID NOT NULL REFERENCES clients (id),
    calendar_id             UUID,
    pillar_id               UUID,
    is_template             BOOLEAN NOT NULL DEFAULT false,
    template_id             UUID,
    format                  TEXT NOT NULL CHECK (format IN ('post', 'photo', 'carousel', 'reel', 'story')),
    caption                 TEXT,
    script                  TEXT,
    claims_used             JSONB NOT NULL DEFAULT '[]'::jsonb,
    ai_disclosure_required  BOOLEAN NOT NULL DEFAULT false,
    approval_level          TEXT CHECK (approval_level IN ('CA1', 'CA2', 'CA3')),
    status                  TEXT NOT NULL DEFAULT 'draft',
    created_by              TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, calendar_id) REFERENCES content_calendar (tenant_id, id),
    FOREIGN KEY (tenant_id, pillar_id) REFERENCES content_pillars (tenant_id, id),
    FOREIGN KEY (tenant_id, template_id) REFERENCES content_items (tenant_id, id),
    CHECK (NOT (is_template AND template_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_content_items_tenant ON content_items (tenant_id, client_id, status);
CREATE INDEX IF NOT EXISTS idx_content_items_templates ON content_items (tenant_id, pillar_id) WHERE is_template;
COMMENT ON COLUMN content_items.is_template IS
    'FR-17.7: a fixed-structure post for a pillar. Posts made from it point at it through template_id.';

CREATE TABLE IF NOT EXISTS content_variants (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID NOT NULL REFERENCES tenants (id),
    content_item_id   UUID NOT NULL,
    variant_key       TEXT NOT NULL,
    variant_variable  TEXT CHECK (variant_variable IN ('hook', 'cta', 'image', 'offer')),
    caption           TEXT,
    script            TEXT,
    claims_used       JSONB NOT NULL DEFAULT '[]'::jsonb,
    status            TEXT NOT NULL DEFAULT 'draft',
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (content_item_id, variant_key),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_content_variants_tenant ON content_variants (tenant_id, content_item_id);

-- 2. Assets and provenance --------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_assets (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    content_item_id  UUID,
    variant_id       UUID,
    aspect_ratio     TEXT,
    mime             TEXT NOT NULL,
    bytes            BIGINT CHECK (bytes >= 0),
    storage_ref      TEXT NOT NULL,
    origin           TEXT NOT NULL CHECK (origin IN ('ai_generated', 'ai_edited', 'real', 'designer')),
    created_by       TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES content_variants (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_content_assets_tenant ON content_assets (tenant_id, content_item_id);

CREATE TABLE IF NOT EXISTS asset_provenance (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants (id),
    asset_id              UUID NOT NULL,
    adapter               TEXT,
    model_or_workflow     TEXT,
    workflow_hash         TEXT,
    prompt_hash           TEXT,
    negative_prompt_hash  TEXT,
    seed                  BIGINT,
    params                JSONB NOT NULL DEFAULT '{}'::jsonb,
    input_assets          JSONB NOT NULL DEFAULT '[]'::jsonb,
    c2pa_present          BOOLEAN,
    iptc_written          BOOLEAN,
    talent_release        TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (asset_id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES content_assets (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_asset_provenance_tenant ON asset_provenance (tenant_id, asset_id);

-- 3. Compliance, approvals, delegations, auto-approval, trust ---------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_compliance_checks (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    content_item_id  UUID NOT NULL,
    variant_id       UUID,
    ruleset_version  TEXT NOT NULL,
    results          JSONB NOT NULL DEFAULT '[]'::jsonb,
    verdict          TEXT NOT NULL CHECK (verdict IN ('PASS', 'NEEDS_EDIT', 'BLOCK')),
    checked_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES content_variants (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_content_compliance_checks_tenant
    ON content_compliance_checks (tenant_id, content_item_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS client_delegations (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          UUID NOT NULL REFERENCES tenants (id),
    client_id          UUID NOT NULL REFERENCES clients (id),
    delegate_user_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
    template_ids       JSONB NOT NULL DEFAULT '[]'::jsonb,
    kb_claim_ids       JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence_ref       TEXT NOT NULL,
    signed_by_name     TEXT NOT NULL,
    signed_at          TIMESTAMPTZ NOT NULL,
    valid_from         TIMESTAMPTZ NOT NULL,
    valid_to           TIMESTAMPTZ NOT NULL,
    status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
    revoked_by         TEXT,
    revoked_at         TIMESTAMPTZ,
    revoke_reason      TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (valid_to > valid_from),
    CHECK (status <> 'revoked' OR (revoked_by IS NOT NULL AND revoked_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_client_delegations_tenant ON client_delegations (tenant_id, client_id, status);

CREATE TABLE IF NOT EXISTS content_approvals (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    content_item_id  UUID NOT NULL,
    level            TEXT NOT NULL CHECK (level IN ('CA1', 'CA2', 'CA3')),
    approver_role    TEXT,
    approver_id      TEXT,
    decision         TEXT CHECK (decision IN ('approved', 'rejected')),
    reason           TEXT,
    expires_at       TIMESTAMPTZ,
    state            TEXT NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'PENDING_INTERNAL', 'ESCALATED',
                                                                    'PENDING_CLIENT', 'APPROVED', 'REJECTED',
                                                                    'EXPIRED')),
    stage            TEXT CHECK (stage IN ('internal', 'client', 'delegated')),
    delegation_id    UUID,
    submitted_at     TIMESTAMPTZ,
    stage_due_at     TIMESTAMPTZ,
    total_due_at     TIMESTAMPTZ,
    reminders_sent   JSONB NOT NULL DEFAULT '[]'::jsonb,
    escalated_to     TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, delegation_id) REFERENCES client_delegations (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_content_approvals_tenant ON content_approvals (tenant_id, state, total_due_at);
CREATE INDEX IF NOT EXISTS idx_content_approvals_item ON content_approvals (content_item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS content_generation_costs (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    content_item_id  UUID,
    kind             TEXT NOT NULL CHECK (kind IN ('llm', 'image', 'video')),
    adapter          TEXT NOT NULL,
    units            NUMERIC NOT NULL CHECK (units >= 0),
    cost_estimate    NUMERIC(14, 4) NOT NULL CHECK (cost_estimate >= 0),
    currency         TEXT NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_content_generation_costs_tenant ON content_generation_costs (tenant_id, created_at);

CREATE TABLE IF NOT EXISTS content_auto_approvals (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants (id),
    content_item_id     UUID NOT NULL,
    checks              JSONB NOT NULL,
    ruleset_version     TEXT NOT NULL,
    trust_score         NUMERIC(5, 4),
    nearest_content_id  UUID,
    similarity          NUMERIC(5, 4),
    decided_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, nearest_content_id) REFERENCES content_items (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_content_auto_approvals_tenant ON content_auto_approvals (tenant_id, content_item_id);

CREATE TABLE IF NOT EXISTS content_trust_scores (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants (id),
    client_id       UUID NOT NULL REFERENCES clients (id),
    template_id     UUID,
    pillar_id       UUID,
    shadow_posts    INT NOT NULL DEFAULT 0 CHECK (shadow_posts >= 0),
    agreement_rate  NUMERIC(5, 4),
    reject_rate     NUMERIC(5, 4),
    enabled         BOOLEAN NOT NULL DEFAULT false,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (tenant_id, template_id) REFERENCES content_items (tenant_id, id),
    FOREIGN KEY (tenant_id, pillar_id) REFERENCES content_pillars (tenant_id, id),
    CHECK (template_id IS NOT NULL OR pillar_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_content_trust_scores_tenant ON content_trust_scores (tenant_id, client_id);

-- 4. Business calendar for the CA3 SLA --------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS business_calendars (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    timezone      TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
    weekly_hours  JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_calendars_tenant ON business_calendars (tenant_id);

CREATE TABLE IF NOT EXISTS business_holidays (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    calendar_id   UUID NOT NULL,
    holiday_date  DATE NOT NULL,
    label         TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (calendar_id, holiday_date),
    FOREIGN KEY (tenant_id, calendar_id) REFERENCES business_calendars (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_business_holidays_tenant ON business_holidays (tenant_id, holiday_date);

-- 5. Tenant from client trigger ---------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ptt_content_tenant_from_client() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  client_tenant uuid;
BEGIN
  SELECT c.tenant_id INTO client_tenant FROM public.clients c WHERE c.id = NEW.client_id;
  IF client_tenant IS NULL THEN
    RAISE EXCEPTION '% row: client % is not visible or has no tenant', TG_TABLE_NAME, NEW.client_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := client_tenant;
  ELSIF NEW.tenant_id <> client_tenant THEN
    RAISE EXCEPTION '% row tenant_id does not match the tenant of its client', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['content_pillars', 'content_calendar', 'content_items', 'content_trust_scores',
                             'client_delegations']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
                   'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
                   'trg_' || tbl || '_tenant_from_client', tbl);
  END LOOP;
END $$;

-- 6. Strict tenant RLS on the fourteen tables -------------------------------------------------------------------------

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['content_pillars', 'content_calendar', 'content_items', 'content_variants',
                             'content_assets', 'asset_provenance', 'content_compliance_checks', 'content_approvals',
                             'content_generation_costs', 'content_auto_approvals', 'content_trust_scores',
                             'client_delegations', 'business_calendars', 'business_holidays']
  LOOP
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

-- 7. Role template editor (no assignment) -----------------------------------------------------------------------------

INSERT INTO tenant_role_templates (role_code, display_name, caps)
VALUES ('editor', 'Editor', '["content:approve_ca1", "content:approve_ca2_editor"]'::jsonb)
ON CONFLICT (role_code) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('content-gd1-schema', 'Content Agent GĐC1: 14 tables with strict tenant RLS, editor role template')
ON CONFLICT (version) DO NOTHING;
