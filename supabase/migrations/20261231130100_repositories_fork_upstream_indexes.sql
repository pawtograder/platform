-- Indexes on public.repositories for fork upstream lookup and archived-group fork checks
-- (#1278, split out of 20261231130000_assignment_group_archival_and_lineage_schema.sql).
--
-- Isolated in its own migration because migrate.sh runs each file in one transaction, where
-- CREATE INDEX CONCURRENTLY is not allowed. A plain build holds a SHARE lock on repositories
-- (reads continue; writes wait only for the build, not for the surrounding DDL/backfill).
--
-- On a large production database, an operator can pre-create both indexes without blocking writes,
-- making this migration a no-op:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS repositories_fork_upstream_lower_idx
--     ON public.repositories (lower(fork_upstream_repository)) WHERE fork_upstream_repository IS NOT NULL;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS repositories_repository_lower_idx
--     ON public.repositories (lower(repository));
-- Verify pg_index.indisvalid = true for both indexes before running migrations: a failed concurrent
-- build leaves an INVALID index with the same name, which IF NOT EXISTS would keep.
SET LOCAL lock_timeout = '10s';

-- For dissolve_or_archive_empty_assignment_group, which looks for forks of a group's repository.
CREATE INDEX IF NOT EXISTS repositories_fork_upstream_lower_idx
  ON public.repositories (lower(fork_upstream_repository)) WHERE fork_upstream_repository IS NOT NULL;
-- For lock_fork_upstream_group_on_repository_write, which looks up the upstream of every new fork.
CREATE INDEX IF NOT EXISTS repositories_repository_lower_idx
  ON public.repositories (lower(repository));
