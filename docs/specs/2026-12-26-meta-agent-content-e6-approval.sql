-- Content Agent E6 (TC.6 + TC.14 CA3): approval columns, events, crisis history, template approval.
-- The file opens its own transaction, so `psql -f` without `-1` is still atomic.
-- Alters E1 tables. Does not recreate them. Does not seed a business calendar. Does not assign anyone.
-- Requires: content-e5-assets (E5).
-- FORCE ROW LEVEL SECURITY hides rows from a non-superuser owner. Backfill lifts FORCE, then restores it.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e5-assets') THEN
    RAISE EXCEPTION 'content-e6-approval needs content-e5-assets (E5) first';
  END IF;
  IF to_regclass('public.content_approvals') IS NULL
     OR to_regclass('public.client_delegations') IS NULL
     OR to_regclass('public.business_calendars') IS NULL
     OR to_regclass('public.content_auto_approvals') IS NULL THEN
    RAISE EXCEPTION 'content-e6-approval needs the E1 content tables';
  END IF;
END $$;

-- 1. content_approvals: one cycle per publishable version -------------------------------------------------------------

ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES clients (id);
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS variant_id UUID;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS fingerprint TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS content_snapshot JSONB;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS submitted_by TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS editor_approver_id TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS am_approver_id TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS internal_approver_id TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS client_approver_id TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS client_visible_at TIMESTAMPTZ;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS calendar_snapshot JSONB;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS policy_snapshot JSONB;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS level_reasons JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_requested BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_reason TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_confirmed_by TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_confirmed_at TIMESTAMPTZ;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_confirm_reason TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_fingerprint TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS invalidated_reason TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS rejection_side TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS approval_expires_at TIMESTAMPTZ;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS exported_at TIMESTAMPTZ;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_requested_by TEXT;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_requested_at TIMESTAMPTZ;
ALTER TABLE content_approvals ADD COLUMN IF NOT EXISTS expedite_request_fingerprint TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_approvals_tenant_id_key'
  ) THEN
    ALTER TABLE content_approvals
      ADD CONSTRAINT content_approvals_tenant_id_key UNIQUE (tenant_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_approvals_variant_fk'
  ) THEN
    ALTER TABLE content_approvals
      ADD CONSTRAINT content_approvals_variant_fk
      FOREIGN KEY (tenant_id, variant_id) REFERENCES content_variants (tenant_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_approvals_rejection_side_check'
  ) THEN
    ALTER TABLE content_approvals
      ADD CONSTRAINT content_approvals_rejection_side_check
      CHECK (rejection_side IS NULL OR rejection_side IN ('internal', 'client'));
  END IF;
END $$;

DO $$
DECLARE
  forced_approvals boolean;
  forced_items boolean;
BEGIN
  SELECT relforcerowsecurity INTO forced_approvals FROM pg_class WHERE oid = 'public.content_approvals'::regclass;
  SELECT relforcerowsecurity INTO forced_items FROM pg_class WHERE oid = 'public.content_items'::regclass;
  ALTER TABLE content_approvals NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE content_items NO FORCE ROW LEVEL SECURITY;
  UPDATE content_approvals a
     SET client_id = i.client_id
    FROM content_items i
   WHERE a.client_id IS NULL
     AND i.tenant_id = a.tenant_id
     AND i.id = a.content_item_id;
  IF EXISTS (SELECT 1 FROM content_approvals WHERE client_id IS NULL) THEN
    RAISE EXCEPTION 'content-e6-approval: content_approvals row without a matching content item client';
  END IF;
  IF forced_approvals THEN
    ALTER TABLE content_approvals FORCE ROW LEVEL SECURITY;
  END IF;
  IF forced_items THEN
    ALTER TABLE content_items FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

ALTER TABLE content_approvals ALTER COLUMN client_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_content_approvals_client
  ON content_approvals (tenant_id, client_id, state, total_due_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_content_approvals_open_variant
  ON content_approvals (content_item_id, variant_id)
  WHERE variant_id IS NOT NULL
    AND state IN ('DRAFT', 'PENDING_INTERNAL', 'ESCALATED', 'PENDING_CLIENT', 'APPROVED');

CREATE UNIQUE INDEX IF NOT EXISTS idx_content_approvals_open_item
  ON content_approvals (content_item_id)
  WHERE variant_id IS NULL
    AND state IN ('DRAFT', 'PENDING_INTERNAL', 'ESCALATED', 'PENDING_CLIENT', 'APPROVED');

DROP TRIGGER IF EXISTS trg_content_approvals_tenant_from_client ON content_approvals;
CREATE TRIGGER trg_content_approvals_tenant_from_client
  BEFORE INSERT OR UPDATE OF client_id, tenant_id ON content_approvals
  FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client();

CREATE OR REPLACE FUNCTION ptt_content_e6_client_matches_item() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  item_client uuid;
  variant_item uuid;
BEGIN
  SELECT i.client_id INTO item_client
    FROM content_items i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.content_item_id;
  IF item_client IS NULL OR item_client <> NEW.client_id THEN
    RAISE EXCEPTION 'content_approvals client_id must match the content item client'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.variant_id IS NOT NULL THEN
    SELECT v.content_item_id INTO variant_item
      FROM content_variants v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.variant_id;
    IF variant_item IS NULL OR variant_item <> NEW.content_item_id THEN
      RAISE EXCEPTION 'content_approvals variant_id must belong to the content item'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_content_approvals_client_item ON content_approvals;
CREATE TRIGGER trg_content_approvals_client_item
  BEFORE INSERT OR UPDATE OF client_id, tenant_id, content_item_id, variant_id ON content_approvals
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e6_client_matches_item();

-- 2. Append-only events -----------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_approval_events (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    client_id     UUID NOT NULL REFERENCES clients (id),
    approval_id   UUID NOT NULL,
    event_type    TEXT NOT NULL,
    actor_id      TEXT,
    actor_kind    TEXT CHECK (actor_kind IS NULL OR actor_kind IN ('staff', 'client', 'worker', 'system')),
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, approval_id) REFERENCES content_approvals (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_content_approval_events_cycle
  ON content_approval_events (tenant_id, approval_id, created_at);
CREATE INDEX IF NOT EXISTS idx_content_approval_events_client
  ON content_approval_events (tenant_id, client_id, created_at DESC);

-- 3. Crisis history (current mode is the latest row) ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_crisis_events (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    client_id     UUID NOT NULL REFERENCES clients (id),
    action        TEXT NOT NULL CHECK (action IN ('enable', 'reopen')),
    reason        TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    actor_id      TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_content_crisis_events_client
  ON content_crisis_events (tenant_id, client_id, created_at DESC);

-- 4. Template approval -----------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_template_approvals (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants (id),
    client_id       UUID NOT NULL REFERENCES clients (id),
    template_id     UUID NOT NULL,
    content_hash    TEXT NOT NULL,
    approved_by     TEXT NOT NULL,
    approved_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    invalidated_at  TIMESTAMPTZ,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, template_id) REFERENCES content_items (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_template_approvals_active
  ON content_template_approvals (tenant_id, template_id)
  WHERE invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_content_template_approvals_client
  ON content_template_approvals (tenant_id, client_id);

-- 5. Delegation evidence and pinned template hashes -------------------------------------------------------------------

ALTER TABLE client_delegations ADD COLUMN IF NOT EXISTS evidence_sha256 TEXT;
ALTER TABLE client_delegations ADD COLUMN IF NOT EXISTS template_hashes JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 6. Business calendar is configured only after an admin saves it -----------------------------------------------------

ALTER TABLE business_calendars ADD COLUMN IF NOT EXISTS configured_at TIMESTAMPTZ;
ALTER TABLE business_calendars ADD COLUMN IF NOT EXISTS configured_by TEXT;
ALTER TABLE business_calendars ADD COLUMN IF NOT EXISTS confirmed_years JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'business_calendars_configured_pair'
  ) THEN
    ALTER TABLE business_calendars
      ADD CONSTRAINT business_calendars_configured_pair
      CHECK ((configured_at IS NULL) = (configured_by IS NULL));
  END IF;
END $$;

-- 7. Shadow CA1 columns ----------------------------------------------------------------------------------------------

ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES clients (id);
ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS variant_id UUID;
ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS approval_id UUID;
ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS mode TEXT;
ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS would_auto BOOLEAN;
ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS human_outcome TEXT;

DO $$
DECLARE
  forced_auto boolean;
  forced_items boolean;
BEGIN
  SELECT relforcerowsecurity INTO forced_auto FROM pg_class WHERE oid = 'public.content_auto_approvals'::regclass;
  SELECT relforcerowsecurity INTO forced_items FROM pg_class WHERE oid = 'public.content_items'::regclass;
  ALTER TABLE content_auto_approvals NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE content_items NO FORCE ROW LEVEL SECURITY;
  UPDATE content_auto_approvals a
     SET client_id = i.client_id
    FROM content_items i
   WHERE a.client_id IS NULL
     AND i.tenant_id = a.tenant_id
     AND i.id = a.content_item_id;
  IF forced_auto THEN
    ALTER TABLE content_auto_approvals FORCE ROW LEVEL SECURITY;
  END IF;
  IF forced_items THEN
    ALTER TABLE content_items FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_auto_approvals_mode_check'
  ) THEN
    ALTER TABLE content_auto_approvals
      ADD CONSTRAINT content_auto_approvals_mode_check
      CHECK (mode IS NULL OR mode IN ('shadow'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_auto_approvals_human_outcome_check'
  ) THEN
    ALTER TABLE content_auto_approvals
      ADD CONSTRAINT content_auto_approvals_human_outcome_check
      CHECK (human_outcome IS NULL OR human_outcome IN ('approved_verbatim', 'edited', 'rejected'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_auto_approvals_variant_fk'
  ) THEN
    ALTER TABLE content_auto_approvals
      ADD CONSTRAINT content_auto_approvals_variant_fk
      FOREIGN KEY (tenant_id, variant_id) REFERENCES content_variants (tenant_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_auto_approvals_approval_fk'
  ) THEN
    ALTER TABLE content_auto_approvals
      ADD CONSTRAINT content_auto_approvals_approval_fk
      FOREIGN KEY (tenant_id, approval_id) REFERENCES content_approvals (tenant_id, id);
  END IF;
END $$;

-- 8. RLS: tenant always, client only narrows. Append-only triggers ----------------------------------------------------

CREATE OR REPLACE FUNCTION ptt_content_e6_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['content_approval_events', 'content_crisis_events', 'content_template_approvals']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
      'trg_' || tbl || '_tenant_from_client', tbl
    );
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_content_approval_events_append_only ON content_approval_events;
CREATE TRIGGER trg_content_approval_events_append_only
  BEFORE UPDATE OR DELETE ON content_approval_events
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e6_append_only();

DROP TRIGGER IF EXISTS trg_content_crisis_events_append_only ON content_crisis_events;
CREATE TRIGGER trg_content_crisis_events_append_only
  BEFORE UPDATE OR DELETE ON content_crisis_events
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e6_append_only();

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'content_approvals', 'content_approval_events', 'content_crisis_events', 'content_template_approvals'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_tenant_' || tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_e6_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING ('
      || 'tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), '''') '
      || 'AND ('
      || 'NULLIF(current_setting(''app.client_id'', true), '''') IS NULL '
      || 'OR client_id::text = current_setting(''app.client_id'', true)'
      || ')'
      || ') '
      || 'WITH CHECK ('
      || 'tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), '''') '
      || 'AND ('
      || 'NULLIF(current_setting(''app.client_id'', true), '''') IS NULL '
      || 'OR client_id::text = current_setting(''app.client_id'', true)'
      || ')'
      || ')',
      'ptt_content_e6_' || tbl, tbl
    );
  END LOOP;
END $$;

-- 9. Four new caps on admin_tenant only. Nobody is assigned. ---------------------------------------------------------

UPDATE tenant_role_templates
   SET caps = caps || '["content_calendar_hours:manage"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_calendar_hours:manage"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_delegation:manage"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_delegation:manage"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content:expedite_ca3"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content:expedite_ca3"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content:crisis_mode"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content:crisis_mode"]'::jsonb);

INSERT INTO schema_migrations (version, description)
VALUES ('content-e6-approval', 'Content Agent E6: CA1-CA3 approval, delegation evidence, business calendar confirmation')
ON CONFLICT (version) DO NOTHING;

COMMIT;
