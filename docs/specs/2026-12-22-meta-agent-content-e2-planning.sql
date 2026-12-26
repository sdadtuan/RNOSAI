-- Content Agent E2 (TC.1): planning columns and the editor's calendar cap. Run the whole file in ONE transaction
-- (psql -1 / the test runner); there is no BEGIN/COMMIT and no CONCURRENTLY here. Safe to run again.
--
-- 1. content_calendar.approved_by / approved_at: who approved a slot and when (FR-17.2 "người duyệt lịch"). Both are
--    set together, or neither is. A proposed slot has neither and status 'proposed'.
-- 2. content_items.channel: the channel of a pillar template (FR-17.7), same values as content_calendar.channel
--    (fb_page, ig; FR-18.12). The application requires it for templates; other items may leave it empty.
-- 3. Role template editor gains content_calendar:manage, and only that cap. The E1 caps stay. Nobody is assigned.
-- Requires: content-gd1-schema (E1).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-gd1-schema') THEN
    RAISE EXCEPTION 'content-e2-planning needs content-gd1-schema (E1) first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = 'editor') THEN
    RAISE EXCEPTION 'content-e2-planning needs the editor role template (E1)';
  END IF;
  IF EXISTS (SELECT 1 FROM tenant_role_templates
             WHERE role_code = 'editor'
               AND caps <> '["content:approve_ca1", "content:approve_ca2_editor"]'::jsonb
               AND caps <> '["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"]'::jsonb
               AND NOT (
                 caps @> '["content:approve_ca1", "content:approve_ca2_editor"]'::jsonb
                 AND caps @> '["content_kill:view"]'::jsonb
               )) THEN
    RAISE EXCEPTION 'content-e2-planning: role template editor has caps this migration did not set';
  END IF;
END $$;

ALTER TABLE content_calendar ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE content_calendar ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'content_calendar_approval_pair') THEN
    ALTER TABLE content_calendar ADD CONSTRAINT content_calendar_approval_pair
      CHECK ((approved_by IS NULL) = (approved_at IS NULL));
  END IF;
END $$;
COMMENT ON COLUMN content_calendar.approved_by IS 'E2: user ref of the person who approved the slot (FR-17.2).';
COMMENT ON COLUMN content_calendar.approved_at IS 'E2: when the slot was approved; NULL while it waits for approval.';

ALTER TABLE content_items ADD COLUMN IF NOT EXISTS channel TEXT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'content_items_channel_check') THEN
    ALTER TABLE content_items ADD CONSTRAINT content_items_channel_check
      CHECK (channel IS NULL OR channel IN ('fb_page', 'ig'));
  END IF;
END $$;
COMMENT ON COLUMN content_items.channel IS
    'E2: channel of a pillar template (fb_page or ig, same values as content_calendar.channel).';

UPDATE tenant_role_templates
SET caps = caps || '["content_calendar:manage"]'::jsonb
WHERE role_code = 'editor' AND NOT caps @> '["content_calendar:manage"]'::jsonb;

INSERT INTO schema_migrations (version, description)
VALUES ('content-e2-planning', 'Content Agent E2: calendar approval columns, template channel, editor content_calendar:manage')
ON CONFLICT (version) DO NOTHING;
