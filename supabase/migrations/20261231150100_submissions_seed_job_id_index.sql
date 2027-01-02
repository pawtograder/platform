-- Partial index on public.submissions(seed_job_id) for seed grading lookups
-- (#1278, split out of 20261231150000_group_split_grading_continuity_schema.sql).
--
-- Isolated in its own migration because migrate.sh runs each file in one transaction, where
-- CREATE INDEX CONCURRENTLY is not allowed. A plain build holds a SHARE lock on submissions
-- (reads continue; writes wait only for the build, not for the surrounding DDL or functions).
--
-- On a large production database, an operator can pre-create this index without blocking writes,
-- making this migration a no-op:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_submissions_seed_job_id
--     ON public.submissions (seed_job_id) WHERE seed_job_id IS NOT NULL;
-- Verify pg_index.indisvalid = true afterwards: a failed concurrent build leaves an INVALID index
-- with this name, which IF NOT EXISTS would keep.
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_submissions_seed_job_id
  ON public.submissions (seed_job_id) WHERE seed_job_id IS NOT NULL;
