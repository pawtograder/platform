-- Finalize repo_slug NOT NULL and drop legacy group-name uniqueness constraints (#1278, PR 1).
--
-- Because assignment_groups_repo_slug_not_null was already validated in 20261231130400, PostgreSQL 12+
-- promotes repo_slug to SET NOT NULL via catalog metadata with ZERO table scan. All statements here
-- are metadata-only (sub-10ms ACCESS EXCLUSIVE lock).
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.assignment_groups ALTER COLUMN repo_slug SET NOT NULL;
ALTER TABLE public.assignment_groups DROP CONSTRAINT IF EXISTS assignment_groups_repo_slug_not_null;
-- validate_assignment_group_name always replaces this. The default only makes the column optional
-- for inserts in the generated TypeScript types.
ALTER TABLE public.assignment_groups ALTER COLUMN repo_slug SET DEFAULT '';

ALTER TABLE public.assignment_groups DROP CONSTRAINT IF EXISTS unique_assignment_group_name;
DROP INDEX IF EXISTS public.unique_assignment_group_name;
DROP INDEX IF EXISTS public.unique_assignment_groups_name_assignment_id;
