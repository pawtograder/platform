-- 20261226110100_backfill_pending_fileless_submissions.sql
--
-- Marks historical fileless pull-request submissions ingestion_pending, so the student's PR panel
-- offers "Retry file sync" (auto-assignment and grading reminders already skip a fileless PR row,
-- 20261226110000 section 7). New PR submissions are marked by ingest_pr_submission (20261226110000)
-- from now on; this covers rows created before it.
--
-- A separate migration so it runs in its own transaction, after 20261226110000 has released the
-- ACCESS EXCLUSIVE lock its ALTER TABLE takes on public.submissions.
--
-- Which rows (all of them, or none: the function below is the single definition):
--   * a PR-mode submission (submitted_via = 'pr') in a class that is not archived, on an
--     assignment that is not archived, created within the last 365 days but at least 15 minutes
--     ago, not a staged regrade preview, ingestion_pending = false, no submission_files;
--   * and nothing has been graded on it: no grader_results row, no review_assignments row, and no
--     submission_reviews row with grading data. Marking a graded row pending would stop
--     submission_set_active, submission_promote_to_active and apply_deadline_regrade from
--     promoting it.
-- Autograder rows are left alone. A fileless one has no way to finish ingestion (only PR rows get
-- "Retry file sync"), so marking it pending would leave a student's active submission "syncing"
-- until their next push. Push-direct rows maintain ingestion_pending themselves.
-- Rows younger than 15 minutes are left alone because an edge function deployed before
-- 20261226110000 may still be writing their files: it would never clear the flag. Migrations run as
-- a Job beside the function rollout, so old and new code overlap for a few minutes.
-- At most 20,000 rows per call. A NOTICE reports how many were marked and how many matching rows
-- remain; to finish a larger backlog, run SELECT public._backfill_pending_fileless_submissions();
-- again as the service role.
--
-- Every row changed is recorded in public.submission_ingestion_pending_backfill. To undo exactly
-- this backfill (leaving alone rows a worker has since claimed or completed):
--
--   UPDATE public.submissions s
--   SET ingestion_pending = false
--   FROM public.submission_ingestion_pending_backfill b
--   WHERE b.submission_id = s.id
--     AND s.ingestion_pending = true
--     AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases l WHERE l.submission_id = s.id)
--     -- not a row a worker claimed and released partway (it may hold a partial file set):
--     AND (s.ingestion_claimed_at IS NULL
--          OR NOT EXISTS (SELECT 1 FROM public.submission_files f WHERE f.submission_id = s.id));
--
-- Each changed row fires the submissions audit and realtime broadcast triggers once.
-- tests/sql/submission-ingestion-leases.sql covers the selection rules.

SET LOCAL lock_timeout = '10s';

-- Audit of rows this backfill marked. No FK into submissions, so deleting a submission does not
-- need a new delete path; a row whose submission is gone is simply never matched by the undo.
CREATE TABLE IF NOT EXISTS public.submission_ingestion_pending_backfill (
  submission_id bigint PRIMARY KEY,
  marked_at timestamptz NOT NULL DEFAULT now(),
  migration text NOT NULL
);

COMMENT ON TABLE public.submission_ingestion_pending_backfill IS
  'Submissions that 20261226110100_backfill_pending_fileless_submissions.sql set ingestion_pending = true on (all had it false). Lets the backfill be undone precisely; see that migration''s header. Service role only.';

ALTER TABLE public.submission_ingestion_pending_backfill ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.submission_ingestion_pending_backfill FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.submission_ingestion_pending_backfill TO service_role;

DROP POLICY IF EXISTS "Service role manages the ingestion pending backfill audit" ON public.submission_ingestion_pending_backfill;
CREATE POLICY "Service role manages the ingestion pending backfill audit"
ON public.submission_ingestion_pending_backfill
AS PERMISSIVE
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

CREATE OR REPLACE FUNCTION public._backfill_pending_fileless_submissions(
  p_limit integer DEFAULT 20000
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit integer := GREATEST(0, COALESCE(p_limit, 20000));
  v_marked integer := 0;
  v_candidates bigint := 0;
BEGIN
  -- One candidate past the limit tells whether more remain.
  WITH candidates AS MATERIALIZED (
    SELECT s.id AS submission_id
    FROM public.submissions s
    JOIN public.assignments a ON a.id = s.assignment_id
    JOIN public.classes c ON c.id = a.class_id
    WHERE COALESCE(c.archived, false) = false
      AND a.archived_at IS NULL
      AND s.created_at >= now() - interval '365 days'
      AND s.created_at < now() - interval '15 minutes'
      AND s.ingestion_pending = false
      AND s.is_staged = false
      AND s.submitted_via = 'pr'
      AND NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM public.grader_results gr WHERE gr.submission_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM public.review_assignments ra WHERE ra.submission_id = s.id)
      AND NOT EXISTS (
        SELECT 1
        FROM public.submission_reviews sr
        WHERE sr.submission_id = s.id
          AND (
            sr.completed_at IS NOT NULL
            OR sr.completed_by IS NOT NULL
            OR sr.checked_at IS NOT NULL
            OR sr.checked_by IS NOT NULL
            OR sr.released = true
            OR sr.grader IS NOT NULL
            OR sr.meta_grader IS NOT NULL
            OR COALESCE(sr.tweak, 0) <> 0
            OR NULLIF(btrim(COALESCE(sr.tweak_note, '')), '') IS NOT NULL
            OR COALESCE(sr.total_score, 0) <> 0
            OR COALESCE(sr.total_autograde_score, 0) <> 0
            OR sr.per_student_grading_shared_base IS NOT NULL
            OR (sr.per_student_tweaks IS NOT NULL AND sr.per_student_tweaks NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
            OR (sr.per_student_tweak_notes IS NOT NULL AND sr.per_student_tweak_notes NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
            OR (sr.individual_scores IS NOT NULL AND sr.individual_scores NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
            OR (sr.per_student_grading_totals IS NOT NULL AND sr.per_student_grading_totals NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
            OR (sr.rubric_part_student_assignments IS NOT NULL AND sr.rubric_part_student_assignments NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
          )
      )
    ORDER BY s.id
    LIMIT v_limit + 1
  ),
  chosen AS (
    SELECT submission_id
    FROM candidates
    ORDER BY submission_id
    LIMIT v_limit
  ),
  marked AS (
    UPDATE public.submissions s
    SET ingestion_pending = true
    FROM chosen
    WHERE s.id = chosen.submission_id
      AND s.ingestion_pending = false
    RETURNING s.id
  ),
  audited AS (
    INSERT INTO public.submission_ingestion_pending_backfill (submission_id, migration)
    SELECT m.id, '20261226110100_backfill_pending_fileless_submissions'
    FROM marked m
    ON CONFLICT (submission_id) DO NOTHING
    RETURNING submission_id
  )
  SELECT (SELECT count(*) FROM marked), (SELECT count(*) FROM candidates)
  INTO v_marked, v_candidates;

  RAISE NOTICE 'ingestion pending backfill: marked % submission(s)%', v_marked,
    CASE
      WHEN v_candidates > v_limit THEN '; more remain, run public._backfill_pending_fileless_submissions() again'
      ELSE ''
    END;

  RETURN v_marked;
END;
$$;

COMMENT ON FUNCTION public._backfill_pending_fileless_submissions(integer) IS
  'Marks up to p_limit historical fileless PR submissions ingestion_pending and records them in submission_ingestion_pending_backfill. See 20261226110100_backfill_pending_fileless_submissions.sql for the selection rules and the undo statement.';

REVOKE ALL ON FUNCTION public._backfill_pending_fileless_submissions(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._backfill_pending_fileless_submissions(integer) TO service_role;

SELECT public._backfill_pending_fileless_submissions(20000);
