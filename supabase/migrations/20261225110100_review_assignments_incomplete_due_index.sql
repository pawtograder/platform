-- Partial index for the grading reminder scans added by
-- 20261225110000_grading_automation_profiles_and_reminders.sql: process_course_grading_reminders
-- and get_course_grading_reminder_summary look up incomplete review_assignments by class and due
-- date.
--
-- It has its own migration because migrate.sh runs each file in one transaction, where CREATE
-- INDEX CONCURRENTLY is not allowed. A plain build holds a SHARE lock on review_assignments, which
-- blocks writes until the file commits. Inside the grading automation migration that lock would
-- last until all of that migration's DDL had run; here it lasts only as long as the build.
-- lock_timeout bounds the wait for the lock, not the build.
--
-- If review_assignments is large, an operator can build the index first without blocking writes,
-- and this file then does nothing:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_review_assignments_incomplete_class_due
--     ON public.review_assignments (class_id, due_date) WHERE completed_at IS NULL;
-- Check pg_index.indisvalid afterwards: a failed concurrent build leaves an invalid index with
-- this name, which IF NOT EXISTS would keep.
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_review_assignments_incomplete_class_due
  ON public.review_assignments (class_id, due_date)
  WHERE completed_at IS NULL;
