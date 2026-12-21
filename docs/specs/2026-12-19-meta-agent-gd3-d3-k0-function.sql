-- GĐ3 D3: SECURITY DEFINER helper ptt_meta_k0_active() and K0 write guard on meta_kill_switches.
-- Spec v2.6 section 4.9.8 / 5.3, GĐ3 plan 4.3, post-D1 K0 decision.
--
-- 1. ptt_meta_k0_active(): returns true/false for whether any active K0 row exists on
--    public.meta_kill_switches, with fixed search_path = pg_catalog, public and PUBLIC EXECUTE revoked.
--    Must be owned by the migration runner (superuser) so strict FORCE RLS on meta_kill_switches does
--    not hide the platform tenant's K0 row from other tenant sessions. Never creates or uses a role
--    that bypasses RLS globally. Deployment must GRANT EXECUTE ON FUNCTION ptt_meta_k0_active() to the
--    application login role (no fixed app role name exists in repo migrations).
-- 2. ptt_meta_kill_switches_guard_k0: BEFORE INSERT OR UPDATE OR DELETE trigger on meta_kill_switches
--    that refuses touching level = 'K0' unless current_user is a superuser or the owner of
--    public.meta_kill_switches. K1..K5 writes by tenant application sessions are unaffected.
-- 3. No table/column/policy changes and no seed rows. Nothing calls this function while
--    PTT_META_AGENT_KILL_SWITCH_ENABLED is OFF.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
DECLARE
  needed text;
BEGIN
  IF to_regclass('public.meta_kill_switches') IS NULL THEN
    RAISE EXCEPTION 'gd3-d3-k0-function needs table meta_kill_switches (apply gd3-d1-risk-controls first)';
  END IF;
  FOREACH needed IN ARRAY ARRAY['gd3-d1-risk-controls', 'gd3-d2-cr-workflow']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = needed) THEN
      RAISE EXCEPTION 'gd3-d3-k0-function needs migration % (apply GĐ3 D1 and D2 first)', needed;
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.ptt_meta_k0_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.meta_kill_switches
        WHERE level = 'K0' AND active
    );
$$;

REVOKE ALL ON FUNCTION public.ptt_meta_k0_active() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.ptt_meta_kill_switches_guard_k0()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    touches_k0 boolean := false;
    is_platform_role boolean := false;
BEGIN
    IF TG_OP = 'INSERT' THEN
        touches_k0 := (NEW.level = 'K0');
    ELSIF TG_OP = 'UPDATE' THEN
        touches_k0 := (NEW.level = 'K0' OR OLD.level = 'K0');
    ELSIF TG_OP = 'DELETE' THEN
        touches_k0 := (OLD.level = 'K0');
    END IF;

    IF NOT touches_k0 THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;

    SELECT (r.rolsuper OR c.relowner = r.oid)
      INTO is_platform_role
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.rolname = current_user
     WHERE c.oid = 'public.meta_kill_switches'::pg_catalog.regclass;

    IF NOT COALESCE(is_platform_role, false) THEN
        RAISE EXCEPTION 'meta_kill_switches_k0_platform_only: level K0 may only be modified by the platform owner role';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ptt_meta_kill_switches_guard_k0 ON public.meta_kill_switches;
CREATE TRIGGER ptt_meta_kill_switches_guard_k0
    BEFORE INSERT OR UPDATE OR DELETE ON public.meta_kill_switches
    FOR EACH ROW
    EXECUTE PROCEDURE public.ptt_meta_kill_switches_guard_k0();

INSERT INTO schema_migrations (version, description)
VALUES ('gd3-d3-k0-function', 'GĐ3 D3 ptt_meta_k0_active() SECURITY DEFINER helper and K0 write guard trigger')
ON CONFLICT (version) DO NOTHING;
