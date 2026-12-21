-- GĐ3 D3 down: remove the K0 write guard trigger/function and ptt_meta_k0_active().
-- Restores the exact post-D2 schema state without touching tables, columns, RLS policies, or rows.

DROP TRIGGER IF EXISTS ptt_meta_kill_switches_guard_k0 ON public.meta_kill_switches;
DROP FUNCTION IF EXISTS public.ptt_meta_kill_switches_guard_k0();
DROP FUNCTION IF EXISTS public.ptt_meta_k0_active();

DELETE FROM schema_migrations WHERE version = 'gd3-d3-k0-function';
