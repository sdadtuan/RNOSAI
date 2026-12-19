-- GĐ3 D1 Part C: schema + row-count snapshot of the public schema (psql -At -f snapshot.sql).
-- Two snapshots taken before D1 and after the D1 downs must be identical.
SELECT 'table|' || c.relname || '|rls=' || c.relrowsecurity || '|force=' || c.relforcerowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY 1;

SELECT 'column|' || table_name || '|' || column_name || '|' || data_type || '|' || COALESCE(character_maximum_length::text, '')
       || '|' || is_nullable || '|' || COALESCE(column_default, '')
FROM information_schema.columns
WHERE table_schema = 'public'
ORDER BY table_name, column_name;

SELECT 'constraint|' || conrelid::regclass || '|' || conname || '|' || pg_get_constraintdef(oid)
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace
ORDER BY conrelid::regclass::text, conname;

SELECT 'index|' || tablename || '|' || indexname || '|' || indexdef
FROM pg_indexes WHERE schemaname = 'public'
ORDER BY tablename, indexname;

SELECT 'policy|' || tablename || '|' || policyname || '|' || COALESCE(qual, '') || '|' || COALESCE(with_check, '')
FROM pg_policies WHERE schemaname = 'public'
ORDER BY tablename, policyname;

SELECT 'trigger|' || tgrelid::regclass || '|' || tgname
FROM pg_trigger WHERE NOT tgisinternal
ORDER BY tgrelid::regclass::text, tgname;

SELECT 'function|' || p.proname
FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
ORDER BY 1;

SELECT 'migration|' || version FROM schema_migrations ORDER BY version;

SELECT 'rows|' || c.relname || '|'
       || (xpath('/row/n/text()', query_to_xml(format('SELECT COUNT(*) AS n FROM public.%I', c.relname), false, true, '')))[1]::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY 1;
