-- Validation and unique indexes on public.assignment_groups (#1278, PR 1).
--
-- Isolated in its own migration because migrate.sh runs each file in one transaction, where
-- CREATE UNIQUE INDEX CONCURRENTLY is not allowed. VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE
-- (reads and writes continue). A plain index build holds SHARE (reads continue; writes wait only for
-- the build).
--
-- On a large production database, an operator can pre-create all three unique indexes without blocking
-- writes, making the index statements below no-ops:
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS unique_active_assignment_group_name
--     ON public.assignment_groups (assignment_id, name) WHERE archived_at IS NULL;
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS unique_active_assignment_group_name_lower
--     ON public.assignment_groups (assignment_id, lower(name)) WHERE archived_at IS NULL;
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS unique_assignment_group_repo_slug_lower
--     ON public.assignment_groups (assignment_id, lower(repo_slug));
-- Verify pg_index.indisvalid = true for all three indexes before running migrations: a failed
-- concurrent build leaves an INVALID index with the same name, which IF NOT EXISTS would keep.
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.assignment_groups
  VALIDATE CONSTRAINT assignment_groups_repo_slug_not_null;

-- Names are unique among active groups only.
CREATE UNIQUE INDEX IF NOT EXISTS unique_active_assignment_group_name
  ON public.assignment_groups (assignment_id, name) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS unique_active_assignment_group_name_lower
  ON public.assignment_groups (assignment_id, lower(name)) WHERE archived_at IS NULL;
-- After the name indexes: Postgres checks unique indexes in the order they were created, so inserting a
-- duplicate name reports the name and not the slug.
CREATE UNIQUE INDEX IF NOT EXISTS unique_assignment_group_repo_slug_lower
  ON public.assignment_groups (assignment_id, lower(repo_slug));
