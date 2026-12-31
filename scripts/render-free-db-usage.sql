-- Read-only storage estimates. Run in the external PostgreSQL provider's SQL console.
-- These relation sizes do not include other projects' quota accounting, backups or object storage.
SELECT n.nspname AS schema_name, c.relname AS table_name,
       pg_total_relation_size(c.oid) AS bytes,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('openwa_primary', 'openwa_secondary') AND c.relkind IN ('r', 'm')
ORDER BY bytes DESC;

SELECT n.nspname AS schema_name,
       pg_size_pretty(COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint) AS relation_total
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('openwa_primary', 'openwa_secondary') AND c.relkind IN ('r', 'm')
GROUP BY n.nspname ORDER BY n.nspname;
