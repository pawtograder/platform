-- Separate migration for historical fileless-submission backfill so it runs in its own
-- transaction AFTER 20261223150000_grading_automation_profiles_and_reminders.sql has released
-- its ACCESS EXCLUSIVE lock from ALTER TABLE public.submissions.
--
-- Bounded to active (non-archived) classes and non-archived assignments because grading
-- automation and reminders skip archived classes/assignments, avoiding unnecessary scans over
-- historical archived terms.
--
-- Marks:
--   1. Fileless PR-mode submissions (including already-assigned ones so the student panel exposes
--      "Retry file sync" and reminders wait until files arrive, while preserving existing reviews).
--   2. Legacy fileless autograder workflow submissions (run_number > 0 on code assignments — e.g.
--      failed clones or missing-required-files ret_code = 101 rejections created before
--      ingestion_pending was set, including already-assigned ones so grading reminders do not
--      nag graders for uninspectable fileless work, while preserving existing reviews). Push-direct
--      submissions (run_number = 0, submitted_via = 'git') already maintain ingestion_pending as
--      their authoritative marker and are intentionally excluded.
SET lock_timeout = '5s';

UPDATE public.submissions s
SET ingestion_pending = true
FROM public.assignments a
JOIN public.classes c
  ON c.id = a.class_id
 AND COALESCE(c.archived, false) = false
WHERE a.id = s.assignment_id
  AND a.archived_at IS NULL
  AND s.ingestion_pending = false
  AND (
    s.submitted_via = 'pr'
    OR (
      a.assignment_type::text = 'code'
      AND a.repo_mode::text IS DISTINCT FROM 'no_submission'
      AND COALESCE(s.run_number, 0) > 0
      AND s.submitted_via IS DISTINCT FROM 'manual'
      AND s.submitted_via IS DISTINCT FROM 'upload'
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.submission_files sf
    WHERE sf.submission_id = s.id
  );
