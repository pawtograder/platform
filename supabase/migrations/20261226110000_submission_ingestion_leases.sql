-- Submission ingestion leases, deferred activation and the storage-deletion outbox.
--
-- Split out of the unmerged commit 46dbee8f ("Address final Codex review findings on grading
-- automation and ingestion"); see the PR description for what was ported and what was left out.
--
-- What this migration does:
--   1. submissions gains four columns:
--        activate_on_ingestion_complete  the row should become the active submission once its
--                                        files have landed (deferred activation);
--        ingestion_leased_at             mirror of the live lease's heartbeat, for the UI;
--        ingestion_claimed_at            when this migration's code first held a lease on the row;
--                                        never cleared, so clear_stale_ingestion_pending (item 12)
--                                        can tell rows older code wrote from rows a worker gave up on;
--        staff_triggered                 the run was started by staff, kept so a retry of the same
--                                        run attempt keeps the staff bypasses.
--   2. submission_ingestion_leases: one row per submission whose files a worker is writing. The
--      lease token fences every write, so a worker that lost its lease can neither add files to
--      nor delete files from the submission. A lease is live for 120 seconds after its last
--      heartbeat; workers renew every 30 seconds. A killed worker therefore blocks retries for at
--      most two minutes (the commit this was ported from used 15 minutes).
--   3. pending_storage_deletions: an outbox of Storage keys whose submission_files rows were
--      deleted in the same transaction, so a Storage failure after the commit never loses a key.
--   4. The lease RPCs (service_role only): create_submission_with_ingestion_lease,
--      claim/renew/release/complete_submission_ingestion_lease, insert_submission_file_with_lease,
--      delete_submission_files_with_lease, delete_rejected_submission_with_lease and
--      record_missing_required_files_rejection. list_live_deferred_replacement_submissions is
--      callable by graders and review managers.
--   5. ingest_pr_submission (the 9-argument signature, still the only overload) marks every new
--      PR submission ingestion_pending until its files land. When a fully ingested active
--      submission already exists, the new row is inserted inactive and activated on completion,
--      so the old one stays gradable meanwhile. #1537's groups-only check is kept.
--   6. submission_set_active refuses a submission whose files are still being ingested, an upload
--      with no files and a rejected push-direct row, and a manual activation cancels any deferred
--      activation of a sibling. It returns FALSE, for staff too, on an individual submission whose
--      student has joined a group, where staging's trg_guard_individual_active_when_in_group
--      raised check_violation.
--   7. The auto-assign engine, its coverage RPC and the cron selector skip a submission that is not
--      ready to grade (_submission_review_unready_reason, the rule of item 9): among others an
--      upload or pull-request submission with no submission_files rows, including rows created
--      before this migration.
--   8. delete_assignment_with_all_data and cleanup_individual_repositories_for_assignment delete
--      submission_ingestion_leases rows (a NO ACTION FK into submissions) before the submissions.
--   9. A review is not assigned on a submission that is not ready to grade
--      (_submission_review_unready_reason): bulk_assign_reviews skips and reports the draft, and a
--      trigger refuses a direct insert by a signed-in user (Assign Single Review). The trigger is in
--      20261226110050, its own transaction, so while this file holds submissions it takes no lock
--      on review_assignments that conflicts with writers (validating the LANGUAGE sql cron
--      selector's body takes ACCESS SHARE, which conflicts only with ACCESS EXCLUSIVE).
--  10. A pg_cron job calls the pending-storage-deletions-drain edge function every 15 minutes to
--      remove the Storage objects a worker left queued. Deploy: the edge function ships with the
--      others (supabase/config.toml); it needs only EDGE_FUNCTION_SECRET, SUPABASE_URL and
--      SUPABASE_SERVICE_ROLE_KEY.
--  11. A trigger refuses a signed-in user's update of ingestion_pending,
--      activate_on_ingestion_complete, ingestion_leased_at, ingestion_claimed_at or
--      staff_triggered; only the ingestion paths change them.
--  12. clear_stale_ingestion_pending finishes pull-request submissions that an edge function
--      deployed before this migration left pending with their files written. It takes only rows
--      no lease was ever claimed on (ingestion_claimed_at IS NULL), so a row this migration's code
--      released with partial files stays pending and retryable. The drain cron of item 10 calls it.
--
-- Deploy order. migrate.sh runs each file with psql --single-transaction, as a Job beside the
-- edge-function rollout, so old and new code overlap for a few minutes either way:
--   * new functions before this migration: autograder-create-submission, github-repo-webhook and
--     pr-link-confirm answer 503 ("Pawtograder is being updated") when a lease RPC or column is
--     missing, without recording a workflow error, and send a throttled Sentry warning. EventBridge
--     redelivers; pawtograder/assignment-action retries a 5xx for about 40 seconds (five attempts),
--     so a run that keeps meeting the 503 fails and the student re-runs it;
--   * old functions after this migration: an older PR worker leaves its row pending; item 12 finishes
--     it within 15 to 30 minutes once the drain function is live, or at once with
--     SELECT public.clear_stale_ingestion_pending(); as the service role, repeated until it returns
--     0 (at most 100 rows per call). This holds however long
--     old functions keep running (a failed rollout that helm rolls back leaves them running against
--     this schema), because the sweep keys on the claim marker, not on the time;
--   * a new pr-link-confirm or webhook before this migration calls the old ingest_pr_submission,
--     which inserts the row active and not pending, then answers 503 at the claim. A webhook
--     redelivery repairs it; a confirm the student does not repeat leaves it active with no files
--     (second query below);
--   * the backfill (20261226110100) skips rows younger than 15 minutes, which an older worker may
--     still be writing.
-- After rollout, run two read-only queries.
-- (1) Rows older code left pending with files. Should return no rows older than about 30 minutes:
--   SELECT s.id, s.created_at, s.is_active, s.activate_on_ingestion_complete
--   FROM public.submissions s
--   WHERE s.submitted_via = 'pr'
--     AND s.created_at > now() - interval '2 days'
--     AND s.ingestion_pending
--     AND s.ingestion_claimed_at IS NULL
--     AND EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
--     AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases l WHERE l.submission_id = s.id)
--   ORDER BY s.created_at;
-- (2) Active PR rows with no files that are neither pending nor backfilled. Should return no rows:
--   SELECT s.id, s.created_at, s.assignment_id, s.profile_id, s.assignment_group_id, s.pr_number
--   FROM public.submissions s
--   WHERE s.submitted_via = 'pr'
--     AND s.created_at > now() - interval '2 days'
--     AND s.is_active
--     AND NOT s.ingestion_pending
--     AND NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
--     AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_pending_backfill b WHERE b.submission_id = s.id)
--   ORDER BY s.created_at;
--   For any it lists, once they are 15 minutes old, run SELECT public._backfill_pending_fileless_submissions();
--   as the service role: it marks them pending and records them, and the PR panel then offers
--   "Retry file sync". A webhook redelivery or the student's next push also repairs them.
--
-- Lock order for anything that changes which submission is active, shared with
-- submission_promote_to_active and promote_push_direct_submission (20261223200000):
--   promote advisory lock -> submission_ordinal_counters row -> target submission -> other rows.
-- ingest_pr_submission takes its own advisory lock, then the counter row, before it touches any
-- submission. Lease functions lock the submission row before the lease row.
--
-- The backfill of fileless submissions is a separate migration
-- (20261226110100_backfill_pending_fileless_submissions.sql) so it runs after this file's ALTER
-- TABLE has released its ACCESS EXCLUSIVE lock on submissions.

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- 1. submissions columns
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.submissions
  ADD COLUMN IF NOT EXISTS activate_on_ingestion_complete boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ingestion_leased_at timestamptz,
  ADD COLUMN IF NOT EXISTS ingestion_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS staff_triggered boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.submissions.activate_on_ingestion_complete IS
  'Set on a new submission whose files are still being ingested. complete_submission_ingestion_lease makes it the active submission unless a newer one is already active. A manual submission_set_active on a sibling clears it.';
COMMENT ON COLUMN public.submissions.ingestion_leased_at IS
  'Heartbeat of the live submission_ingestion_leases row, mirrored for the UI (updated at most every 30 seconds). NULL when no worker holds a lease.';
COMMENT ON COLUMN public.submissions.ingestion_claimed_at IS
  'When an ingestion lease was first taken on this row (create_submission_with_ingestion_lease or claim_submission_ingestion_lease). Never cleared. NULL means no worker running 20261226110000''s code has written its files, which is how clear_stale_ingestion_pending tells a row older code wrote from one a worker released halfway.';
COMMENT ON COLUMN public.submissions.staff_triggered IS
  'The grading run that created this submission was started by staff. autograder-create-submission reads it on a retry of the same run attempt, after the check run''s triggered_by marker has been consumed.';

-- ---------------------------------------------------------------------------------------------
-- 2. submission_ingestion_leases
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.submission_ingestion_leases (
  submission_id bigint PRIMARY KEY REFERENCES public.submissions(id) ON DELETE NO ACTION,
  lease_token uuid NOT NULL,
  leased_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.submission_ingestion_leases IS
  'One row per submission whose files a worker (autograder-create-submission, or the PR webhook / pr-link-confirm) is writing. Live for 120 seconds after leased_at. NO ACTION FK into submissions: delete paths clear it explicitly (scripts/CheckDeletePaths.ts).';

ALTER TABLE public.submission_ingestion_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.submission_ingestion_leases FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.submission_ingestion_leases TO service_role;

DROP POLICY IF EXISTS "Service role manages submission ingestion leases" ON public.submission_ingestion_leases;
CREATE POLICY "Service role manages submission ingestion leases"
ON public.submission_ingestion_leases
AS PERMISSIVE
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

-- ---------------------------------------------------------------------------------------------
-- 3. pending_storage_deletions (outbox)
-- ---------------------------------------------------------------------------------------------
-- submission_id_ref has no FK: the submission is gone by the time the row is drained.
CREATE TABLE IF NOT EXISTS public.pending_storage_deletions (
  id bigserial PRIMARY KEY,
  submission_id_ref bigint NOT NULL,
  bucket text NOT NULL,
  storage_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.pending_storage_deletions IS
  'Storage objects whose submission_files rows were deleted. Written in the same transaction as the delete (delete_rejected_submission_with_lease), removed once the Storage delete succeeds, by the worker or the pending-storage-deletions-drain cron (section 10). Service role only.';

CREATE INDEX IF NOT EXISTS idx_pending_storage_deletions_submission_id_ref
  ON public.pending_storage_deletions (submission_id_ref);

CREATE INDEX IF NOT EXISTS idx_pending_storage_deletions_created_at
  ON public.pending_storage_deletions (created_at);

ALTER TABLE public.pending_storage_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.pending_storage_deletions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pending_storage_deletions TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.pending_storage_deletions_id_seq TO service_role;

DROP POLICY IF EXISTS "Service role manages pending storage deletions" ON public.pending_storage_deletions;
CREATE POLICY "Service role manages pending storage deletions"
ON public.pending_storage_deletions
AS PERMISSIVE
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

-- ---------------------------------------------------------------------------------------------
-- 4. Lease RPCs
-- ---------------------------------------------------------------------------------------------

-- Inserts an autograder submission inactive and ingestion_pending, and its lease, in one
-- transaction. complete_submission_ingestion_lease activates it once its files are written and
-- every rejection check has passed, so a rejected or crashed run never displaces the student's
-- current active submission. A run missing required files is the exception: as on staging it
-- becomes the active submission, with a score of 0 (record_missing_required_files_rejection).
-- The insert hook (submissions_insert_hook_optimized) still assigns the ordinal, takes the counter
-- row lock and refuses an individual row for a student in a group.
CREATE OR REPLACE FUNCTION public.create_submission_with_ingestion_lease(
  p_assignment_id bigint,
  p_class_id bigint,
  p_repository text,
  p_repository_id bigint,
  p_sha text,
  p_run_number bigint,
  p_run_attempt bigint,
  p_lease_token uuid,
  p_profile_id uuid DEFAULT NULL,
  p_assignment_group_id bigint DEFAULT NULL,
  p_repository_check_run_id bigint DEFAULT NULL,
  p_is_not_graded boolean DEFAULT false,
  p_staff_triggered boolean DEFAULT false,
  p_is_staged boolean DEFAULT false,
  p_staged_generation integer DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submission_id bigint;
  v_is_staged boolean;
BEGIN
  IF p_lease_token IS NULL THEN
    RAISE EXCEPTION 'p_lease_token is required' USING ERRCODE = '22004';
  END IF;

  -- 20261213120400's GUC: the insert hook leaves NEW.is_active = false and demotes nothing.
  PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', 'on', true);

  INSERT INTO public.submissions (
    profile_id,
    assignment_group_id,
    assignment_id,
    repository,
    repository_id,
    sha,
    run_number,
    run_attempt,
    class_id,
    repository_check_run_id,
    is_not_graded,
    is_staged,
    staged_generation,
    is_active,
    ingestion_pending,
    ingestion_leased_at,
    ingestion_claimed_at,
    staff_triggered
  ) VALUES (
    p_profile_id,
    p_assignment_group_id,
    p_assignment_id,
    p_repository,
    p_repository_id,
    p_sha,
    p_run_number,
    p_run_attempt,
    p_class_id,
    p_repository_check_run_id,
    COALESCE(p_is_not_graded, false),
    COALESCE(p_is_staged, false),
    p_staged_generation,
    false,
    true,
    now(),
    now(),
    COALESCE(p_staff_triggered, false)
  )
  RETURNING id, is_staged INTO v_submission_id, v_is_staged;

  PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', '', true);

  -- The insert hook can turn a run into a staged regrade preview; a preview and a NOT-GRADED run
  -- never activate on their own.
  IF NOT COALESCE(p_is_not_graded, false) AND NOT v_is_staged THEN
    UPDATE public.submissions
    SET activate_on_ingestion_complete = true
    WHERE id = v_submission_id;
  END IF;

  INSERT INTO public.submission_ingestion_leases (submission_id, lease_token, leased_at)
  VALUES (v_submission_id, p_lease_token, now());

  RETURN v_submission_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer) TO service_role;

-- Claims the ingestion lease of an existing submission. Returns:
--   'missing'           the submission does not exist;
--   'already_complete'  ingestion finished (not pending, and files exist); nothing to do;
--   'in_progress'       another worker's lease is live (heartbeat within p_stale_after_seconds);
--   'reclaimed'         a stale lease was taken over;
--   'claimed'           a new lease was created.
-- A row that is not pending but has no files (created before PR rows were marked pending, or a
-- failed clone) is claimable, so a retry can repair it. A claim marks the submission
-- ingestion_pending unless something already depends on it: it is active, or it has grader
-- results, artifacts, review assignments or a submission review with grading data (the rules of
-- autograder-create-submission's preserveExistingGradingData and of the 20261226110100 backfill).
-- Such a row is repaired in place and never becomes unready: if the repair finds no files, the
-- release leaves it as it was, instead of pending with no way to finish.
-- Every claim sets ingestion_claimed_at the first time; nothing clears it, so
-- clear_stale_ingestion_pending never finishes a row a worker released with partial files.
CREATE OR REPLACE FUNCTION public.claim_submission_ingestion_lease(
  p_submission_id bigint,
  p_lease_token uuid,
  p_stale_after_seconds integer DEFAULT 120
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pending boolean;
  v_active boolean;
  v_mark_pending boolean;
  v_leased_at timestamptz;
BEGIN
  IF p_lease_token IS NULL THEN
    RAISE EXCEPTION 'p_lease_token is required' USING ERRCODE = '22004';
  END IF;

  SELECT s.ingestion_pending, s.is_active
  INTO v_pending, v_active
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  IF NOT COALESCE(v_pending, false)
     AND EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = p_submission_id) THEN
    RETURN 'already_complete';
  END IF;

  v_mark_pending := COALESCE(v_pending, false) OR NOT (
    COALESCE(v_active, false)
    OR EXISTS (SELECT 1 FROM public.grader_results gr WHERE gr.submission_id = p_submission_id)
    OR EXISTS (SELECT 1 FROM public.submission_artifacts sa WHERE sa.submission_id = p_submission_id)
    OR EXISTS (SELECT 1 FROM public.review_assignments ra WHERE ra.submission_id = p_submission_id)
    OR EXISTS (
      SELECT 1
      FROM public.submission_reviews sr
      WHERE sr.submission_id = p_submission_id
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
  );

  SELECT l.leased_at
  INTO v_leased_at
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_leased_at > now() - make_interval(secs => GREATEST(1, COALESCE(p_stale_after_seconds, 120))) THEN
      RETURN 'in_progress';
    END IF;

    UPDATE public.submission_ingestion_leases
    SET lease_token = p_lease_token,
        leased_at = now()
    WHERE submission_id = p_submission_id;

    UPDATE public.submissions
    SET ingestion_pending = v_mark_pending,
        ingestion_leased_at = now(),
        ingestion_claimed_at = COALESCE(ingestion_claimed_at, now())
    WHERE id = p_submission_id;

    RETURN 'reclaimed';
  END IF;

  INSERT INTO public.submission_ingestion_leases (submission_id, lease_token, leased_at)
  VALUES (p_submission_id, p_lease_token, now());

  UPDATE public.submissions
  SET ingestion_pending = v_mark_pending,
      ingestion_leased_at = now(),
      ingestion_claimed_at = COALESCE(ingestion_claimed_at, now())
  WHERE id = p_submission_id;

  RETURN 'claimed';
END;
$$;

REVOKE ALL ON FUNCTION public.claim_submission_ingestion_lease(bigint, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_submission_ingestion_lease(bigint, uuid, integer) TO service_role;

-- Heartbeat. Returns false when p_lease_token no longer holds the lease.
CREATE OR REPLACE FUNCTION public.renew_submission_ingestion_lease(
  p_submission_id bigint,
  p_lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  -- Submission row before lease row, the same order as claim/complete/release.
  PERFORM 1
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.submission_ingestion_leases
  SET leased_at = now()
  WHERE submission_id = p_submission_id
    AND lease_token = p_lease_token;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RETURN false;
  END IF;

  -- Mirror at most every 30 seconds: each submissions update writes an audit row and a realtime
  -- broadcast.
  UPDATE public.submissions
  SET ingestion_leased_at = now()
  WHERE id = p_submission_id
    AND (ingestion_leased_at IS NULL OR ingestion_leased_at < now() - interval '30 seconds');

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.renew_submission_ingestion_lease(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renew_submission_ingestion_lease(bigint, uuid) TO service_role;

-- Gives the lease up after a recoverable failure so a retry can claim it at once. The submission
-- keeps its ingestion_pending value (claim set it, or left an active or graded row not pending) and
-- its ingestion_claimed_at. Returns false when p_lease_token no longer holds the lease.
CREATE OR REPLACE FUNCTION public.release_submission_ingestion_lease(
  p_submission_id bigint,
  p_lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR NO KEY UPDATE;

  DELETE FROM public.submission_ingestion_leases
  WHERE submission_id = p_submission_id
    AND lease_token = p_lease_token;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.submissions
  SET ingestion_leased_at = NULL
  WHERE id = p_submission_id
    AND ingestion_leased_at IS NOT NULL;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.release_submission_ingestion_lease(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_submission_ingestion_lease(bigint, uuid) TO service_role;

-- Finishes ingestion: verifies and deletes the lease, clears ingestion_pending and, when
-- p_activate_if_latest and the row carries activate_on_ingestion_complete, makes it the active
-- submission unless
--   * a newer submission (higher ordinal) of the same submitter is already active and fully
--     ingested (for a PR row, only a newer row of the same PR counts: the confirmed PR wins);
--   * it is a PR row whose link is no longer the confirmed one;
--   * it is an individual row and the student has since joined a group.
-- Returns false when p_lease_token no longer holds the lease; the caller must treat the work as
-- lost.
CREATE OR REPLACE FUNCTION public.complete_submission_ingestion_lease(
  p_submission_id bigint,
  p_lease_token uuid,
  p_activate_if_latest boolean DEFAULT true
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub record;
  v_token uuid;
  v_submitter text;
  v_counter_group_id bigint;
  v_counter_profile_id uuid;
  v_may_activate boolean := false;
  v_pr_link_confirmed boolean := true;
  v_in_group boolean := false;
  v_newer_active_exists boolean := false;
  v_activated boolean := false;
  r record;
BEGIN
  -- Unlocked read for the submitter key, so the advisory and counter locks are taken before the
  -- row lock (see the lock order in the header).
  SELECT s.assignment_id, s.profile_id, s.assignment_group_id, s.is_not_graded, s.is_staged
  INTO v_sub
  FROM public.submissions s
  WHERE s.id = p_submission_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  v_may_activate := COALESCE(p_activate_if_latest, false)
    AND NOT COALESCE(v_sub.is_not_graded, false)
    AND NOT COALESCE(v_sub.is_staged, false)
    AND (v_sub.assignment_group_id IS NOT NULL OR v_sub.profile_id IS NOT NULL);

  IF v_may_activate THEN
    v_submitter := coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text);
    PERFORM pg_advisory_xact_lock(
      hashtextextended('promote_push_direct_submission:' || v_sub.assignment_id::text || ':' || v_submitter, 0)
    );

    IF v_sub.assignment_group_id IS NOT NULL THEN
      v_counter_group_id := v_sub.assignment_group_id;
      v_counter_profile_id := '00000000-0000-0000-0000-000000000000'::uuid;
    ELSE
      v_counter_group_id := 0;
      v_counter_profile_id := v_sub.profile_id;
    END IF;

    INSERT INTO public.submission_ordinal_counters
      (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (v_sub.assignment_id, v_counter_group_id, v_counter_profile_id, 1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;

    PERFORM 1
    FROM public.submission_ordinal_counters
    WHERE assignment_id = v_sub.assignment_id
      AND assignment_group_id = v_counter_group_id
      AND profile_id = v_counter_profile_id
    FOR UPDATE;
  END IF;

  SELECT s.id, s.assignment_id, s.profile_id, s.assignment_group_id, s.is_active, s.is_not_graded,
         s.is_staged, s.ordinal, s.activate_on_ingestion_complete, s.submitted_via, s.repository,
         s.pr_number
  INTO v_sub
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT l.lease_token
  INTO v_token
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND OR v_token IS DISTINCT FROM p_lease_token THEN
    RETURN false;
  END IF;

  DELETE FROM public.submission_ingestion_leases
  WHERE submission_id = p_submission_id;

  IF v_may_activate
     AND COALESCE(v_sub.activate_on_ingestion_complete, false)
     AND NOT COALESCE(v_sub.is_active, false)
     AND NOT COALESCE(v_sub.is_not_graded, false)
     AND NOT COALESCE(v_sub.is_staged, false) THEN

    IF v_sub.submitted_via = 'pr' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.submission_pr_links l
        WHERE l.assignment_id = v_sub.assignment_id
          AND l.pr_repo = v_sub.repository
          AND l.pr_number = v_sub.pr_number
          AND l.confirmed = true
          AND (
            (v_sub.assignment_group_id IS NOT NULL AND l.assignment_group_id = v_sub.assignment_group_id)
            OR (v_sub.assignment_group_id IS NULL AND l.profile_id = v_sub.profile_id AND l.assignment_group_id IS NULL)
          )
      ) INTO v_pr_link_confirmed;
    END IF;

    IF v_sub.assignment_group_id IS NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_id = v_sub.assignment_id
          AND agm.profile_id = v_sub.profile_id
      ) INTO v_in_group;
    END IF;

    IF v_pr_link_confirmed AND NOT v_in_group THEN
      -- A newer row that is itself still pending with a deferred activation does not block: it
      -- activates on its own if it completes, and this one should be active until then.
      SELECT EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.assignment_id = v_sub.assignment_id
          AND (
            (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
            OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
          )
          AND s.is_active = true
          AND s.id <> p_submission_id
          AND (
            COALESCE(s.ingestion_pending, false) = false
            OR COALESCE(s.activate_on_ingestion_complete, false) = false
          )
          AND (
            v_sub.submitted_via IS DISTINCT FROM 'pr'
            OR (s.repository = v_sub.repository AND s.pr_number = v_sub.pr_number)
          )
          AND (
            COALESCE(s.ordinal, 0) > COALESCE(v_sub.ordinal, 0)
            OR (COALESCE(s.ordinal, 0) = COALESCE(v_sub.ordinal, 0) AND s.id > p_submission_id)
          )
      ) INTO v_newer_active_exists;

      IF NOT v_newer_active_exists THEN
        UPDATE public.submissions s
        SET is_active = false
        WHERE s.assignment_id = v_sub.assignment_id
          AND (
            (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
            OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
          )
          AND s.is_active = true
          AND s.id <> p_submission_id;

        IF v_sub.assignment_group_id IS NOT NULL THEN
          -- Same demotion of members' individual rows as submissions_insert_hook_optimized.
          FOR r IN (
            WITH demoted AS (
              UPDATE public.submissions s
              SET is_active = false
              FROM public.assignment_groups_members agm
              WHERE agm.assignment_id = v_sub.assignment_id
                AND agm.assignment_group_id = v_sub.assignment_group_id
                AND s.assignment_id = v_sub.assignment_id
                AND s.profile_id = agm.profile_id
                AND s.assignment_group_id IS NULL
                AND s.is_active = true
              RETURNING s.profile_id
            )
            SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
            FROM demoted d
            JOIN public.gradebook_column_students gcs ON gcs.student_id = d.profile_id
            JOIN public.gradebook_columns gc
              ON gc.id = gcs.gradebook_column_id
             AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[v_sub.assignment_id]::bigint[])
          ) LOOP
            PERFORM public.enqueue_gradebook_row_recalculation(
              r.class_id, r.gradebook_id, r.student_id, r.is_private, 'group_submission_demote_individual', NULL
            );
          END LOOP;
        END IF;

        v_activated := true;
      END IF;
    END IF;
  END IF;

  UPDATE public.submissions
  SET ingestion_pending = false,
      ingestion_leased_at = NULL,
      activate_on_ingestion_complete = false,
      is_active = CASE WHEN v_activated THEN true ELSE is_active END
  WHERE id = p_submission_id;

  -- Once this row is (or stays) the active one, older rows of the same submitter (and, for a PR
  -- row, rows of other PRs) must not activate later and override it.
  IF v_may_activate AND (v_activated OR COALESCE(v_sub.is_active, false)) AND v_pr_link_confirmed THEN
    UPDATE public.submissions s
    SET activate_on_ingestion_complete = false
    WHERE s.assignment_id = v_sub.assignment_id
      AND (
        (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
        OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
      )
      AND s.id <> p_submission_id
      AND s.activate_on_ingestion_complete = true
      AND (
        COALESCE(s.ordinal, 0) < COALESCE(v_sub.ordinal, 0)
        OR (COALESCE(s.ordinal, 0) = COALESCE(v_sub.ordinal, 0) AND s.id < p_submission_id)
        OR (
          v_sub.submitted_via = 'pr'
          AND (s.repository IS DISTINCT FROM v_sub.repository OR s.pr_number IS DISTINCT FROM v_sub.pr_number)
        )
      );
  END IF;

  -- A submission that just became gradable may be due for auto-assignment now, even when the
  -- policy's next_check_at was deferred. Skip a policy row the engine is updating right now
  -- rather than wait on it; that run re-reads the submissions anyway.
  IF v_activated OR COALESCE(v_sub.is_active, false) THEN
    UPDATE public.assignment_grading_policies gp
    SET next_check_at = NULL
    WHERE gp.assignment_id IN (
      SELECT p.assignment_id
      FROM public.assignment_grading_policies p
      WHERE p.assignment_id = v_sub.assignment_id
        AND p.enabled = true
        AND p.next_check_at IS NOT NULL
      FOR UPDATE SKIP LOCKED
    );
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_submission_ingestion_lease(bigint, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_submission_ingestion_lease(bigint, uuid, boolean) TO service_role;

-- Inserts one submission_files row if p_lease_token still holds the lease. Returns false (and
-- inserts nothing) when it does not. Each call doubles as a heartbeat, throttled to 30 seconds.
CREATE OR REPLACE FUNCTION public.insert_submission_file_with_lease(
  p_submission_id bigint,
  p_lease_token uuid,
  p_name text,
  p_class_id bigint,
  p_is_binary boolean,
  p_file_size bigint,
  p_profile_id uuid DEFAULT NULL,
  p_assignment_group_id bigint DEFAULT NULL,
  p_contents text DEFAULT NULL,
  p_mime_type text DEFAULT NULL,
  p_storage_key text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub_leased_at timestamptz;
  v_leased_at timestamptz;
BEGIN
  SELECT s.ingestion_leased_at
  INTO v_sub_leased_at
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT l.leased_at
  INTO v_leased_at
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
    AND l.lease_token = p_lease_token
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_leased_at < now() - interval '30 seconds' THEN
    UPDATE public.submission_ingestion_leases
    SET leased_at = now()
    WHERE submission_id = p_submission_id;
  END IF;

  IF v_sub_leased_at IS NULL OR v_sub_leased_at < now() - interval '30 seconds' THEN
    UPDATE public.submissions
    SET ingestion_leased_at = now()
    WHERE id = p_submission_id;
  END IF;

  INSERT INTO public.submission_files (
    submission_id,
    name,
    profile_id,
    assignment_group_id,
    contents,
    class_id,
    is_binary,
    file_size,
    mime_type,
    storage_key
  ) VALUES (
    p_submission_id,
    p_name,
    p_profile_id,
    p_assignment_group_id,
    p_contents,
    p_class_id,
    COALESCE(p_is_binary, false),
    p_file_size,
    p_mime_type,
    p_storage_key
  );

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.insert_submission_file_with_lease(bigint, uuid, text, bigint, boolean, bigint, uuid, bigint, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insert_submission_file_with_lease(bigint, uuid, text, bigint, boolean, bigint, uuid, bigint, text, text, text) TO service_role;

-- Deletes a submission's partial submission_files rows under the lease, before a retry writes
-- them again. With p_clear_workflow_run_errors it also deletes the submission's
-- workflow_run_error rows, and refuses (check_violation) if the submission carries any grading
-- data: grader results, artifacts, review assignments, a started or released review, or active
-- state. The caller removes the Storage objects afterwards. Returns false when p_lease_token no
-- longer holds the lease.
CREATE OR REPLACE FUNCTION public.delete_submission_files_with_lease(
  p_submission_id bigint,
  p_lease_token uuid,
  p_clear_workflow_run_errors boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_active boolean;
BEGIN
  SELECT s.is_active
  INTO v_is_active
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
    AND l.lease_token = p_lease_token
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF COALESCE(p_clear_workflow_run_errors, false) AND (
    COALESCE(v_is_active, false)
    OR EXISTS (SELECT 1 FROM public.grader_results gr WHERE gr.submission_id = p_submission_id)
    OR EXISTS (SELECT 1 FROM public.submission_artifacts sa WHERE sa.submission_id = p_submission_id)
    OR EXISTS (SELECT 1 FROM public.review_assignments ra WHERE ra.submission_id = p_submission_id)
    OR EXISTS (
      SELECT 1
      FROM public.submission_reviews sr
      WHERE sr.submission_id = p_submission_id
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
  ) THEN
    RAISE EXCEPTION 'Submission % has grading data; its workflow run errors are kept', p_submission_id
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.submission_ingestion_leases
  SET leased_at = now()
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_files
  WHERE submission_id = p_submission_id;

  IF COALESCE(p_clear_workflow_run_errors, false) THEN
    DELETE FROM public.workflow_run_error
    WHERE submission_id = p_submission_id;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_submission_files_with_lease(bigint, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_submission_files_with_lease(bigint, uuid, boolean) TO service_role;

-- Deletes a submission that autograder-create-submission rejected (empty, too large, no matching
-- files), in one transaction, while p_lease_token holds its lease. Binary Storage keys go to
-- pending_storage_deletions in the same transaction; the caller removes the objects after the
-- commit, and the pending-storage-deletions-drain cron removes any it leaves. Only the child rows
-- the create path writes are deleted (the grading review the insert hook creates, any review
-- assignments grading automation made meanwhile and their tombstones, submission_files, the
-- lease). Any other child row is a NO ACTION FK and fails the delete with 23503, and a review
-- carrying grading work raises check_violation, so nothing graded is ever discarded. Raises when
-- the lease is lost.
CREATE OR REPLACE FUNCTION public.delete_rejected_submission_with_lease(
  p_submission_id bigint,
  p_lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_active boolean;
  v_token uuid;
BEGIN
  SELECT s.is_active
  INTO v_is_active
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT l.lease_token
  INTO v_token
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND OR v_token IS DISTINCT FROM p_lease_token THEN
    RAISE EXCEPTION 'Lost the ingestion lease before deleting rejected submission %', p_submission_id
      USING ERRCODE = 'lock_not_available';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.submission_reviews sr
    WHERE sr.submission_id = p_submission_id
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
  ) THEN
    RAISE EXCEPTION 'Refusing to delete submission % with existing grading review data', p_submission_id
      USING ERRCODE = 'check_violation';
  END IF;

  -- Break the submissions.grading_review_id -> submission_reviews cycle.
  UPDATE public.submissions
  SET grading_review_id = NULL,
      is_active = false
  WHERE id = p_submission_id;

  -- A rejected row is normally never active (create_submission_with_ingestion_lease inserts it
  -- inactive). If it was, run the deferred deactivation trigger now so its review assignments
  -- move before the delete, then defer it again, its declared state (INITIALLY DEFERRED). Naming
  -- it leaves the caller's other deferrable constraints as they were.
  IF COALESCE(v_is_active, false) THEN
    SET CONSTRAINTS public.trigger_update_review_assignments_on_submission_deactivation IMMEDIATE;
    SET CONSTRAINTS public.trigger_update_review_assignments_on_submission_deactivation DEFERRED;
  END IF;

  INSERT INTO public.pending_storage_deletions (submission_id_ref, bucket, storage_key)
  SELECT p_submission_id, 'submission-files', sf.storage_key
  FROM public.submission_files sf
  WHERE sf.submission_id = p_submission_id
    AND sf.is_binary = true
    AND sf.storage_key IS NOT NULL
    AND length(sf.storage_key) > 0;

  -- (#1543 review L1, carried into this function) Grading automation may have assigned the
  -- submission between its insert and this rollback. Review assignments reference
  -- submission_reviews with NO ACTION, so they go first. The submission is being withdrawn, not
  -- unassigned, so no auto-assign tombstone is recorded; any tombstone already recorded for it
  -- references the submission with NO ACTION and goes too. In one transaction, so a failure leaves
  -- no tombstone that would stop automation for this student's later submissions.
  PERFORM pg_catalog.set_config('pawtograder.suppress_auto_assign_tombstone', '1', true);
  DELETE FROM public.review_assignments
  WHERE submission_id = p_submission_id;
  PERFORM pg_catalog.set_config('pawtograder.suppress_auto_assign_tombstone', '0', true);

  DELETE FROM public.auto_assign_review_tombstones
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_reviews
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_files
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_ingestion_leases
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submissions
  WHERE id = p_submission_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_rejected_submission_with_lease(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_rejected_submission_with_lease(bigint, uuid) TO service_role;

-- Records the placeholder grader result (ret_code 101) for a run that is missing required files,
-- and finishes ingestion the way a successful run does: complete_submission_ingestion_lease ends
-- the lease and activates the submission unless a newer one is already active (or it is a NOT-GRADED
-- run, a preview, or the individual row of a student now in a group). As on staging before
-- 20261226110000, the submission stays gradable: staff see it as the student's active submission
-- with an autograder score of 0 and the missing files named, and can grade it by hand. It has no
-- submission_files rows (the check runs before any file is written), so the grading view shows no
-- files; staff read the code in the repository at its commit. Raises when the lease is lost.
--
-- The grader result is written after completion, so the lock order is complete's (advisory lock,
-- counter, submission, lease) and the result's insert triggers see the row already active, as they
-- did when the row was inserted active.
CREATE OR REPLACE FUNCTION public.record_missing_required_files_rejection(
  p_submission_id bigint,
  p_lease_token uuid,
  p_error_message text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub record;
BEGIN
  IF NOT public.complete_submission_ingestion_lease(p_submission_id, p_lease_token, true) THEN
    IF NOT EXISTS (SELECT 1 FROM public.submissions s WHERE s.id = p_submission_id) THEN
      RAISE EXCEPTION 'Submission % not found', p_submission_id;
    END IF;
    RAISE EXCEPTION 'Lost the ingestion lease before recording the missing-files rejection for submission %', p_submission_id
      USING ERRCODE = 'lock_not_available';
  END IF;

  SELECT s.class_id, s.profile_id, s.assignment_group_id
  INTO v_sub
  FROM public.submissions s
  WHERE s.id = p_submission_id;

  INSERT INTO public.grader_results (
    submission_id,
    errors,
    score,
    ret_code,
    lint_output,
    lint_output_format,
    lint_passed,
    class_id,
    profile_id,
    assignment_group_id
  ) VALUES (
    p_submission_id,
    jsonb_build_object('error', p_error_message),
    0,
    101,
    '',
    'text',
    false,
    v_sub.class_id,
    v_sub.profile_id,
    v_sub.assignment_group_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_missing_required_files_rejection(bigint, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_missing_required_files_rejection(bigint, uuid, text) TO service_role;

-- Submissions of an assignment that are still syncing and will replace their submitter's active
-- submission when they finish (pending, deferred activation, live lease). The manual review
-- assignment pages treat the submitter's active submission as not ready while one exists.
CREATE OR REPLACE FUNCTION public.list_live_deferred_replacement_submissions(
  p_assignment_id bigint
)
RETURNS TABLE (
  id bigint,
  profile_id uuid,
  assignment_group_id bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_class_id bigint;
BEGIN
  SELECT a.class_id
  INTO v_class_id
  FROM public.assignments a
  WHERE a.id = p_assignment_id;

  -- Same answer for a missing assignment and one in another course.
  IF COALESCE(auth.role(), '') <> 'service_role'
     AND (
       v_class_id IS NULL
       OR (
         NOT public.authorizeforclassgrader(v_class_id)
         AND NOT (v_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')))
       )
     ) THEN
    RAISE EXCEPTION 'Access denied: grader or manage_review_assignments permission is required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_class_id IS NULL THEN
    RETURN;
  END IF;

  -- 120 seconds: the lease TTL (claim_submission_ingestion_lease's default).
  RETURN QUERY
  SELECT s.id, s.profile_id, s.assignment_group_id
  FROM public.submissions s
  JOIN public.submission_ingestion_leases l
    ON l.submission_id = s.id
   AND l.leased_at > now() - interval '120 seconds'
  WHERE s.assignment_id = p_assignment_id
    AND s.ingestion_pending = true
    AND s.activate_on_ingestion_complete = true
  ORDER BY s.id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.list_live_deferred_replacement_submissions(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_live_deferred_replacement_submissions(bigint) TO authenticated, service_role;


-- ---------------------------------------------------------------------------------------------
-- 5. ingest_pr_submission: new versions start ingestion_pending, deferred activation
--    Body from 20261224170000_groups_only_no_individual_repos.sql (#1537, keeps its #1195
--    groups-only check). Same 9-argument signature, so it stays the only overload.
-- ---------------------------------------------------------------------------------------------
create or replace function public.ingest_pr_submission(
  p_assignment_id bigint,
  p_pr_repo text,
  p_pr_number integer,
  p_base_sha text default null,
  p_head_sha text default null,
  p_pr_state text default null,
  p_profile_id uuid default null,
  p_assignment_group_id bigint default null,
  p_auto_confirm boolean default true
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_class_id bigint;
  v_group_config public.assignment_group_mode;
  v_link_id bigint;
  v_link_confirmed boolean;
  v_total int;
  v_confirmed int;
  v_existing bigint;
  v_submission_id bigint;
  v_ordinal int;
  v_counter_group_id bigint;
  v_counter_profile_id uuid;
  v_defer_activation boolean;
begin
  if (p_profile_id is null) = (p_assignment_group_id is null) then
    raise exception 'Exactly one of p_profile_id or p_assignment_group_id must be provided';
  end if;
  if p_pr_repo is null or p_pr_number is null then
    raise exception 'p_pr_repo and p_pr_number are required';
  end if;

  select a.class_id, a.group_config
    into v_class_id, v_group_config
    from public.assignments a where a.id = p_assignment_id;
  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;

  -- #1195: Groups-only assignments reject individual student PR submissions.
  -- Staff profiles (instructor/grader/admin) remain allowed for Instructor Test Assignment.
  if v_group_config = 'groups' and p_assignment_group_id is null then
    if not exists (
      select 1
        from public.user_roles ur
       where ur.class_id = v_class_id
         and ur.private_profile_id = p_profile_id
         and ur.role in ('instructor', 'grader', 'admin')
         and ur.disabled = false
    ) then
      raise exception 'This assignment requires group submissions. You must be in a group to submit.'
        using errcode = '42501';
    end if;
  end if;

  -- Serialize concurrent ingests for this assignment + submitter so links and
  -- submission ordinals stay consistent under rapid pushes / webhook retries.
  perform pg_advisory_xact_lock(
    hashtextextended(
      format(
        'ingest_pr_submission:%s:%s:%s',
        p_assignment_id,
        coalesce(p_assignment_group_id::text, ''),
        coalesce(p_profile_id::text, '')
      ),
      0
    )
  );

  -- Record (or no-op) the candidate link for this PR.
  insert into public.submission_pr_links(
    class_id, assignment_id, profile_id, assignment_group_id, pr_repo, pr_number, confirmed
  ) values (
    v_class_id, p_assignment_id, p_profile_id, p_assignment_group_id, p_pr_repo, p_pr_number, false
  )
  on conflict (assignment_id, profile_id, assignment_group_id, pr_repo, pr_number) do nothing;

  select id, confirmed into v_link_id, v_link_confirmed
    from public.submission_pr_links
   where assignment_id = p_assignment_id
     and profile_id is not distinct from p_profile_id
     and assignment_group_id is not distinct from p_assignment_group_id
     and pr_repo = p_pr_repo
     and pr_number = p_pr_number;

  -- How many candidates does this submitter have, and is any confirmed?
  select count(*), count(*) filter (where confirmed)
    into v_total, v_confirmed
    from public.submission_pr_links
   where assignment_id = p_assignment_id
     and profile_id is not distinct from p_profile_id
     and assignment_group_id is not distinct from p_assignment_group_id;

  -- Auto-confirm the sole candidate when identification allows it.
  if p_auto_confirm and not v_link_confirmed and v_confirmed = 0 and v_total = 1 then
    update public.submission_pr_links set confirmed = true where id = v_link_id;
    v_link_confirmed := true;
  end if;

  -- Nothing to ingest until this specific PR is the confirmed one.
  if not v_link_confirmed then
    return null;
  end if;

  -- Idempotent on webhook re-delivery: a version for this head already exists.
  select id into v_existing
    from public.submissions
   where assignment_id = p_assignment_id
     and pr_number = p_pr_number
     and head_sha = p_head_sha
     and (
       (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id)
       or (p_assignment_group_id is null and profile_id = p_profile_id and assignment_group_id is null)
     )
   limit 1;
  if v_existing is not null then
    update public.submissions
       set pr_state = coalesce(p_pr_state, pr_state),
           base_sha = coalesce(p_base_sha, base_sha)
     where id = v_existing;
    return v_existing;
  end if;

  -- Lock the submitter's submission_ordinal_counters row before touching any submission, the
  -- order complete_submission_ingestion_lease, submission_set_active and apply_deadline_regrade
  -- use. (The deactivation below used to run first and take row locks before the insert hook took
  -- the counter row.)
  v_counter_group_id := coalesce(p_assignment_group_id, 0);
  v_counter_profile_id := case
    when p_assignment_group_id is not null then '00000000-0000-0000-0000-000000000000'::uuid
    else p_profile_id
  end;
  insert into public.submission_ordinal_counters
    (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
  values (p_assignment_id, v_counter_group_id, v_counter_profile_id, 1, now())
  on conflict (assignment_id, assignment_group_id, profile_id) do nothing;
  perform 1
    from public.submission_ordinal_counters
   where assignment_id = p_assignment_id
     and assignment_group_id = v_counter_group_id
     and profile_id = v_counter_profile_id
     for update;

  -- Every new version starts ingestion_pending: its files are written afterwards by the webhook
  -- or pr-link-confirm under an ingestion lease, and complete_submission_ingestion_lease clears
  -- the flag. While it is pending, grading automation skips it.
  --
  -- If the submitter already has a fully ingested active submission, keep it active and insert
  -- the new version inactive, to be activated when its files land
  -- (activate_on_ingestion_complete). A failed or slow download then never leaves the submitter
  -- with only an empty active submission.
  select exists (
    select 1
      from public.submissions s
     where s.assignment_id = p_assignment_id
       and s.is_active = true
       and coalesce(s.ingestion_pending, false) = false
       and (
         (p_assignment_group_id is not null and s.assignment_group_id = p_assignment_group_id)
         or (p_assignment_group_id is null and s.profile_id = p_profile_id and s.assignment_group_id is null)
       )
       and (
         s.submitted_via is distinct from 'pr'
         or exists (select 1 from public.submission_files sf where sf.submission_id = s.id)
       )
  ) into v_defer_activation;

  if not v_defer_activation then
    -- New version becomes active now: deactivate the submitter's current active submission,
    -- including any active row in the *other* scope (per-profile vs per-group) so a student
    -- never ends up with two active submissions on one assignment.
    if p_assignment_group_id is not null then
      update public.submissions s
         set is_active = false
       where s.assignment_id = p_assignment_id
         and s.is_active = true
         and (
           s.assignment_group_id = p_assignment_group_id
           or (
             s.assignment_group_id is null
             and s.profile_id in (
               select agm.profile_id from public.assignment_groups_members agm
                where agm.assignment_group_id = p_assignment_group_id
             )
           )
         );
    else
      update public.submissions s
         set is_active = false
       where s.assignment_id = p_assignment_id
         and s.is_active = true
         and (
           (s.profile_id = p_profile_id and s.assignment_group_id is null)
           or s.assignment_group_id in (
             select agm.assignment_group_id from public.assignment_groups_members agm
              where agm.profile_id = p_profile_id
           )
         );
    end if;
  else
    -- 20261213120400's GUC: the insert hook leaves NEW.is_active = false and demotes nothing.
    perform pg_catalog.set_config('pawtograder.insert_inactive_submission', 'on', true);
  end if;

  select coalesce(max(ordinal), 0) + 1 into v_ordinal
    from public.submissions
   where assignment_id = p_assignment_id
     and (
       (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id)
       or (p_assignment_group_id is null and profile_id = p_profile_id and assignment_group_id is null)
     );

  -- run_number / run_attempt mean "GitHub Actions run number / attempt" everywhere
  -- else (views, exports, the workflow-runs UI). PR-mode submissions are not backed
  -- by an Actions run, so run_number is 0 -- the same sentinel the push-direct path
  -- (`createPushDirectSubmission` in github-repo-webhook) uses. The PR number lives
  -- solely in the dedicated `pr_number` column; never overload run_number with it.
  --
  -- run_attempt carries the per-submitter version ordinal (NOT 0). In PR mode the
  -- repository is the shared UPSTREAM repo (not a per-student repo), so uniqueness
  -- is keyed per submitter by the `submissions_pr_repository_sha_run_unique` partial
  -- index (20260605010000_pr_submission_ingest.sql, Step 5): (repository, sha, run_number, run_attempt, profile_id,
  -- assignment_group_id). Keying run_attempt to the ordinal keeps successive
  -- versions of ONE submitter distinct (e.g. close a PR, reopen a new one from the
  -- same branch tip) without resurrecting the PR-number overload, while the submitter
  -- columns in the index keep DIFFERENT students from colliding on a shared head sha.
  insert into public.submissions(
    assignment_id, class_id, profile_id, assignment_group_id,
    repository, sha, head_sha, base_sha, pr_number, pr_state,
    run_attempt, run_number, ordinal, is_active, submitted_via,
    ingestion_pending, activate_on_ingestion_complete
  ) values (
    p_assignment_id, v_class_id, p_profile_id, p_assignment_group_id,
    p_pr_repo, p_head_sha, p_head_sha, p_base_sha, p_pr_number, p_pr_state,
    v_ordinal, 0, v_ordinal, not v_defer_activation, 'pr',
    true, v_defer_activation
  )
  returning id into v_submission_id;

  if v_defer_activation then
    perform pg_catalog.set_config('pawtograder.insert_inactive_submission', '', true);
  end if;

  return v_submission_id;
end;
$$;

revoke all on function public.ingest_pr_submission(bigint, text, integer, text, text, text, uuid, bigint, boolean) from public, anon, authenticated;
grant execute on function public.ingest_pr_submission(bigint, text, integer, text, text, text, uuid, bigint, boolean) to service_role;


-- ---------------------------------------------------------------------------------------------
-- 6. submission_set_active: refuse rows still ingesting, cancel siblings' deferred activation
--    Body from 20261223200000_regrade-late-commits-after-extension.sql (#815), lock order kept.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submission_set_active(_submission_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $$
DECLARE
    submission_record RECORD;
    is_staff boolean;
    final_due_date timestamp with time zone;
BEGIN
    -- Get the submission details
    SELECT * INTO submission_record 
    FROM submissions 
    WHERE id = _submission_id;

    -- Check if submission exists
    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    -- Check if user is staff
    SELECT EXISTS (
        SELECT 1
        FROM user_privileges
        WHERE user_id = auth.uid()
        AND class_id = submission_record.class_id
        AND role IN ('instructor','grader')
    ) INTO is_staff;
    
    -- SECURITY CHECK: Verify user has permission to modify this submission
    IF NOT authorize_for_submission(_submission_id) and NOT is_staff THEN
        RETURN FALSE;
    END IF;

    if NOT is_staff THEN
        -- Only staff can set active submissions after the effective due date
        final_due_date := public.calculate_final_due_date(submission_record.assignment_id, submission_record.profile_id, submission_record.assignment_group_id);
        IF NOW() > final_due_date THEN
            RETURN FALSE;
        END IF;
    END IF;
    
    -- Prevent NOT-GRADED submissions from becoming active
    IF submission_record.is_not_graded THEN
        RETURN FALSE;
    END IF;

    -- A staged deadline-regrade preview is promoted only by
    -- apply_deadline_regrade, which records the decision and notifies students.
    IF submission_record.is_staged THEN
        RETURN FALSE;
    END IF;

    -- A submission whose files are still being ingested (or never arrived) cannot be made active;
    -- complete_submission_ingestion_lease activates it once they land. Read unlocked, like the
    -- checks above: a row that completes meanwhile can be selected again.
    IF COALESCE(submission_record.ingestion_pending, false) THEN
        RETURN FALSE;
    END IF;

    -- Nor a row with nothing to grade, which the switcher and commit history also hide: an
    -- upload whose files never arrived, or a push-direct row rejected with a workflow error.
    -- This holds for staff too.
    IF (submission_record.submitted_via = 'upload'
        AND NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = submission_record.id))
       OR (submission_record.submitted_via = 'git'
           AND COALESCE(submission_record.run_number, 0) = 0
           AND EXISTS (SELECT 1 FROM public.workflow_run_error wre WHERE wre.submission_id = submission_record.id)) THEN
        RETURN FALSE;
    END IF;

    -- Nobody, staff included, can choose an individual row once its student has joined a group on
    -- this assignment: it would leave them with an active individual and an active group
    -- submission. trg_guard_individual_active_when_in_group (20260424200000) already raises
    -- check_violation for this; refusing here first returns FALSE like the other refusals.
    -- complete_submission_ingestion_lease refuses the same.
    IF submission_record.assignment_group_id IS NULL
       AND submission_record.profile_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM public.assignment_groups_members agm
         WHERE agm.assignment_id = submission_record.assignment_id
           AND agm.profile_id = submission_record.profile_id
       ) THEN
        RETURN FALSE;
    END IF;

    -- Serialize with apply_deadline_regrade and new submissions, which both
    -- hold this student's (or group's) submission_ordinal_counters row lock
    -- while they change which submission is active.
    INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (
        submission_record.assignment_id,
        COALESCE(submission_record.assignment_group_id, 0),
        CASE WHEN submission_record.assignment_group_id IS NOT NULL
             THEN '00000000-0000-0000-0000-000000000000'::uuid
             ELSE submission_record.profile_id END,
        1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1 FROM public.submission_ordinal_counters
    WHERE assignment_id = submission_record.assignment_id
      AND assignment_group_id = COALESCE(submission_record.assignment_group_id, 0)
      AND profile_id = CASE WHEN submission_record.assignment_group_id IS NOT NULL
                            THEN '00000000-0000-0000-0000-000000000000'::uuid
                            ELSE submission_record.profile_id END
    FOR UPDATE;

    -- Set all other submissions for this assignment/student to inactive
    -- Handle individual vs group submissions separately to avoid cross-contamination
    -- Only rows that are active, and never a staged preview: lock order here is
    -- counter, then the active rows, then the target. apply_deadline_regrade
    -- locks the preview before the counter, so touching the preview here
    -- (after the counter) could deadlock with it, and an inactive row has
    -- nothing to change.
    IF submission_record.assignment_group_id IS NOT NULL THEN
        -- Group submission: deactivate other submissions for the same group
        UPDATE submissions 
        SET is_active = false 
        WHERE assignment_id = submission_record.assignment_id 
        AND assignment_group_id = submission_record.assignment_group_id
        AND id != _submission_id
        AND is_active
        AND NOT is_staged;
    ELSE
        -- Individual submission: deactivate other submissions for the same student
        UPDATE submissions 
        SET is_active = false 
        WHERE assignment_id = submission_record.assignment_id 
        AND profile_id = submission_record.profile_id
        AND assignment_group_id IS NULL  -- Ensure we only match individual submissions
        AND id != _submission_id
        AND is_active
        AND NOT is_staged;
    END IF;
    
    -- A manual choice wins over a deferred activation still in flight: a sibling that is still
    -- ingesting must not take over when its files land. Never a staged preview (see above).
    UPDATE public.submissions s
    SET activate_on_ingestion_complete = false
    WHERE s.assignment_id = submission_record.assignment_id
      AND s.id != _submission_id
      AND s.activate_on_ingestion_complete
      AND NOT s.is_staged
      AND (
        (submission_record.assignment_group_id IS NOT NULL AND s.assignment_group_id = submission_record.assignment_group_id)
        OR (submission_record.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = submission_record.profile_id)
      );

    -- Set this submission as active
    UPDATE submissions 
    SET is_active = true,
        activate_on_ingestion_complete = false
    WHERE id = _submission_id;
    
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_set_active(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submission_set_active(bigint) TO authenticated, service_role;


-- ---------------------------------------------------------------------------------------------
-- 7. Auto-assignment skips submissions that are not ready to grade
--    Bodies from 20261225110000_grading_automation_profiles_and_reminders.sql (#1530 final).
--    Only the candidate filters change: each reads _submission_review_unready_reason, the rule
--    bulk_assign_reviews and direct assignment use (section 9). The cron selector runs every five
--    minutes, so there the check sits behind an OFFSET 0 fence and runs only on rows that passed
--    every cheaper filter; a NOT EXISTS the planner turns into an anti-join would otherwise run
--    after it whatever its COST.
-- ---------------------------------------------------------------------------------------------

-- Why a submission is not ready to be assigned for grading, or NULL when it is ready or does not
-- exist. The browser check's rules, in its order:
--   ingestion_pending      its files are still being ingested;
--   no_files               an upload or pull-request submission without submission_files rows;
--   rejected_push          a push-direct row (submitted_via 'git', run_number 0) whose workflow
--                          recorded an error, i.e. it was refused;
--   exam_scan_unfinalized  a manual submission linked to an exam scan that is not finalized;
--   replacement_syncing    the submitter has a newer submission still syncing that becomes active
--                          when it finishes (pending, deferred activation, lease heartbeat within
--                          the 120-second TTL; list_live_deferred_replacement_submissions).
-- A graded run missing required files is ready: it stays active with a score of 0 (section 4,
-- record_missing_required_files_rejection), as on staging. Whether the row is active is not read,
-- as bulk_assign_reviews never required it. Internal: called by the auto-assign engine, its coverage
-- RPC and the cron selector (this section), and by bulk_assign_reviews and
-- _require_review_assignment_submission_ready (section 9), all SECURITY DEFINER, so nobody else is
-- granted it. Defined before them because the cron selector is LANGUAGE sql, whose body is checked
-- when it is created.
CREATE OR REPLACE FUNCTION public._submission_review_unready_reason(p_submission_id bigint)
RETURNS text
LANGUAGE sql
STABLE
-- About five index probes per call (the row, files, workflow errors, exam scans, sibling leases),
-- roughly 25 planner units. The default COST 100 (0.25 units) let the planner run it before the
-- cheaper NOT EXISTS filters it sits beside. SET search_path keeps it from being inlined, so the
-- cost is what the planner sees.
COST 10000
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN s.ingestion_pending THEN 'ingestion_pending'
    WHEN s.submitted_via IN ('upload', 'pr')
         AND NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
      THEN 'no_files'
    WHEN s.submitted_via = 'git' AND COALESCE(s.run_number, 0) = 0
         AND EXISTS (SELECT 1 FROM public.workflow_run_error w WHERE w.submission_id = s.id)
      THEN 'rejected_push'
    WHEN s.submitted_via = 'manual'
         AND EXISTS (
           SELECT 1 FROM public.exam_scanned_submissions e
           WHERE e.submission_id = s.id AND e.finalized_at IS NULL
         )
      THEN 'exam_scan_unfinalized'
    WHEN EXISTS (
           SELECT 1
           FROM public.submissions r
           JOIN public.submission_ingestion_leases l
             ON l.submission_id = r.id
            AND l.leased_at > now() - interval '120 seconds'
           WHERE r.assignment_id = s.assignment_id
             AND r.id <> s.id
             AND r.ingestion_pending
             AND r.activate_on_ingestion_complete
             AND (
                   (s.assignment_group_id IS NOT NULL AND r.assignment_group_id = s.assignment_group_id)
                OR (s.assignment_group_id IS NULL AND r.assignment_group_id IS NULL AND r.profile_id = s.profile_id)
             )
         )
      THEN 'replacement_syncing'
  END
  FROM public.submissions s
  WHERE s.id = p_submission_id;
$$;

REVOKE ALL ON FUNCTION public._submission_review_unready_reason(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._submission_review_unready_reason(bigint) TO service_role;

CREATE OR REPLACE FUNCTION public._auto_assign_reviews_for_assignment(p_assignment_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_assignment public.assignments%ROWTYPE;
  v_class_late_tokens integer := 0;
  v_policy public.assignment_grading_policies%ROWTYPE;
  v_pool text;
  v_subset uuid[];
  v_due_hours integer;
  v_rubric_name text;
  v_now timestamptz := now();
  v_sub record;
  v_effective_due timestamptz;
  v_auto_assign_ready_at timestamptz;
  v_earliest_pending_ready_at timestamptz := NULL;
  v_finalized_early boolean;
  v_tokens_used_assignment integer;
  v_tokens_used_class integer;
  v_remaining_auto_tokens integer;
  v_review_due timestamptz;
  v_excluded uuid[];
  v_candidate uuid;
  v_assigned_count integer := 0;
  v_unassigned_count integer := 0;
  v_skipped_not_due integer := 0;
  v_last_error text := NULL;
  v_has_any_graders boolean := false;
BEGIN
  -- Serialize concurrent cron and manual runs for the same assignment.
  PERFORM pg_advisory_xact_lock(
    hashtext('pawtograder_auto_assign_reviews'),
    (p_assignment_id % 2147483647)::integer
  );

  SELECT * INTO v_assignment
  FROM public.assignments a
  WHERE a.id = p_assignment_id
    AND a.archived_at IS NULL;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'assignment_not_found_or_archived');
  END IF;

  SELECT COALESCE(c.late_tokens_per_student, 0) INTO v_class_late_tokens
  FROM public.classes c
  WHERE c.id = v_assignment.class_id;

  SELECT * INTO v_policy
  FROM public.assignment_grading_policies gp
  WHERE gp.assignment_id = p_assignment_id
    AND gp.enabled = true;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'policy_disabled');
  END IF;

  -- Resolve effective settings from linked profile (live) or inline custom override.
  IF v_policy.profile_id IS NOT NULL THEN
    SELECT p.assignee_pool, p.grader_subset_profile_ids, p.review_due_hours
    INTO v_pool, v_subset, v_due_hours
    FROM public.course_grading_profiles p
    WHERE p.id = v_policy.profile_id
      AND p.class_id = v_assignment.class_id;

    IF NOT FOUND THEN
      v_last_error := 'Linked grading profile could not be found.';
      UPDATE public.assignment_grading_policies
      SET last_run_at = v_now,
          next_check_at = NULL,
          last_assigned_count = 0,
          last_unassigned_count = 0,
          last_error = v_last_error,
          updated_at = v_now
      WHERE assignment_id = p_assignment_id;
      RETURN jsonb_build_object('status', 'error', 'error', v_last_error);
    END IF;
  ELSE
    v_pool := v_policy.assignee_pool;
    v_subset := v_policy.grader_subset_profile_ids;
    v_due_hours := v_policy.review_due_hours;
  END IF;

  IF v_assignment.grading_rubric_id IS NULL THEN
    v_last_error := 'No grading rubric is configured for this assignment yet. Will retry automatically once a rubric is added.';
    UPDATE public.assignment_grading_policies
    SET last_run_at = v_now,
        next_check_at = NULL,
        last_assigned_count = 0,
        last_unassigned_count = 0,
        last_error = v_last_error,
        updated_at = v_now
    WHERE assignment_id = p_assignment_id;
    RETURN jsonb_build_object('status', 'waiting_config', 'error', v_last_error);
  END IF;

  SELECT r.name INTO v_rubric_name
  FROM public.rubrics r
  WHERE r.id = v_assignment.grading_rubric_id
    AND r.assignment_id = v_assignment.id;

  IF v_rubric_name IS NULL THEN
    v_last_error := 'Configured grading rubric was not found on this assignment.';
    UPDATE public.assignment_grading_policies
    SET last_run_at = v_now,
        next_check_at = NULL,
        last_assigned_count = 0,
        last_unassigned_count = 0,
        last_error = v_last_error,
        updated_at = v_now
    WHERE assignment_id = p_assignment_id;
    RETURN jsonb_build_object('status', 'waiting_config', 'error', v_last_error);
  END IF;

  -- Every newly created assignment gets an empty placeholder grading rubric; only auto-assign
  -- once the grading rubric has at least one check configured so autograder-only assignments
  -- are never distributed for hand grading.
  IF NOT EXISTS (
    SELECT 1
    FROM public.rubric_checks rchk
    WHERE rchk.rubric_id = v_assignment.grading_rubric_id
  ) THEN
    v_last_error := 'Grading rubric has no rubric checks configured yet. Will retry automatically once rubric checks are added.';
    UPDATE public.assignment_grading_policies
    SET last_run_at = v_now,
        next_check_at = NULL,
        last_assigned_count = 0,
        last_unassigned_count = 0,
        last_error = v_last_error,
        updated_at = v_now
    WHERE assignment_id = p_assignment_id;
    RETURN jsonb_build_object('status', 'waiting_config', 'error', v_last_error);
  END IF;

  -- Prepare session-local temp tables so we balance loads cleanly and insert all planned
  -- review_assignments in a single bulk statement per assignment (triggering the bulk
  -- realtime broadcast path from reduce-rt-spam instead of N individual broadcasts).
  -- CREATE TEMP TABLE always creates in pg_temp; every other reference says pg_temp. so that a
  -- public table of the same name, which search_path would find first, cannot stand in for them.
  CREATE TEMP TABLE IF NOT EXISTS _auto_assign_grader_loads (
    profile_id uuid PRIMARY KEY,
    current_load bigint NOT NULL
  ) ON COMMIT DELETE ROWS;
  TRUNCATE pg_temp._auto_assign_grader_loads;

  CREATE TEMP TABLE IF NOT EXISTS _auto_assign_plan (
    submission_id bigint PRIMARY KEY,
    assignee_profile_id uuid NOT NULL,
    due_date timestamptz NOT NULL
  ) ON COMMIT DELETE ROWS;
  TRUNCATE pg_temp._auto_assign_plan;

  INSERT INTO pg_temp._auto_assign_grader_loads (profile_id, current_load)
  SELECT
    ur.private_profile_id,
    (
      SELECT COUNT(*)
      FROM public.review_assignments ra
      WHERE ra.assignment_id = v_assignment.id
        AND ra.rubric_id = v_assignment.grading_rubric_id
        AND ra.assignee_profile_id = ur.private_profile_id
    )
  FROM public.user_roles ur
  -- Active graders and instructors whose class role holds grade_submissions, the rule
  -- bulk_assign_reviews also applies to its assignees (user_roles.private_profile_id is unique,
  -- so this keeps one row per grader).
  JOIN unnest(public._class_review_assignee_profile_ids(v_assignment.class_id)) AS eligible(pid)
    ON eligible.pid = ur.private_profile_id
  WHERE ur.class_id = v_assignment.class_id
    AND (
      (v_pool = 'graders' AND ur.role = 'grader')
      OR (v_pool = 'instructors' AND ur.role = 'instructor')
      OR (v_pool IN ('instructors_and_graders', 'lab_leaders', 'group_mentors') AND ur.role IN ('grader', 'instructor'))
    )
    AND (
      COALESCE(array_length(v_subset, 1), 0) = 0
      OR ur.private_profile_id = ANY(v_subset)
    );

  SELECT EXISTS (SELECT 1 FROM pg_temp._auto_assign_grader_loads) INTO v_has_any_graders;

  IF NOT v_has_any_graders THEN
    v_last_error := format('No active staff with grade_submissions capability match the "%s" pool/subset.', v_pool);
    UPDATE public.assignment_grading_policies
    SET last_run_at = v_now,
        next_check_at = NULL,
        last_assigned_count = 0,
        last_unassigned_count = 0,
        last_error = v_last_error,
        updated_at = v_now
    WHERE assignment_id = p_assignment_id;
    RETURN jsonb_build_object('status', 'waiting_config', 'error', v_last_error);
  END IF;

  -- Plan assignments for every active eligible submission that does not yet have a review
  -- assignment, a completed submission review, or a manual-unassign tombstone.
  FOR v_sub IN
    SELECT
      s.id,
      s.profile_id,
      s.assignment_group_id,
      s.created_at
    FROM public.submissions s
    WHERE s.assignment_id = v_assignment.id
      AND s.class_id = v_assignment.class_id
      AND s.is_active = true
      AND COALESCE(s.ingestion_pending, false) = false
      AND (
        v_assignment.assignment_type::text <> 'code'
        OR v_assignment.repo_mode::text = 'no_submission'
        OR s.submitted_via IS DISTINCT FROM 'manual'
      )
      -- Ready to grade, as bulk assign and direct assignment require: not an upload or PR
      -- submission with no files (created before PR rows were marked ingestion_pending, or whose
      -- download failed), a rejected push, an unfinalized exam scan, or a row whose replacement
      -- is still syncing.
      AND public._submission_review_unready_reason(s.id) IS NULL
      AND (
        (
          s.assignment_group_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.assignment_groups_members agm
            JOIN public.user_roles ur_stu
              ON ur_stu.private_profile_id = agm.profile_id
             AND ur_stu.class_id = v_assignment.class_id
             AND ur_stu.role = 'student'
             AND ur_stu.disabled = false
            WHERE agm.assignment_group_id = s.assignment_group_id
              AND agm.assignment_id = v_assignment.id
          )
        )
        OR (
          s.assignment_group_id IS NULL
          AND s.profile_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.user_roles ur_stu
            WHERE ur_stu.private_profile_id = s.profile_id
              AND ur_stu.class_id = v_assignment.class_id
              AND ur_stu.role = 'student'
              AND ur_stu.disabled = false
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.review_assignments ra
        WHERE ra.submission_id = s.id
          AND ra.rubric_id = v_assignment.grading_rubric_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.submission_reviews sr
        WHERE sr.submission_id = s.id
          AND sr.rubric_id = v_assignment.grading_rubric_id
          -- A released review is visible to the student: leave it to staff even if not completed.
          AND (sr.completed_at IS NOT NULL OR sr.released)
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.submissions ts
        JOIN public.auto_assign_review_tombstones t
          ON t.submission_id = ts.id
         AND t.rubric_id = v_assignment.grading_rubric_id
        WHERE ts.assignment_id = v_assignment.id
          AND (
            ts.id = s.id
            OR ts.assignment_group_id = s.assignment_group_id
            OR (s.assignment_group_id IS NULL AND ts.assignment_group_id IS NULL AND ts.profile_id = s.profile_id)
          )
      )
    ORDER BY s.created_at ASC, s.id ASC
  LOOP
    -- Compute effective due date (lab-section aware + due-date exceptions).
    IF v_sub.assignment_group_id IS NOT NULL THEN
      SELECT COALESCE(
        MAX(
          public._calculate_effective_due_date(v_assignment.id, agm.profile_id)
          + COALESCE((
              SELECT SUM(make_interval(hours => e.hours, mins => e.minutes))
              FROM public.assignment_due_date_exceptions e
              WHERE e.assignment_id = v_assignment.id
                AND (e.student_id = agm.profile_id OR e.assignment_group_id = v_sub.assignment_group_id)
            ), interval '0')
        ),
        v_assignment.due_date
      )
      INTO v_effective_due
      FROM public.assignment_groups_members agm
      WHERE agm.assignment_group_id = v_sub.assignment_group_id
        AND agm.assignment_id = v_assignment.id;
    ELSIF v_sub.profile_id IS NOT NULL THEN
      v_effective_due :=
        public._calculate_effective_due_date(v_assignment.id, v_sub.profile_id)
        + COALESCE((
            SELECT SUM(make_interval(hours => e.hours, mins => e.minutes))
            FROM public.assignment_due_date_exceptions e
            WHERE e.assignment_id = v_assignment.id
              AND e.student_id = v_sub.profile_id
          ), interval '0');
    ELSE
      v_effective_due := v_assignment.due_date;
    END IF;

    -- When automatic late tokens are enabled (`require_tokens_before_due_date = false`),
    -- wait until the student's remaining auto-applicable late-token window closes (unless
    -- they already finalized early with a negative due-date exception) so a late push does
    -- not move an in-progress review and wipe completed grader work.
    v_auto_assign_ready_at := v_effective_due;
    IF COALESCE(v_assignment.require_tokens_before_due_date, true) = false
       AND COALESCE(v_assignment.max_late_tokens, 0) > 0
       AND v_class_late_tokens > 0 THEN
      IF v_sub.assignment_group_id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.assignment_due_date_exceptions e
          WHERE e.assignment_id = v_assignment.id
            AND (
              e.assignment_group_id = v_sub.assignment_group_id
              OR e.student_id IN (
                SELECT agm.profile_id
                FROM public.assignment_groups_members agm
                WHERE agm.assignment_group_id = v_sub.assignment_group_id
                  AND agm.assignment_id = v_assignment.id
              )
            )
            AND (COALESCE(e.hours, 0) < 0 OR COALESCE(e.minutes, 0) < 0)
        ) INTO v_finalized_early;

        IF NOT COALESCE(v_finalized_early, false) THEN
          SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer INTO v_tokens_used_assignment
          FROM public.assignment_due_date_exceptions e
          WHERE e.assignment_id = v_assignment.id
            AND e.assignment_group_id = v_sub.assignment_group_id;

          SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer INTO v_tokens_used_class
          FROM public.assignment_due_date_exceptions e
          WHERE e.class_id = v_assignment.class_id
            AND e.assignment_group_id = v_sub.assignment_group_id;

          v_remaining_auto_tokens := GREATEST(
            0,
            LEAST(v_assignment.max_late_tokens - v_tokens_used_assignment, v_class_late_tokens - v_tokens_used_class)
          );
          v_auto_assign_ready_at := v_effective_due + make_interval(hours => v_remaining_auto_tokens * 24);
        END IF;
      ELSIF v_sub.profile_id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.assignment_due_date_exceptions e
          WHERE e.assignment_id = v_assignment.id
            AND e.student_id = v_sub.profile_id
            AND (COALESCE(e.hours, 0) < 0 OR COALESCE(e.minutes, 0) < 0)
        ) INTO v_finalized_early;

        IF NOT COALESCE(v_finalized_early, false) THEN
          SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer INTO v_tokens_used_assignment
          FROM public.assignment_due_date_exceptions e
          WHERE e.assignment_id = v_assignment.id
            AND e.student_id = v_sub.profile_id;

          SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer INTO v_tokens_used_class
          FROM public.assignment_due_date_exceptions e
          WHERE e.class_id = v_assignment.class_id
            AND e.student_id = v_sub.profile_id;

          v_remaining_auto_tokens := GREATEST(
            0,
            LEAST(v_assignment.max_late_tokens - v_tokens_used_assignment, v_class_late_tokens - v_tokens_used_class)
          );
          v_auto_assign_ready_at := v_effective_due + make_interval(hours => v_remaining_auto_tokens * 24);
        END IF;
      END IF;
    END IF;

    -- Do not auto-assign a student/group before their effective deadline + auto-token window closes.
    IF v_auto_assign_ready_at > v_now THEN
      v_skipped_not_due := v_skipped_not_due + 1;
      IF v_earliest_pending_ready_at IS NULL OR v_auto_assign_ready_at < v_earliest_pending_ready_at THEN
        v_earliest_pending_ready_at := v_auto_assign_ready_at;
      END IF;
      CONTINUE;
    END IF;

    -- Collect submitter profiles and grading conflicts to exclude. The conflicts come from
    -- _submission_conflicted_grader_profile_ids, which bulk_assign_reviews also uses.
    WITH submitter_profiles AS (
      SELECT v_sub.profile_id AS pid WHERE v_sub.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id AS pid
      FROM public.assignment_groups_members agm
      WHERE v_sub.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_sub.assignment_group_id
        AND agm.assignment_id = v_assignment.id
    ),
    excluded AS (
      SELECT pid FROM submitter_profiles
      UNION
      SELECT unnest(public._submission_conflicted_grader_profile_ids(
        v_assignment.class_id, v_assignment.id, v_sub.profile_id, v_sub.assignment_group_id
      )) AS pid
    )
    SELECT COALESCE(array_agg(DISTINCT pid), '{}'::uuid[])
    INTO v_excluded
    FROM excluded;

    -- Select the least-loaded eligible grader, breaking ties deterministically per assignment
    -- via md5(assignment_id || ':' || profile_id) so the same grader does not absorb every remainder.
    WITH submitter_profiles AS (
      SELECT v_sub.profile_id AS pid WHERE v_sub.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id AS pid
      FROM public.assignment_groups_members agm
      WHERE v_sub.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_sub.assignment_group_id
        AND agm.assignment_id = v_assignment.id
    )
    SELECT gl.profile_id
    INTO v_candidate
    FROM pg_temp._auto_assign_grader_loads gl
    WHERE NOT (gl.profile_id = ANY(v_excluded))
      AND (
        v_pool IN ('graders', 'instructors', 'instructors_and_graders')
        OR (
          v_pool = 'lab_leaders'
          AND EXISTS (
            SELECT 1
            FROM submitter_profiles sp
            JOIN public.user_roles stu_ur
              ON stu_ur.private_profile_id = sp.pid
             AND stu_ur.class_id = v_assignment.class_id
             AND stu_ur.lab_section_id IS NOT NULL
            JOIN public.lab_section_leaders lsl
              ON lsl.lab_section_id = stu_ur.lab_section_id
             AND lsl.class_id = v_assignment.class_id
             AND lsl.profile_id = gl.profile_id
          )
        )
        OR (
          v_pool = 'group_mentors'
          AND v_sub.assignment_group_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.assignment_groups ag
            WHERE ag.id = v_sub.assignment_group_id
              AND ag.class_id = v_assignment.class_id
              AND ag.mentor_profile_id = gl.profile_id
          )
        )
      )
    ORDER BY
      gl.current_load ASC,
      md5(v_assignment.id::text || ':' || gl.profile_id::text) ASC,
      gl.profile_id ASC
    LIMIT 1;

    IF v_candidate IS NULL THEN
      v_unassigned_count := v_unassigned_count + 1;
      CONTINUE;
    END IF;

    -- Give graders at least `v_due_hours` from NOW (as well as effective deadline and submission
    -- time) so late rubric setup, config retries, or "Run Now" never create already-overdue reviews.
    v_review_due := GREATEST(v_now, v_effective_due, v_sub.created_at) + make_interval(hours => v_due_hours);

    INSERT INTO pg_temp._auto_assign_plan (submission_id, assignee_profile_id, due_date)
    VALUES (v_sub.id, v_candidate, v_review_due);

    UPDATE pg_temp._auto_assign_grader_loads
    SET current_load = current_load + 1
    WHERE profile_id = v_candidate;
  END LOOP;

  -- Lock all planned submissions in deterministic ID order and revalidate eligibility so
  -- concurrent resubmissions, manual assignments, or deletions cannot race with our bulk insert.
  IF EXISTS (SELECT 1 FROM pg_temp._auto_assign_plan) THEN
    PERFORM s.id
    FROM public.submissions s
    JOIN pg_temp._auto_assign_plan p ON p.submission_id = s.id
    ORDER BY s.id ASC
    FOR UPDATE OF s;

    DELETE FROM pg_temp._auto_assign_plan p
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.submissions s
      WHERE s.id = p.submission_id
        AND s.is_active = true
        AND COALESCE(s.ingestion_pending, false) = false
    )
    OR EXISTS (
      SELECT 1
      FROM public.review_assignments ra
      WHERE ra.submission_id = p.submission_id
        AND ra.rubric_id = v_assignment.grading_rubric_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.submission_reviews sr
      WHERE sr.submission_id = p.submission_id
        AND sr.rubric_id = v_assignment.grading_rubric_id
        AND (sr.completed_at IS NOT NULL OR sr.released)
    )
    OR EXISTS (
      SELECT 1
      FROM public.submissions ps
      JOIN public.submissions ts
        ON ts.assignment_id = ps.assignment_id
       AND (
         ts.id = ps.id
         OR ts.assignment_group_id = ps.assignment_group_id
         OR (ps.assignment_group_id IS NULL AND ts.assignment_group_id IS NULL AND ts.profile_id = ps.profile_id)
       )
      JOIN public.auto_assign_review_tombstones t
        ON t.submission_id = ts.id
       AND t.rubric_id = v_assignment.grading_rubric_id
      WHERE ps.id = p.submission_id
    );
  END IF;

  IF EXISTS (SELECT 1 FROM pg_temp._auto_assign_plan) THEN
    -- 1. Bulk ensure submission_reviews exist without firing UPDATE triggers on existing reviews.
    INSERT INTO public.submission_reviews (
      submission_id,
      rubric_id,
      class_id,
      name,
      total_score,
      total_autograde_score,
      tweak
    )
    SELECT
      p.submission_id,
      v_assignment.grading_rubric_id,
      v_assignment.class_id,
      v_rubric_name,
      0,
      0,
      0
    FROM pg_temp._auto_assign_plan p
    ON CONFLICT (submission_id, rubric_id) DO NOTHING;

    -- 2. Bulk link submissions.grading_review_id when missing (e.g. rubric added after submission).
    UPDATE public.submissions s
    SET grading_review_id = sr.id
    FROM pg_temp._auto_assign_plan p
    JOIN public.submission_reviews sr
      ON sr.submission_id = p.submission_id
     AND sr.rubric_id = v_assignment.grading_rubric_id
    WHERE s.id = p.submission_id
      AND s.grading_review_id IS NULL;

    -- 3. Single bulk INSERT into review_assignments so statement-level broadcast triggers use the
    -- bulk path once per assignment instead of broadcasting once per row.
    WITH inserted_ras AS (
      INSERT INTO public.review_assignments (
        assignee_profile_id,
        submission_id,
        submission_review_id,
        assignment_id,
        rubric_id,
        class_id,
        due_date,
        completed_at
      )
      SELECT
        p.assignee_profile_id,
        p.submission_id,
        sr.id,
        v_assignment.id,
        v_assignment.grading_rubric_id,
        v_assignment.class_id,
        p.due_date,
        NULL
      FROM pg_temp._auto_assign_plan p
      JOIN public.submission_reviews sr
        ON sr.submission_id = p.submission_id
       AND sr.rubric_id = v_assignment.grading_rubric_id
      ON CONFLICT DO NOTHING
      RETURNING id
    ),
    tracked AS (
      INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id)
      SELECT id, v_assignment.class_id
      FROM inserted_ras
      ON CONFLICT (review_assignment_id) DO NOTHING
      RETURNING review_assignment_id
    )
    SELECT COUNT(*)::integer INTO v_assigned_count FROM tracked;
  END IF;

  IF v_unassigned_count > 0 THEN
    v_last_error := format(
      '%s eligible submission(s) could not be assigned (no conflict-free staff matched the "%s" pool). Will retry automatically.',
      v_unassigned_count,
      v_pool
    );
  END IF;

  UPDATE public.assignment_grading_policies
  SET last_run_at = v_now,
      next_check_at = v_earliest_pending_ready_at,
      last_assigned_count = v_assigned_count,
      last_unassigned_count = v_unassigned_count,
      last_error = v_last_error,
      updated_at = v_now
  WHERE assignment_id = p_assignment_id;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_unassigned_count > 0 THEN 'partial' ELSE 'ok' END,
    'assigned_count', v_assigned_count,
    'unassigned_count', v_unassigned_count,
    'skipped_not_due_count', v_skipped_not_due,
    'next_check_at', v_earliest_pending_ready_at,
    'error', v_last_error
  );
END;
$$;

REVOKE ALL ON FUNCTION public._auto_assign_reviews_for_assignment(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._auto_assign_reviews_for_assignment(bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.get_assignment_auto_assign_coverage(p_assignment_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_service boolean := COALESCE(auth.role(), '') = 'service_role';
  v_assignment record;
  v_eligible_count integer := 0;
  v_assigned_count integer := 0;
  v_disabled_grader_count integer := 0;
  v_tombstoned_count integer := 0;
  v_rubric_checks_count integer := 0;
BEGIN
  -- Scoped to the caller's classes like run_auto_assign_reviews_for_assignment: missing and
  -- foreign ids fail alike.
  SELECT a.id, a.class_id, a.grading_rubric_id, a.assignment_type::text AS assignment_type, a.repo_mode::text AS repo_mode
  INTO v_assignment
  FROM public.assignments a
  WHERE a.id = p_assignment_id
    AND (
      v_is_service
      OR a.class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
    );

  IF NOT FOUND THEN
    IF v_is_service THEN
      RAISE EXCEPTION 'Assignment % not found', p_assignment_id;
    END IF;
    RAISE EXCEPTION 'Access denied: manage_review_assignments capability required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_assignment.grading_rubric_id IS NOT NULL THEN
    SELECT COUNT(*)::integer INTO v_rubric_checks_count
    FROM public.rubric_checks rc
    WHERE rc.rubric_id = v_assignment.grading_rubric_id
      AND rc.class_id = v_assignment.class_id;
  END IF;

  WITH eligible_subs AS (
    SELECT s.id, s.assignment_group_id, s.profile_id
    FROM public.submissions s
    WHERE s.assignment_id = v_assignment.id
      AND s.class_id = v_assignment.class_id
      AND s.is_active = true
      AND COALESCE(s.ingestion_pending, false) = false
      AND (
        v_assignment.assignment_type <> 'code'
        OR v_assignment.repo_mode = 'no_submission'
        OR s.submitted_via IS DISTINCT FROM 'manual'
      )
      -- Same readiness rule as _auto_assign_reviews_for_assignment.
      AND public._submission_review_unready_reason(s.id) IS NULL
      AND (
        (
          s.assignment_group_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.assignment_groups_members agm
            JOIN public.user_roles ur_stu
              ON ur_stu.private_profile_id = agm.profile_id
             AND ur_stu.class_id = v_assignment.class_id
             AND ur_stu.role = 'student'
             AND ur_stu.disabled = false
            WHERE agm.assignment_group_id = s.assignment_group_id
              AND agm.assignment_id = v_assignment.id
          )
        )
        OR (
          s.assignment_group_id IS NULL
          AND s.profile_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.user_roles ur_stu
            WHERE ur_stu.private_profile_id = s.profile_id
              AND ur_stu.class_id = v_assignment.class_id
              AND ur_stu.role = 'student'
              AND ur_stu.disabled = false
          )
        )
      )
  )
  SELECT
    COUNT(*)::integer,
    CASE
      WHEN v_assignment.grading_rubric_id IS NULL THEN 0
      ELSE COUNT(*) FILTER (
        WHERE EXISTS (
          SELECT 1
          FROM public.review_assignments ra
          WHERE ra.submission_id = eligible_subs.id
            AND ra.rubric_id = v_assignment.grading_rubric_id
        )
      )::integer
    END,
    CASE
      WHEN v_assignment.grading_rubric_id IS NULL THEN 0
      ELSE COUNT(*) FILTER (
        WHERE NOT EXISTS (
          SELECT 1
          FROM public.review_assignments ra
          WHERE ra.submission_id = eligible_subs.id
            AND ra.rubric_id = v_assignment.grading_rubric_id
        )
        AND EXISTS (
          SELECT 1
          FROM public.submissions ts
          JOIN public.auto_assign_review_tombstones t
            ON t.submission_id = ts.id
           AND t.rubric_id = v_assignment.grading_rubric_id
          WHERE ts.assignment_id = v_assignment.id
            AND (
              ts.id = eligible_subs.id
              OR ts.assignment_group_id = eligible_subs.assignment_group_id
              OR (eligible_subs.assignment_group_id IS NULL AND ts.assignment_group_id IS NULL AND ts.profile_id = eligible_subs.profile_id)
            )
        )
      )::integer
    END
  INTO v_eligible_count, v_assigned_count, v_tombstoned_count
  FROM eligible_subs;

  IF v_assignment.grading_rubric_id IS NOT NULL THEN
    SELECT COUNT(*)::integer INTO v_disabled_grader_count
    FROM public.review_assignments ra
    JOIN public.submissions s
      ON s.id = ra.submission_id
     AND s.is_active = true
     AND COALESCE(s.ingestion_pending, false) = false
    JOIN public.user_roles ur
      ON ur.private_profile_id = ra.assignee_profile_id
     AND ur.class_id = ra.class_id
     AND ur.disabled = true
    LEFT JOIN public.submission_reviews sr ON sr.id = ra.submission_review_id
    WHERE ra.assignment_id = v_assignment.id
      AND ra.class_id = v_assignment.class_id
      AND ra.rubric_id = v_assignment.grading_rubric_id
      AND ra.completed_at IS NULL
      AND sr.completed_at IS NULL;
  END IF;

  RETURN jsonb_build_object(
    'eligible_submission_count', v_eligible_count,
    'assigned_submission_count', v_assigned_count,
    'tombstoned_submission_count', v_tombstoned_count,
    'disabled_grader_review_count', v_disabled_grader_count,
    'rubric_checks_count', v_rubric_checks_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_assignment_auto_assign_coverage(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_assignment_auto_assign_coverage(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._select_grading_automation_cron_assignments()
RETURNS bigint[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(array_agg(cand.assignment_id ORDER BY cand.sort_last_run ASC NULLS FIRST, cand.sort_due ASC, cand.assignment_id ASC), '{}'::bigint[])
  FROM (
    SELECT
      gp.assignment_id,
      gp.last_run_at AS sort_last_run,
      a.due_date AS sort_due
    FROM public.assignment_grading_policies gp
    JOIN public.assignments a
      ON a.id = gp.assignment_id
     AND a.archived_at IS NULL
    JOIN public.classes c
      ON c.id = a.class_id
     AND COALESCE(c.archived, false) = false
    WHERE gp.enabled = true
      AND a.grading_rubric_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.rubric_checks rchk
        WHERE rchk.rubric_id = a.grading_rubric_id
      )
      AND (
        gp.last_error IS NULL
        OR gp.last_run_at IS NULL
        OR gp.last_run_at <= now() - interval '15 minutes'
      )
      -- Do not re-scan every 5 minutes when the only remaining unassigned submissions are
      -- waiting on a future extension or late-token window (`next_check_at > now()`), unless
      -- a brand-new unassigned submission arrived after `last_run_at`.
      AND (
        gp.next_check_at IS NULL
        OR gp.next_check_at <= now()
        OR EXISTS (
          SELECT 1
          FROM (
            SELECT s_new.id
            FROM public.submissions s_new
            WHERE s_new.assignment_id = a.id
              AND s_new.class_id = a.class_id
              AND s_new.is_active = true
              AND COALESCE(s_new.ingestion_pending, false) = false
              AND (gp.last_run_at IS NULL OR s_new.created_at > gp.last_run_at)
              AND NOT EXISTS (
                SELECT 1
                FROM public.review_assignments ra
                WHERE ra.submission_id = s_new.id
                  AND ra.rubric_id = a.grading_rubric_id
              )
              AND NOT EXISTS (
                SELECT 1
                FROM public.submissions ts
                JOIN public.auto_assign_review_tombstones t
                  ON t.submission_id = ts.id
                 AND t.rubric_id = a.grading_rubric_id
                WHERE ts.assignment_id = a.id
                  AND (
                    ts.id = s_new.id
                    OR ts.assignment_group_id = s_new.assignment_group_id
                    OR (s_new.assignment_group_id IS NULL AND ts.assignment_group_id IS NULL AND ts.profile_id = s_new.profile_id)
                  )
              )
            -- Fence: the readiness function runs only on rows every check above kept.
            OFFSET 0
          ) cand_new
          WHERE public._submission_review_unready_reason(cand_new.id) IS NULL
        )
      )
      AND (
        (
          a.due_date <= now()
          AND (
            gp.last_run_at IS NULL
            OR EXISTS (
              SELECT 1
              FROM (
                SELECT s.id
                FROM public.submissions s
                WHERE s.assignment_id = a.id
                  AND s.class_id = a.class_id
                  AND s.is_active = true
                  AND COALESCE(s.ingestion_pending, false) = false
                  AND (a.assignment_type::text <> 'code' OR a.repo_mode::text = 'no_submission' OR s.submitted_via IS DISTINCT FROM 'manual')
                  AND (
                    (
                      s.assignment_group_id IS NOT NULL
                      AND EXISTS (
                        SELECT 1
                        FROM public.assignment_groups_members agm
                        JOIN public.user_roles ur_stu
                          ON ur_stu.private_profile_id = agm.profile_id
                         AND ur_stu.class_id = a.class_id
                         AND ur_stu.role = 'student'
                         AND ur_stu.disabled = false
                        WHERE agm.assignment_group_id = s.assignment_group_id
                          AND agm.assignment_id = a.id
                      )
                    )
                    OR (
                      s.assignment_group_id IS NULL
                      AND s.profile_id IS NOT NULL
                      AND EXISTS (
                        SELECT 1
                        FROM public.user_roles ur_stu
                        WHERE ur_stu.private_profile_id = s.profile_id
                          AND ur_stu.class_id = a.class_id
                          AND ur_stu.role = 'student'
                          AND ur_stu.disabled = false
                      )
                    )
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.review_assignments ra
                    WHERE ra.submission_id = s.id
                      AND ra.rubric_id = a.grading_rubric_id
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.submission_reviews sr
                    WHERE sr.submission_id = s.id
                      AND sr.rubric_id = a.grading_rubric_id
                      AND sr.completed_at IS NOT NULL
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.submissions ts
                    JOIN public.auto_assign_review_tombstones t
                      ON t.submission_id = ts.id
                     AND t.rubric_id = a.grading_rubric_id
                    WHERE ts.assignment_id = a.id
                      AND (
                        ts.id = s.id
                        OR ts.assignment_group_id = s.assignment_group_id
                        OR (s.assignment_group_id IS NULL AND ts.assignment_group_id IS NULL AND ts.profile_id = s.profile_id)
                      )
                  )
                -- Fence: the readiness function runs only on rows every check above kept.
                OFFSET 0
              ) cand_due
              WHERE public._submission_review_unready_reason(cand_due.id) IS NULL
            )
          )
        )
        OR (
          -- Lab-section deadlines and early-finalized submissions (negative due-date exceptions)
          -- can become due before the assignment's base due_date.
          a.due_date > now()
          AND (
            a.minutes_due_after_lab IS NOT NULL
            OR EXISTS (
              SELECT 1
              FROM public.assignment_due_date_exceptions e
              WHERE e.assignment_id = a.id
                AND (e.hours < 0 OR e.minutes < 0)
            )
          )
          AND EXISTS (
            SELECT 1
            FROM (
              SELECT s.id
              FROM public.submissions s
              WHERE s.assignment_id = a.id
                AND s.class_id = a.class_id
                AND s.is_active = true
                AND COALESCE(s.ingestion_pending, false) = false
                AND (a.assignment_type::text <> 'code' OR a.repo_mode::text = 'no_submission' OR s.submitted_via IS DISTINCT FROM 'manual')
                AND (
                  (
                    s.assignment_group_id IS NOT NULL
                    AND EXISTS (
                      SELECT 1
                      FROM public.assignment_groups_members agm
                      JOIN public.user_roles ur_stu
                        ON ur_stu.private_profile_id = agm.profile_id
                       AND ur_stu.class_id = a.class_id
                       AND ur_stu.role = 'student'
                       AND ur_stu.disabled = false
                      WHERE agm.assignment_group_id = s.assignment_group_id
                        AND agm.assignment_id = a.id
                    )
                  )
                  OR (
                    s.assignment_group_id IS NULL
                    AND s.profile_id IS NOT NULL
                    AND EXISTS (
                      SELECT 1
                      FROM public.user_roles ur_stu
                      WHERE ur_stu.private_profile_id = s.profile_id
                        AND ur_stu.class_id = a.class_id
                        AND ur_stu.role = 'student'
                        AND ur_stu.disabled = false
                    )
                  )
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM public.review_assignments ra
                  WHERE ra.submission_id = s.id
                    AND ra.rubric_id = a.grading_rubric_id
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM public.submission_reviews sr
                  WHERE sr.submission_id = s.id
                    AND sr.rubric_id = a.grading_rubric_id
                    AND sr.completed_at IS NOT NULL
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM public.submissions ts
                  JOIN public.auto_assign_review_tombstones t
                    ON t.submission_id = ts.id
                   AND t.rubric_id = a.grading_rubric_id
                  WHERE ts.assignment_id = a.id
                    AND (
                      ts.id = s.id
                      OR ts.assignment_group_id = s.assignment_group_id
                      OR (s.assignment_group_id IS NULL AND ts.assignment_group_id IS NULL AND ts.profile_id = s.profile_id)
                    )
                )
              -- Fence: the readiness function runs only on rows every check above kept.
              OFFSET 0
            ) cand_lab
            WHERE public._submission_review_unready_reason(cand_lab.id) IS NULL
          )
        )
      )
    ORDER BY gp.last_run_at ASC NULLS FIRST, a.due_date ASC, gp.assignment_id ASC
    LIMIT 100
  ) cand;
$$;

REVOKE ALL ON FUNCTION public._select_grading_automation_cron_assignments() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._select_grading_automation_cron_assignments() TO service_role;


-- ---------------------------------------------------------------------------------------------
-- 8. Delete paths clear submission_ingestion_leases (NO ACTION FK into submissions)
--    Bodies from 20261225110000_grading_automation_profiles_and_reminders.sql.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_github_org text;
    v_repo record;
    v_org_name text;
    v_repo_name text;
    v_individual_repo_ids bigint[];
    v_submission_ids bigint[];
    v_enqueued integer := 0;
    v_deleted_repos integer := 0;
    v_repositories_skipped_unparseable integer := 0;
    v_skipped_org_mismatch integer := 0;
    v_skipped_org_mismatch_details jsonb := '[]'::jsonb;
    v_forgejo_queued integer := 0;
    v_skipped_not_in_group integer := 0;
    v_kept_message text;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF p_class_id IS NULL OR p_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_student_repositories')) THEN
        RAISE EXCEPTION 'Not authorized to clean up individual repositories in this class'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT github_org INTO v_github_org
    FROM public.classes
    WHERE id = p_class_id;

    IF NOT EXISTS (
        SELECT 1 FROM public.assignments a
        WHERE a.id = p_assignment_id AND a.class_id = p_class_id
    ) THEN
        RAISE EXCEPTION 'Assignment not found for this course';
    END IF;

    SELECT coalesce(array_agg(r.id) FILTER (
               WHERE r.git_provider <> 'forgejo' OR membership.found
           ), '{}'),
           count(*) FILTER (WHERE r.git_provider = 'forgejo' AND membership.found IS NULL)::integer
    INTO v_individual_repo_ids, v_skipped_not_in_group
    FROM public.repositories r
    LEFT JOIN LATERAL (
        SELECT true AS found
        FROM public.assignment_groups_members m
        WHERE r.git_provider = 'forgejo'
          AND m.assignment_id = r.assignment_id AND m.profile_id = r.profile_id
        LIMIT 1
        FOR UPDATE OF m
    ) membership ON true
    WHERE r.class_id = p_class_id
      AND r.assignment_id = p_assignment_id
      AND r.assignment_group_id IS NULL
      AND r.profile_id IS NOT NULL;

    IF v_skipped_not_in_group > 0 THEN
        v_kept_message := format(
            'Kept %s Forgejo %s for students who are not in a group.',
            v_skipped_not_in_group,
            CASE WHEN v_skipped_not_in_group = 1 THEN 'repository' ELSE 'repositories' END
        );
    END IF;

    IF cardinality(v_individual_repo_ids) = 0 THEN
        RETURN jsonb_build_object(
            'message', coalesce(v_kept_message, 'No individual repositories found for this assignment.'),
            'summary', jsonb_build_object(
                'repositories_enqueued_for_archive', 0,
                'repositories_deleted', 0,
                'submissions_deleted', 0,
                'repositories_skipped_unparseable', 0,
                'skipped_org_mismatch', 0,
                'skipped_org_mismatch_details', '[]'::jsonb,
                'forgejo_repositories_queued_for_archive', 0,
                'skipped_not_in_group', v_skipped_not_in_group
            )
        );
    END IF;

    SELECT coalesce(array_agg(s.id), '{}')
    INTO v_submission_ids
    FROM public.submissions s
    WHERE s.repository_id = ANY (v_individual_repo_ids);

    FOR v_repo IN
        SELECT r.id, r.repository, r.is_github_ready, r.git_provider
        FROM public.repositories r
        WHERE r.id = ANY (v_individual_repo_ids)
    LOOP
        IF v_repo.git_provider = 'forgejo' THEN
            IF v_repo.repository LIKE '%_/_%' THEN
                v_forgejo_queued := v_forgejo_queued + 1;
            END IF;
            CONTINUE;
        END IF;

        IF v_github_org IS NULL OR v_github_org = '' THEN
            RAISE EXCEPTION 'Course has no GitHub organization configured';
        END IF;

        IF v_repo.repository IS NULL
           OR v_repo.repository = ''
           OR position('/' IN v_repo.repository) = 0
        THEN
            v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
            CONTINUE;
        END IF;

        v_org_name := split_part(v_repo.repository, '/', 1);
        v_repo_name := split_part(v_repo.repository, '/', 2);

        IF v_org_name IS NULL OR v_org_name = '' OR v_repo_name IS NULL OR v_repo_name = '' THEN
            v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
            CONTINUE;
        END IF;

        IF v_org_name != v_github_org THEN
            v_skipped_org_mismatch := v_skipped_org_mismatch + 1;
            v_skipped_org_mismatch_details := v_skipped_org_mismatch_details || jsonb_build_array(
                jsonb_build_object(
                    'repository', v_repo.repository,
                    'org_name', v_org_name
                )
            );
            CONTINUE;
        END IF;

        IF coalesce(v_repo.is_github_ready, false) THEN
            PERFORM public.enqueue_github_archive_repo(
                p_class_id,
                v_org_name,
                v_repo_name,
                'cleanup-individual-repos-' || v_repo.id::text,
                'github'
            );
            v_enqueued := v_enqueued + 1;
        END IF;
    END LOOP;

    IF v_submission_ids IS NOT NULL AND cardinality(v_submission_ids) > 0 THEN
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        WHERE rcr.target_submission_id = ANY (v_submission_ids);

        UPDATE public.grader_results gr
        SET rerun_for_submission_id = NULL
        WHERE gr.rerun_for_submission_id = ANY (v_submission_ids);

        UPDATE public.assignment_leaderboard al
        SET submission_id = NULL
        WHERE al.submission_id = ANY (v_submission_ids);

        UPDATE public.deadline_regrade_candidates drc
        SET current_submission_id = CASE WHEN drc.current_submission_id = ANY (v_submission_ids) THEN NULL ELSE drc.current_submission_id END,
            staged_submission_id = CASE WHEN drc.staged_submission_id = ANY (v_submission_ids) THEN NULL ELSE drc.staged_submission_id END
        WHERE drc.current_submission_id = ANY (v_submission_ids)
           OR drc.staged_submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_regrade_request_comments srrc
        USING public.submission_regrade_requests srr
        WHERE srrc.submission_regrade_request_id = srr.id
          AND srr.submission_id = ANY (v_submission_ids);

        UPDATE public.submission_comments sc
        SET regrade_request_id = NULL
        WHERE sc.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        UPDATE public.submission_file_comments sfc
        SET regrade_request_id = NULL
        WHERE sfc.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        UPDATE public.submission_artifact_comments sac
        SET regrade_request_id = NULL
        WHERE sac.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        DELETE FROM public.submission_regrade_requests
        WHERE submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_artifact_comments sac
        USING public.submission_artifacts sa
        JOIN public.submissions s ON sa.submission_id = s.id
        WHERE sac.submission_artifact_id = sa.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_artifacts sa
        USING public.submissions s
        WHERE sa.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_file_comments sfc
        USING public.submission_files sf
        JOIN public.submissions s ON sf.submission_id = s.id
        WHERE sfc.submission_file_id = sf.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_files sf
        USING public.submissions s
        WHERE sf.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_comments sc
        USING public.submissions s
        WHERE sc.submission_id = s.id
          AND s.id = ANY (v_submission_ids)
          AND sc.regrade_request_id IS NULL;

        DELETE FROM public.grader_result_test_output grto
        USING public.grader_result_tests grt
        JOIN public.grader_results gr ON grt.grader_result_id = gr.id
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grto.grader_result_test_id = grt.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_result_tests grt
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grt.grader_result_id = gr.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_result_output gro
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE gro.grader_result_id = gr.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_results gr
        USING public.submissions s
        WHERE gr.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        UPDATE public.submissions s
        SET grading_review_id = NULL
        WHERE s.id = ANY (v_submission_ids)
          AND s.grading_review_id IS NOT NULL;

        DELETE FROM public.review_assignments ra
        WHERE ra.submission_id = ANY (v_submission_ids);

        -- Deleting the review assignments above records auto-assign tombstones, which reference
        -- submissions with NO ACTION.
        DELETE FROM public.auto_assign_review_tombstones t
        WHERE t.submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_ingestion_leases l
        WHERE l.submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submissions s
        WHERE s.id = ANY (v_submission_ids);
    END IF;

    v_deleted_repos := public.delete_repository_rows(v_individual_repo_ids);

    RETURN jsonb_build_object(
        'message', format(
            'Queued %s individual repositories for archival on GitHub and %s on Forgejo, and removed %s repository row(s) locally.',
            v_enqueued,
            v_forgejo_queued,
            v_deleted_repos
        ) || coalesce(' ' || v_kept_message, ''),
        'summary', jsonb_build_object(
            'repositories_enqueued_for_archive', v_enqueued,
            'repositories_deleted', v_deleted_repos,
            'submissions_deleted', coalesce(cardinality(v_submission_ids), 0)::integer,
            'repositories_skipped_unparseable', v_repositories_skipped_unparseable,
            'skipped_org_mismatch', v_skipped_org_mismatch,
            'skipped_org_mismatch_details', v_skipped_org_mismatch_details,
            'forgejo_repositories_queued_for_archive', v_forgejo_queued,
            'skipped_not_in_group', v_skipped_not_in_group
        )
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_assignment_with_all_data(
    p_assignment_id bigint,
    p_class_id bigint,
    p_enqueue_github_archives boolean DEFAULT false,
    p_expected_repository_ids bigint[] DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_assignment_title text;
    v_git_provider text;
    v_forgejo_names text[];
    v_forgejo_repositories jsonb := '[]'::jsonb;
    v_template_repo text;
    v_grader_repo text;
    v_assignment_group_ids bigint[];
    v_gradebook_column_id bigint;
    v_repository_ids bigint[];
    v_repository_names text[];
    v_github_repositories jsonb := '[]'::jsonb;
    v_target record;
    v_index integer := 0;
    v_archives_queued integer := 0;
    v_sync_msg_ids bigint[];
    v_low_priority_sync_msg_ids bigint[];
    v_handout_sync_msg_ids bigint[];
    v_syncs_in_flight integer := 0;
    v_syncs_cancelled integer := 0;
BEGIN
    -- Only service_role and postgres may call this (the grants set by
    -- 20261016120000_assignment_delete_atomic_archive.sql, which CREATE OR REPLACE keeps); authorization
    -- of the human behind the request is the calling edge function's job.

    -- Check if assignment exists and belongs to the specified class
    SELECT title, template_repo, git_provider INTO v_assignment_title, v_template_repo, v_git_provider
    FROM public.assignments
    WHERE id = p_assignment_id AND class_id = p_class_id FOR UPDATE; -- Lock the assignment row

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment not found or does not belong to this class'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Check for released submission reviews (safety check)
    IF EXISTS (
        SELECT 1 FROM public.submission_reviews sr
        JOIN public.submissions s ON sr.submission_id = s.id
        WHERE s.assignment_id = p_assignment_id AND sr.released = true
    ) THEN
        RAISE EXCEPTION 'Cannot delete assignment: This assignment has released submission reviews. Delete cannot proceed.'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Read before the autograder row is deleted below.
    SELECT grader_repo INTO v_grader_repo FROM public.autograder WHERE id = p_assignment_id;

    -- Lock this assignment's repository rows before looking at the queue. The only producer of
    -- handout syncs, queue_repository_syncs, locks the same rows (`FOR UPDATE OF r`, ordered by
    -- id, as here) before it enqueues. So a sync press either committed before this point, and
    -- its message is visible to the scan below, or it waits here and, once this transaction
    -- commits, finds the rows deleted and queues nothing. Without this lock it could enqueue
    -- after the scan and a worker could start on a repository this delete is about to archive.
    SELECT array_agg(id ORDER BY id) INTO v_repository_ids
      FROM (
        SELECT id FROM public.repositories
         WHERE assignment_id = p_assignment_id
         ORDER BY id
         FOR UPDATE
      ) locked;

    -- The repositories the caller ran its safety checks on (that each holds only template
    -- commits). A row created since then, e.g. by a repository-creation job that committed in
    -- between, has not been checked, and this call would archive it or, on the synchronous
    -- path, the edge function would DELETE it from GitHub, student work included. Now that the
    -- rows are locked the set cannot change, so compare it and let the caller re-check.
    IF p_expected_repository_ids IS NOT NULL
       AND COALESCE(v_repository_ids, ARRAY[]::bigint[])
           IS DISTINCT FROM COALESCE(ARRAY(SELECT DISTINCT u FROM unnest(p_expected_repository_ids) u ORDER BY u), ARRAY[]::bigint[])
    THEN
        RAISE EXCEPTION 'Cannot delete assignment: its repositories changed while the delete was being checked. Try again.'
            USING ERRCODE = 'serialization_failure';
    END IF;

    -- Handout syncs already queued for those repositories, on every queue a sync can be on:
    -- async_calls and async_calls_low_priority (the edge worker) and handout_sync (the git
    -- worker, 20261222130000, whose running test is different and is described at git_q).
    -- An unclaimed one would write a sync branch into a repository that is about to be
    -- archived, so it is cancelled. A RUNNING one (defined below) cannot be
    -- stopped from here: deleting its queue row does not stop the worker holding the envelope,
    -- which may be past its row check and mutating GitHub. So the delete refuses and the
    -- caller retries once it finishes. FOR UPDATE keeps the answer true for the rest of this
    -- transaction, because pgmq.read claims with FOR UPDATE SKIP LOCKED. (read_ct = 0 with a
    -- future vt is a delayed requeue, not a claim.)
    --
    -- The refusal applies only to a caller that leaves GitHub cleanup to this function. A
    -- caller passing p_enqueue_github_archives = false is an assignment-delete from before this
    -- migration, which has ALREADY committed its archive jobs: refusing it would leave those
    -- jobs archiving an assignment that stays live, the very failure this migration fixes. It
    -- gets the old behaviour (delete, cancel only what is not running) during the rollout.
    IF v_repository_ids IS NOT NULL THEN
        -- What counts as RUNNING, not merely queued:
        --   * a claimed message: read_ct > 0 and still invisible; or
        --   * a message whose handler has planted its marker on the repository row. A handler
        --     that outlives its visibility timeout (a batch of 4 has been measured at ~420s
        --     against the chart's 300s default) has a message that LOOKS unclaimed again while
        --     its worker is still mutating GitHub. Before any GitHub write the handler sets
        --     sync_data = {status: in_progress, msg_id, ...} and overwrites it when it ends,
        --     so the marker lasts exactly as long as the handler. Only markers whose message is
        --     still in the queue count: one whose message has left it (archived when the
        --     handler ended, dead-lettered, or replaced by a requeue under a new msg_id) is
        --     stale, so a crashed worker cannot pin an assignment for good.
        --   * a message some worker has read (read_ct > 0) while a drain lease for its org is
        --     live. The marker is one value per repository, so two overlapping handlers for the
        --     same repository (H2 and H3: queue_repository_syncs serializes nothing per
        --     repository) share it, and the newer one can overwrite and then clear it while the
        --     older one, past its timeout, is still running. What does last for every handler is
        --     the org slot it runs under: a leaseholder renews async_worker_slots while it works
        --     and releases it only after every in-flight message finishes. The org is the one
        --     the slot allocator charges a sync to (claim_org_slot_and_read,
        --     20260914120000_async_lease_pin_org.sql): the owner in args.repository_full_name,
        --     lowercased, on the same queue. No new handler can pick these messages up while
        --     this transaction holds them, so a live slot means one that already has may still
        --     be running. It is coarse (any work for the org keeps the slot live), so it is
        --     applied only to messages that have been read at least once.
        --     With org slots disabled (orgSlotGlobalCap 0, the chart default) there is no lease
        --     to consult and this arm never fires; production runs with them enabled.
        -- The window before the marker is written needs no check: the worker plants it with a
        -- guarded UPDATE of these repository rows, which this transaction holds locked; after
        -- the commit that UPDATE matches nothing and the worker drops the job without touching
        -- GitHub (retireStaleSync: "the repository row is gone").
        --
        -- One locked scan per queue (FOR UPDATE is not allowed under UNION, but is in a CTE).
        --
        -- The running tests use EXISTS against markers, never IN: an IN over a set holding a NULL
        -- yields NULL for a non-match, and a NULL `running` matches neither `WHERE running` nor
        -- `WHERE NOT running`, which would let the delete commit with that message still queued.
        WITH raw_markers AS (
            -- CASE, not a WHERE conjunct: SQL does not promise to test the pattern before
            -- the cast, and a malformed marker must be ignored rather than fail the delete.
            SELECT CASE WHEN sync_data->>'msg_id' ~ '^[0-9]{1,18}$' THEN (sync_data->>'msg_id')::bigint END AS msg_id
              FROM public.repositories
             WHERE id = ANY (v_repository_ids)
               AND sync_data->>'status' = 'in_progress'
        ), markers AS (
            -- A missing or malformed msg_id marks nothing as running.
            SELECT msg_id FROM raw_markers WHERE msg_id IS NOT NULL
        ), main_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        ), low_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls_low_priority'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls_low_priority q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        ), git_q AS (
            -- The git worker's queue (20261222130000). Its heartbeat keeps vt in the future for
            -- as long as a job runs, so a claimed message is a running one and there is no org
            -- slot to consult; the marker arm still covers a heartbeat that failed mid-job. A
            -- shadow copy pushes nothing and writes nothing to the repository, so it is never
            -- running and is always cancelled.
            SELECT q.msg_id,
                   q.message->'shadow' IS DISTINCT FROM 'true'::jsonb
                   AND ((q.read_ct > 0 AND q.vt > clock_timestamp())
                        OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)) AS running
              FROM pgmq.q_handout_sync q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        )
        SELECT (SELECT array_agg(msg_id) FROM main_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM low_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM git_q WHERE NOT running),
               (SELECT count(*) FROM main_q WHERE running) + (SELECT count(*) FROM low_q WHERE running)
                 + (SELECT count(*) FROM git_q WHERE running)
          INTO v_sync_msg_ids, v_low_priority_sync_msg_ids, v_handout_sync_msg_ids, v_syncs_in_flight;

        IF v_syncs_in_flight > 0 AND p_enqueue_github_archives THEN
            RAISE EXCEPTION 'Cannot delete assignment: % handout sync(s) for its repositories are running right now. Try again in a few minutes.',
                v_syncs_in_flight
                USING ERRCODE = 'object_in_use';
        END IF;

        IF v_sync_msg_ids IS NOT NULL THEN
            SELECT count(*) INTO v_syncs_cancelled FROM pgmq.delete('async_calls', v_sync_msg_ids);
        END IF;
        IF v_low_priority_sync_msg_ids IS NOT NULL THEN
            v_syncs_cancelled := v_syncs_cancelled
                + (SELECT count(*) FROM pgmq.delete('async_calls_low_priority', v_low_priority_sync_msg_ids));
        END IF;
        IF v_handout_sync_msg_ids IS NOT NULL THEN
            v_syncs_cancelled := v_syncs_cancelled
                + (SELECT count(*) FROM pgmq.delete('handout_sync', v_handout_sync_msg_ids));
        END IF;
    END IF;

    -- Get assignment group IDs for this assignment
    SELECT array_agg(id) INTO v_assignment_group_ids
    FROM public.assignment_groups
    WHERE assignment_id = p_assignment_id;

    -- Get the gradebook column ID for this assignment
    SELECT gradebook_column_id INTO v_gradebook_column_id
    FROM public.assignments
    WHERE id = p_assignment_id;

    -- Start transaction
    BEGIN
        -- Remove gradebook column dependencies first (if this assignment has a gradebook column)
        IF v_gradebook_column_id IS NOT NULL THEN
            UPDATE public.gradebook_columns
            SET dependencies = jsonb_set(
                COALESCE(dependencies, '{}'::jsonb),
                '{gradebook_columns}',
                to_jsonb(
                    array_remove(
                        ARRAY(SELECT jsonb_array_elements_text(COALESCE(dependencies->'gradebook_columns', '[]'::jsonb)))::bigint[],
                        v_gradebook_column_id
                    )
                )
            )
            WHERE class_id = p_class_id
              AND id != v_gradebook_column_id
              AND dependencies IS NOT NULL
              AND dependencies->'gradebook_columns' IS NOT NULL
              AND dependencies->'gradebook_columns' @> to_jsonb(ARRAY[v_gradebook_column_id]::bigint[]);
        END IF;

        -- Delete in order to respect foreign key constraints

        -- Delete submission regrade request comments
        DELETE FROM public.submission_regrade_request_comments srrc
        USING public.submission_regrade_requests srr
        WHERE srrc.submission_regrade_request_id = srr.id AND srr.assignment_id = p_assignment_id;

        -- Handle circular FK constraints: clear regrade_request_id references first
        UPDATE public.submission_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        UPDATE public.submission_file_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        UPDATE public.submission_artifact_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        -- Delete submission regrade requests (now safe after clearing circular FK)
        DELETE FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id;

        -- Delete submission artifact comments first (before submission artifacts)
        DELETE FROM public.submission_artifact_comments sac
        USING public.submission_artifacts sa
        JOIN public.submissions s ON sa.submission_id = s.id
        WHERE sac.submission_artifact_id = sa.id AND s.assignment_id = p_assignment_id;

        -- Delete submission artifacts (before submission files due to FK constraint)
        DELETE FROM public.submission_artifacts sa
        USING public.submissions s
        WHERE sa.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission file comments
        DELETE FROM public.submission_file_comments sfc
        USING public.submission_files sf
        JOIN public.submissions s ON sf.submission_id = s.id
        WHERE sfc.submission_file_id = sf.id AND s.assignment_id = p_assignment_id;

        -- Delete submission files
        DELETE FROM public.submission_files sf
        USING public.submissions s
        WHERE sf.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission comments (only those that don't reference regrade requests)
        DELETE FROM public.submission_comments sc
        USING public.submissions s
        WHERE sc.submission_id = s.id AND s.assignment_id = p_assignment_id
          AND sc.regrade_request_id IS NULL;

        -- Delete grader result test output first (before grader result tests)
        DELETE FROM public.grader_result_test_output grto
        USING public.grader_result_tests grt
        JOIN public.grader_results gr ON grt.grader_result_id = gr.id
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grto.grader_result_test_id = grt.id AND s.assignment_id = p_assignment_id;

        -- Delete grader result tests (before grader results)
        DELETE FROM public.grader_result_tests grt
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grt.grader_result_id = gr.id AND s.assignment_id = p_assignment_id;

        -- Delete grader result output (before grader results)
        DELETE FROM public.grader_result_output gro
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE gro.grader_result_id = gr.id AND s.assignment_id = p_assignment_id;

        -- Delete grader results
        DELETE FROM public.grader_results gr
        USING public.submissions s
        WHERE gr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Clear grading_review_id references before deleting submission reviews
        UPDATE public.submissions
        SET grading_review_id = NULL
        WHERE assignment_id = p_assignment_id AND grading_review_id IS NOT NULL;

        -- Delete review assignments (before submission reviews due to FK constraint)
        DELETE FROM public.review_assignments WHERE assignment_id = p_assignment_id;

        -- Deleting the review assignments above records auto-assign tombstones, which reference
        -- submissions with NO ACTION.
        DELETE FROM public.auto_assign_review_tombstones t
        USING public.submissions s
        WHERE t.submission_id = s.id AND s.assignment_id = p_assignment_id;

        DELETE FROM public.submission_ingestion_leases l
        USING public.submissions s
        WHERE l.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission reviews
        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- A check run can reference a submission even if its own repository will be kept.
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        FROM public.submissions s
        WHERE s.id = rcr.target_submission_id AND s.assignment_id = p_assignment_id;

        -- Delete deadline regrade reviews before deleting submissions and repositories.
        DELETE FROM public.deadline_regrade_candidates WHERE assignment_id = p_assignment_id;
        DELETE FROM public.deadline_regrade_batches WHERE assignment_id = p_assignment_id;

        -- Delete submissions
        DELETE FROM public.submissions WHERE assignment_id = p_assignment_id;

        -- Capture cleanup targets from the locked rows. The shared delete helper fires the
        -- repositories AFTER DELETE trigger, which queues Forgejo rows in the same transaction.
        SELECT array_agg(repository ORDER BY id) FILTER (WHERE git_provider = 'github'),
               array_agg(repository ORDER BY id) FILTER (WHERE git_provider = 'forgejo')
          INTO v_repository_names, v_forgejo_names
          FROM public.repositories
         WHERE id = ANY (v_repository_ids);

        PERFORM public.delete_repository_rows(v_repository_ids);

        -- Delete assignment group members
        DELETE FROM public.assignment_groups_members WHERE assignment_id = p_assignment_id;

        -- Delete assignment group invitations for this assignment's groups
        IF v_assignment_group_ids IS NOT NULL AND array_length(v_assignment_group_ids, 1) > 0 THEN
            DELETE FROM public.assignment_group_invitations
            WHERE assignment_group_id = ANY(v_assignment_group_ids);
        END IF;

        -- Delete assignment group join requests
        DELETE FROM public.assignment_group_join_request WHERE assignment_id = p_assignment_id;

        -- Delete due date exceptions before the groups: a group's exception
        -- references its group (NO ACTION).
        DELETE FROM public.assignment_due_date_exceptions WHERE assignment_id = p_assignment_id;

        -- Delete assignment groups
        DELETE FROM public.assignment_groups WHERE assignment_id = p_assignment_id;

        -- Clear rubric references in assignments before deleting rubrics
        UPDATE public.assignments
        SET grading_rubric_id = NULL,
            meta_grading_rubric_id = NULL,
            self_review_rubric_id = NULL
        WHERE id = p_assignment_id AND (
            grading_rubric_id IS NOT NULL OR
            meta_grading_rubric_id IS NOT NULL OR
            self_review_rubric_id IS NOT NULL
        );

        -- Delete rubric-related data (in dependency order)
        DELETE FROM public.rubric_checks rc
        USING public.rubric_criteria rcrit
        JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
        JOIN public.rubrics r ON rp.rubric_id = r.id
        WHERE rc.rubric_criteria_id = rcrit.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubric_criteria rcrit
        USING public.rubric_parts rp
        JOIN public.rubrics r ON rp.rubric_id = r.id
        WHERE rcrit.rubric_part_id = rp.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubric_parts rp
        USING public.rubrics r
        WHERE rp.rubric_id = r.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubrics WHERE assignment_id = p_assignment_id;

        -- Delete assignment handout commits (before assignment due to FK constraint)
        DELETE FROM public.assignment_handout_commits WHERE assignment_id = p_assignment_id;

        -- Delete autograder commits (before autograder due to FK constraint)
        DELETE FROM public.autograder_commits ac
        USING public.autograder a
        WHERE ac.autograder_id = a.id AND a.id = p_assignment_id;

        -- Delete autograder regression tests (before autograder due to FK constraint)
        DELETE FROM public.autograder_regression_test art
        USING public.autograder a
        WHERE art.autograder_id = a.id AND a.id = p_assignment_id;

        -- Delete autograder if exists
        DELETE FROM public.autograder WHERE id = p_assignment_id;

        -- Delete gradebook column students (before gradebook column due to FK constraint)
        IF v_gradebook_column_id IS NOT NULL THEN
            DELETE FROM public.gradebook_column_students
            WHERE gradebook_column_id = v_gradebook_column_id;
        END IF;

        -- Delete gradebook column (using the assignment's gradebook_column_id)
        DELETE FROM public.gradebook_columns
        WHERE id = (SELECT gradebook_column_id FROM public.assignments WHERE id = p_assignment_id);

        -- Finally, delete the assignment itself
        DELETE FROM public.assignments
        WHERE id = p_assignment_id AND class_id = p_class_id;

        -- GitHub targets: students, then template, then solution, deduplicated case-insensitively
        -- A Forgejo assignment's students and template are on Forgejo (handled below); its
        -- solution (grader) repo stays on GitHub (D6), so it is still a GitHub target.
        -- and limited to well-formed owner/repo names, matching collectGitHubRepoTargets in
        -- supabase/functions/assignment-delete/repositoryCleanup.ts. Malformed student names are
        -- skipped; the edge function rejects a malformed template/solution before calling.
        FOR v_target IN
            -- Parsed exactly like parseGitHubRepoFullName: trim ASCII spaces, split on '/', require
            -- exactly two parts, trim each, and require GitHub's name characters in both. "Org /
            -- repo" is Org/repo on both sides; a tab, newline or non-breaking space is invalid on
            -- both sides. Any difference would let the edge function validate a target that this
            -- loop drops or queues malformed.
            WITH raw AS (
                SELECT 'student'::text AS kind, name AS value, ord AS ord
                  FROM unnest(COALESCE(v_repository_names, ARRAY[]::text[])) WITH ORDINALITY AS u(name, ord)
                UNION ALL SELECT 'template', v_template_repo, 1000000001 WHERE v_git_provider = 'github'
                UNION ALL SELECT 'solution', v_grader_repo, 1000000002
            ), parts AS (
                SELECT kind, ord, string_to_array(btrim(value, ' '), '/') AS p
                  FROM raw WHERE btrim(value, ' ') <> ''
            ), parsed AS (
                SELECT kind, ord, btrim(p[1], ' ') AS org, btrim(p[2], ' ') AS repo
                  FROM parts WHERE cardinality(p) = 2
            ), valid AS (
                SELECT kind, ord, org, repo, org || '/' || repo AS full_name,
                       row_number() OVER (PARTITION BY lower(org || '/' || repo) ORDER BY ord) AS dup
                  FROM parsed
                 WHERE org ~ '^[A-Za-z0-9._-]+$' AND repo ~ '^[A-Za-z0-9._-]+$'
            )
            SELECT kind, full_name, org, repo
              FROM valid WHERE dup = 1 ORDER BY ord
        LOOP
            v_github_repositories := v_github_repositories
                || jsonb_build_object('kind', v_target.kind, 'full_name', v_target.full_name);
            IF p_enqueue_github_archives THEN
                -- Same debug_id shape as buildAssignmentDeleteArchiveDebugId.
                PERFORM public.enqueue_github_archive_repo(
                    p_class_id,
                    v_target.org,
                    v_target.repo,
                    format('assignment-delete-%s-%s-%s-%s', p_assignment_id, v_target.kind, v_index + 1,
                           left(regexp_replace(v_target.repo, '[^a-zA-Z0-9_.-]+', '-', 'g'), 80)),
                    -- The GitHub row is already deleted, so the host can't be read back by name.
                    p_git_provider => 'github'
                );
                v_archives_queued := v_archives_queued + 1;
            END IF;
            v_index := v_index + 1;
        END LOOP;

        -- Forgejo targets: students, then the template, in the same {kind, full_name} shape,
        -- lowercased like every Forgejo name Pawtograder stores. All of them are queued for
        -- forgejo-reconciler to archive, inside this transaction, whatever cleanup the caller
        -- then does: the queue is the guarantee and an immediate delete only an optimisation,
        -- as on GitHub. Students were queued by the trigger; ON CONFLICT makes this a no-op
        -- for them. The template is queued here (and by the assignments AFTER DELETE trigger).
        WITH raw AS (
            SELECT 'student'::text AS kind, lower(btrim(name)) AS full_name, ord
              FROM unnest(COALESCE(v_forgejo_names, ARRAY[]::text[])) WITH ORDINALITY AS u(name, ord)
            UNION ALL
            SELECT 'template', lower(btrim(v_template_repo)), 1000000001 WHERE v_git_provider = 'forgejo'
        ), valid AS (
            SELECT kind, full_name, ord,
                   row_number() OVER (PARTITION BY full_name ORDER BY ord) AS dup
              FROM raw
             WHERE full_name ~ '^[a-z0-9._-]+/[a-z0-9._-]+$'
        )
        SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', kind, 'full_name', full_name) ORDER BY ord), '[]'::jsonb)
          INTO v_forgejo_repositories
          FROM valid WHERE dup = 1;

        PERFORM public.queue_forgejo_repo_archives(
            ARRAY(SELECT p_class_id FROM jsonb_array_elements(v_forgejo_repositories)),
            ARRAY(SELECT t->>'full_name' FROM jsonb_array_elements(v_forgejo_repositories) t)
        );

        RETURN jsonb_build_object(
            'success', true,
            'message', format('Assignment "%s" has been successfully deleted along with all related data.', v_assignment_title),
            'assignment_id', p_assignment_id,
            'class_id', p_class_id,
            'github_repositories', v_github_repositories,
            'github_archives_queued', v_archives_queued,
            'forgejo_repositories', v_forgejo_repositories,
            'handout_syncs_cancelled', v_syncs_cancelled
        );

    EXCEPTION
        WHEN OTHERS THEN
            RAISE;
    END;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[]) TO service_role, postgres;

-- ---------------------------------------------------------------------------------------------
-- 9. Review assignment needs a submission that is ready to grade
-- ---------------------------------------------------------------------------------------------
-- The review pages already keep unready submissions out of Assign Single Review, Bulk Assign and
-- Reassign (findUnreadyActiveSubmissionIds in lib/gradingAutomation.ts), but only in the browser.
-- This section makes the database refuse the same work: bulk_assign_reviews skips and reports a
-- draft whose submission is not ready, and a trigger (20261226110050) refuses a direct insert of a
-- review assignment on one. The auto-assign engine leaves out the same submissions (section 7), and
-- self-review assignments come from SECURITY DEFINER functions the trigger does not reach.

-- _submission_review_unready_reason, which decides readiness, is defined in section 7.


-- bulk_assign_reviews: from 20261226100000_review_followups_2.sql (#1543), the newest definition. The
-- signature is unchanged, so it is replaced in place; its grants and comment are set again below so
-- this file states them. Only the readiness skip is new:
--   * Before a reassignment removes anything, the drafted submissions whose review would land on a
--     submission that is not ready are read once (v_unready_submission_ids). The review lands on the
--     drafted submission, or, when that is inactive, on the submitter's newest active one, where
--     Phase 2 moves it. _submission_review_unready_reason decides.
--   * A reassignment does not remove the replaced grader's reviews of those submissions, as for a
--     conflicted submission: they stay with the grader whose work was being moved.
--   * Their drafts are skipped in the loop, before the conflict and automation checks, so a draft is
--     counted under one skip only. The result reports them (skipped_unready and
--     skipped_unready_submission_ids, the drafted ids), as it reports the other skips.
CREATE OR REPLACE FUNCTION "public"."bulk_assign_reviews"(
    "p_class_id" bigint,
    "p_assignment_id" bigint,
    "p_rubric_id" bigint,
    "p_draft_assignments" "jsonb",
    "p_due_date" timestamp with time zone,
    "p_replace_assignee_profile_id" uuid DEFAULT NULL
) RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    set statement_timeout to '3min'
AS $$
DECLARE
    v_result jsonb := jsonb_build_object('success', true);
    v_assignment record;
    v_assignments_created integer := 0;
    v_assignments_updated integer := 0;
    v_assignments_retargeted integer := 0;
    v_assignments_reopened integer := 0;  -- NEW: Track assignments that had completed_at cleared
    v_parts_created integer := 0;
    v_submission_reviews_created integer := 0;
    v_current_review_assignment_id bigint;
    v_draft_assignment jsonb;
    v_submission_review_id bigint;
    v_sr_was_inserted boolean := false;
    v_assignee_profile_id uuid;
    v_submission_id bigint;
    v_rubric_part_id bigint;
    v_has_specific_parts boolean;
    v_review_assignment_ids bigint[] := '{}';
    v_existing_completed_at timestamp with time zone;  -- NEW: Track if existing assignment was completed
    v_assignments_replaced integer := 0;
    v_skipped_auto_assigned integer := 0;
    v_skipped_auto_assigned_submission_ids bigint[] := '{}'::bigint[];
    v_submission_profile_id uuid;
    v_submission_group_id bigint;
    v_skipped_conflicts integer := 0;
    v_skipped_conflict_submission_ids bigint[] := '{}'::bigint[];
    v_replace_conflict_submission_ids bigint[] := '{}'::bigint[];
    v_eligible_assignee_ids uuid[];
    v_bad_assignee_count integer;
    v_bad_assignees text;
    v_replace_tracked_submission_ids bigint[] := '{}'::bigint[];
    v_track_review_assignment_ids bigint[] := '{}'::bigint[];
    v_created_review_assignment_ids bigint[] := '{}'::bigint[];
    v_retarget_skipped_ids bigint[] := '{}'::bigint[];
    v_retarget_removed_ids bigint[] := '{}'::bigint[];
    v_retarget_removed_parts integer := 0;
    v_retarget_reviews_created integer := 0;
    v_unready_submission_ids bigint[] := '{}'::bigint[];
    v_skipped_unready integer := 0;
    v_skipped_unready_submission_ids bigint[] := '{}'::bigint[];
BEGIN
    set statement_timeout to '3min';

    -- Authorization (#1010): manage_review_assignments in the class, the check the Manage Review
    -- Assignments pages, Run Auto-Assign Now and the review_assignments SELECT and DELETE policies
    -- use. IS NOT TRUE refuses a NULL class id too. The service role holds no capabilities
    -- (auth.uid() is NULL), so it is refused, as it was by the instructor check this replaces; the
    -- pages and the CLI all call this as the signed-in user.
    IF (p_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))) IS NOT TRUE THEN
        RAISE EXCEPTION 'Access denied: manage_review_assignments capability required'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Validate that the assignment belongs to the class
    SELECT * INTO v_assignment
    FROM public.assignments
    WHERE id = p_assignment_id AND class_id = p_class_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment % not found in class %', p_assignment_id, p_class_id;
    END IF;

    -- Validate that the rubric exists and belongs to the assignment
    IF NOT EXISTS (
        SELECT 1 FROM public.rubrics
        WHERE id = p_rubric_id AND assignment_id = p_assignment_id
    ) THEN
        RAISE EXCEPTION 'Rubric % not found for assignment %', p_rubric_id, p_assignment_id;
    END IF;

    -- Grading automation (#1530): _auto_assign_reviews_for_assignment holds this advisory lock
    -- exclusively while it plans and inserts. Holding it shared here means a cron run or Run Now
    -- and a manual bulk assignment for the same assignment never interleave, while two manual
    -- bulk assignments still run side by side as before. Taken before any row is written, so it
    -- cannot invert a row-lock order. Only the grading rubric is automated, so only it waits.
    IF p_rubric_id = v_assignment.grading_rubric_id THEN
        PERFORM pg_advisory_xact_lock_shared(
            hashtext('pawtograder_auto_assign_reviews'),
            (p_assignment_id % 2147483647)::integer
        );
    END IF;

    -- Who can be given review work, read once for the whole call: the engine's rule
    -- (_class_review_assignee_profile_ids).
    v_eligible_assignee_ids := public._class_review_assignee_profile_ids(p_class_id);

    -- The assignee must be able to grade: an active grader or instructor of the class whose
    -- class role holds grade_submissions. Otherwise a holder of manage_review_assignments
    -- without grade_submissions could assign a review to itself and then write it as its
    -- assignee. Refuses the whole call, as the old grader-or-instructor check did. IS NOT TRUE
    -- refuses a draft with no assignee too. Every draft is checked here, before a reassignment
    -- removes anything, and the error names every assignee that cannot be given work, in the
    -- order of the drafts.
    SELECT count(*), string_agg(COALESCE(b.assignee::text, '(none)'), ', ' ORDER BY b.first_ord)
    INTO v_bad_assignee_count, v_bad_assignees
    FROM (
        SELECT (d.elem->>'assignee_profile_id')::uuid AS assignee, min(d.ord) AS first_ord
        FROM jsonb_array_elements(p_draft_assignments) WITH ORDINALITY AS d(elem, ord)
        GROUP BY 1
    ) b
    WHERE (b.assignee = ANY (v_eligible_assignee_ids)) IS NOT TRUE;
    IF v_bad_assignee_count > 0 THEN
        RAISE EXCEPTION '% % cannot be assigned reviews in class %: they need an active grader or instructor role that holds grade_submissions',
            CASE WHEN v_bad_assignee_count = 1 THEN 'Assignee' ELSE 'Assignees' END, v_bad_assignees, p_class_id
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Readiness (#1544): the drafted submissions whose review would land on a submission that is not
    -- ready to grade (_submission_review_unready_reason). That is the drafted submission itself, or,
    -- when it is inactive, its submitter's newest active one, which Phase 2 moves the review onto.
    -- Read once, before a reassignment removes anything, like the conflicts below; the loop skips
    -- these drafts and a reassignment keeps the replaced grader's reviews of them.
    SELECT COALESCE(array_agg(d.submission_id ORDER BY d.submission_id), '{}'::bigint[])
    INTO v_unready_submission_ids
    FROM (
        SELECT DISTINCT (elem->>'submission_id')::bigint AS submission_id
        FROM jsonb_array_elements(p_draft_assignments) AS elem
    ) d
    JOIN public.submissions s
      ON s.id = d.submission_id
     AND s.assignment_id = p_assignment_id
     AND s.class_id = p_class_id
    LEFT JOIN LATERAL (
        SELECT s2.id
        FROM public.submissions s2
        WHERE NOT s.is_active
          AND s2.assignment_id = s.assignment_id
          AND s2.class_id = s.class_id
          AND s2.is_active = true
          AND (
                (s.assignment_group_id IS NOT NULL AND s2.assignment_group_id = s.assignment_group_id)
             OR (s.assignment_group_id IS NULL AND s2.assignment_group_id IS NULL AND s2.profile_id = s.profile_id)
          )
        ORDER BY s2.created_at DESC
        LIMIT 1
    ) current_sub ON TRUE
    WHERE public._submission_review_unready_reason(COALESCE(current_sub.id, s.id)) IS NOT NULL;

    -- Reassignment (#1530): remove the replaced grader's unfinished reviews of the drafted
    -- submissions in the same transaction that creates their replacements, so a failed call loses
    -- nothing. The work is handed to someone else, not unassigned, so no auto-assign tombstone is
    -- recorded for it.
    IF p_replace_assignee_profile_id IS NOT NULL THEN
        -- A submission with a draft whose assignee has a grading conflict with it keeps the
        -- replaced grader: its drafts are all skipped in the loop below, so removing that
        -- grader's review would leave the work unassigned. This is the only conflict check on a
        -- reassignment. The loop does not look again, so a conflict recorded while the call runs
        -- can't skip a draft whose old review is already gone.
        SELECT COALESCE(array_agg(DISTINCT s.id), '{}'::bigint[])
        INTO v_replace_conflict_submission_ids
        FROM jsonb_array_elements(p_draft_assignments) AS elem
        JOIN public.submissions s
          ON s.id = (elem->>'submission_id')::bigint
         AND s.assignment_id = p_assignment_id
         AND s.class_id = p_class_id
        WHERE (elem->>'assignee_profile_id')::uuid = ANY (
            public._submission_conflicted_grader_profile_ids(p_class_id, p_assignment_id, s.profile_id, s.assignment_group_id)
        );

        -- The replaced reviews that automation made. Their tracking rows go with them (ON DELETE
        -- CASCADE), so the replacements created in the loop are tracked in their place.
        SELECT COALESCE(array_agg(DISTINCT ra.submission_id), '{}'::bigint[])
        INTO v_replace_tracked_submission_ids
        FROM public.review_assignments ra
        JOIN public.auto_assigned_review_assignments aara
          ON aara.review_assignment_id = ra.id
        WHERE ra.class_id = p_class_id
          AND ra.assignment_id = p_assignment_id
          AND ra.rubric_id = p_rubric_id
          AND ra.assignee_profile_id = p_replace_assignee_profile_id
          AND ra.completed_at IS NULL
          AND ra.submission_id IN (
              SELECT (elem->>'submission_id')::bigint
              FROM jsonb_array_elements(p_draft_assignments) AS elem
          )
          AND NOT (ra.submission_id = ANY (v_replace_conflict_submission_ids))
          AND NOT (ra.submission_id = ANY (v_unready_submission_ids));

        PERFORM set_config('pawtograder.suppress_auto_assign_tombstone', '1', true);
        DELETE FROM public.review_assignments ra
        WHERE ra.class_id = p_class_id
          AND ra.assignment_id = p_assignment_id
          AND ra.rubric_id = p_rubric_id
          AND ra.assignee_profile_id = p_replace_assignee_profile_id
          AND ra.completed_at IS NULL
          AND ra.submission_id IN (
              SELECT (elem->>'submission_id')::bigint
              FROM jsonb_array_elements(p_draft_assignments) AS elem
          )
          AND NOT (ra.submission_id = ANY (v_replace_conflict_submission_ids))
          AND NOT (ra.submission_id = ANY (v_unready_submission_ids));
        GET DIAGNOSTICS v_assignments_replaced = ROW_COUNT;
        PERFORM set_config('pawtograder.suppress_auto_assign_tombstone', '0', true);
    END IF;

    -- Process each draft assignment
    FOR v_draft_assignment IN SELECT * FROM jsonb_array_elements(p_draft_assignments)
    LOOP
        -- Reset variables for this iteration
        v_current_review_assignment_id := NULL;
        v_existing_completed_at := NULL;  -- NEW: Reset for each iteration
        v_assignee_profile_id := (v_draft_assignment->>'assignee_profile_id')::uuid;
        v_submission_id := (v_draft_assignment->>'submission_id')::bigint;
        v_rubric_part_id := CASE
            WHEN v_draft_assignment->>'rubric_part_id' = 'null' OR v_draft_assignment->>'rubric_part_id' IS NULL
            THEN NULL
            ELSE (v_draft_assignment->>'rubric_part_id')::bigint
        END;
        v_has_specific_parts := v_rubric_part_id IS NOT NULL;

        -- If specific rubric part specified, validate it belongs to rubric
        IF v_has_specific_parts THEN
            PERFORM 1 FROM public.rubric_parts rp WHERE rp.id = v_rubric_part_id AND rp.rubric_id = p_rubric_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Rubric part % does not belong to rubric %', v_rubric_part_id, p_rubric_id
                USING ERRCODE = 'foreign_key_violation';
            END IF;
        END IF;

        -- Validate the submission belongs to this class/assignment (do not require is_active).
        -- Its student and group are kept for the grading-conflict check below.
        SELECT s.profile_id, s.assignment_group_id
        INTO v_submission_profile_id, v_submission_group_id
        FROM public.submissions s
        WHERE s.id = v_submission_id
          AND s.assignment_id = p_assignment_id
          AND s.class_id = p_class_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Invalid submission_id % for assignment % / class %', v_submission_id, p_assignment_id, p_class_id
                USING ERRCODE = 'foreign_key_violation';
        END IF;

        -- (#1544) A draft whose review would land on a submission that is not ready to grade is
        -- skipped and reported, decided before a reassignment removed anything
        -- (v_unready_submission_ids, above).
        IF v_submission_id = ANY (v_unready_submission_ids) THEN
            v_skipped_unready := v_skipped_unready + 1;
            IF NOT (v_submission_id = ANY (v_skipped_unready_submission_ids)) THEN
                v_skipped_unready_submission_ids := array_append(v_skipped_unready_submission_ids, v_submission_id);
            END IF;
            CONTINUE;
        END IF;

        -- Never give a grader a submission by a student they have a grading conflict with, or by a
        -- group with such a member: the engine's rule, from the same function. The draft is skipped
        -- and reported rather than failing the call. On a reassignment the decision was made before
        -- the replaced grader's reviews were removed (v_replace_conflict_submission_ids, above):
        -- every draft of a submission with a conflicted draft is skipped, and no other is.
        IF (p_replace_assignee_profile_id IS NULL AND v_assignee_profile_id = ANY (
               public._submission_conflicted_grader_profile_ids(
                   p_class_id, p_assignment_id, v_submission_profile_id, v_submission_group_id
               )
           ))
           OR v_submission_id = ANY (v_replace_conflict_submission_ids) THEN
            v_skipped_conflicts := v_skipped_conflicts + 1;
            IF NOT (v_submission_id = ANY (v_skipped_conflict_submission_ids)) THEN
                v_skipped_conflict_submission_ids := array_append(v_skipped_conflict_submission_ids, v_submission_id);
            END IF;
            CONTINUE;
        END IF;

        -- Grading automation (#1530) may have assigned this submission to another grader after the
        -- caller built its drafts (the bulk-assign dialog drafts only unassigned submissions). Skip
        -- the draft instead of adding a second grader, and report it in the result. A reassignment
        -- (p_replace_assignee_profile_id) moves existing work rather than filling a gap, so it
        -- cannot add a grader the submission did not already have, and is not skipped.
        IF p_replace_assignee_profile_id IS NULL AND EXISTS (
            SELECT 1
            FROM public.review_assignments ra_auto
            JOIN public.auto_assigned_review_assignments aara
              ON aara.review_assignment_id = ra_auto.id
            WHERE ra_auto.submission_id = v_submission_id
              AND ra_auto.rubric_id = p_rubric_id
              AND ra_auto.assignee_profile_id IS DISTINCT FROM v_assignee_profile_id
        ) THEN
            v_skipped_auto_assigned := v_skipped_auto_assigned + 1;
            IF NOT (v_submission_id = ANY (v_skipped_auto_assigned_submission_ids)) THEN
                v_skipped_auto_assigned_submission_ids := array_append(v_skipped_auto_assigned_submission_ids, v_submission_id);
            END IF;
            CONTINUE;
        END IF;

        -- Ensure submission_review exists (idempotent operation)
        INSERT INTO public.submission_reviews (
            submission_id,
            rubric_id,
            class_id,
            name,
            total_score,
            total_autograde_score,
            tweak
        ) VALUES (
            v_submission_id,
            p_rubric_id,
            p_class_id,
            (SELECT name FROM public.rubrics WHERE id = p_rubric_id),
            0,
            0,
            0
        )
        ON CONFLICT (submission_id, rubric_id) DO UPDATE SET
            tweak = public.submission_reviews.tweak
        RETURNING id, (xmax = 0) AS was_inserted INTO v_submission_review_id, v_sr_was_inserted;

        -- Only increment counter when an actual insert occurred
        IF v_sr_was_inserted THEN
            v_submission_reviews_created := v_submission_reviews_created + 1;
        END IF;

        -- Ensure we have a valid submission_review_id before proceeding
        IF v_submission_review_id IS NULL THEN
            SELECT id INTO v_submission_review_id
            FROM public.submission_reviews
            WHERE submission_id = v_submission_id AND rubric_id = p_rubric_id;
        END IF;

        IF v_submission_review_id IS NULL THEN
            RAISE EXCEPTION 'Failed to create or retrieve submission_review for submission_id % and rubric_id %',
                v_submission_id, p_rubric_id
                USING ERRCODE = 'internal_error';
        END IF;

        -- Check if review_assignment already exists for this assignee + submission_review
        -- NEW: Also capture completed_at to know if we need to reopen it later
        SELECT id, completed_at
        INTO v_current_review_assignment_id, v_existing_completed_at
        FROM public.review_assignments
        WHERE assignee_profile_id = v_assignee_profile_id
          AND submission_review_id = v_submission_review_id;

        IF v_current_review_assignment_id IS NOT NULL THEN
            -- Row exists, just update due_date (completed_at handling moved to after rubric part insertion)
            UPDATE public.review_assignments
            SET due_date = p_due_date
            WHERE id = v_current_review_assignment_id;

            v_assignments_updated := v_assignments_updated + 1;
        ELSE
            -- Row doesn't exist, insert new
            INSERT INTO public.review_assignments (
                assignee_profile_id,
                submission_id,
                submission_review_id,
                assignment_id,
                rubric_id,
                class_id,
                due_date,
                completed_at
            ) VALUES (
                v_assignee_profile_id,
                v_submission_id,
                v_submission_review_id,
                p_assignment_id,
                p_rubric_id,
                p_class_id,
                p_due_date,
                NULL
            )
            RETURNING id INTO v_current_review_assignment_id;

            v_assignments_created := v_assignments_created + 1;
            v_created_review_assignment_ids := array_append(v_created_review_assignment_ids, v_current_review_assignment_id);

            -- A reassignment hands on automation's work: the new review stays automation's. It is
            -- tracked after Phase 2 (below), so its retarget there keeps the caller's due date.
            IF v_submission_id = ANY (v_replace_tracked_submission_ids) THEN
                v_track_review_assignment_ids := array_append(v_track_review_assignment_ids, v_current_review_assignment_id);
            END IF;
        END IF;

        -- Track IDs we just touched for later retargeting
        v_review_assignment_ids := array_append(v_review_assignment_ids, v_current_review_assignment_id);

        -- Handle rubric parts if specified
        IF v_has_specific_parts THEN
            -- Check if this part assignment already exists
            IF NOT EXISTS (
                SELECT 1 FROM public.review_assignment_rubric_parts
                WHERE review_assignment_id = v_current_review_assignment_id
                  AND rubric_part_id = v_rubric_part_id
            ) THEN
                INSERT INTO public.review_assignment_rubric_parts (
                    review_assignment_id,
                    rubric_part_id,
                    class_id
                ) VALUES (
                    v_current_review_assignment_id,
                    v_rubric_part_id,
                    p_class_id
                );

                v_parts_created := v_parts_created + 1;

                -- FIX: If we just added a NEW rubric part to an existing COMPLETED review_assignment,
                -- we need to clear completed_at and completed_by so the new work shows as pending.
                -- This handles the case where a TA completed grading one rubric part, and is now
                -- being assigned additional rubric parts for the same submission.
                IF v_existing_completed_at IS NOT NULL THEN
                    UPDATE public.review_assignments
                    SET completed_at = NULL,
                        completed_by = NULL
                    WHERE id = v_current_review_assignment_id;

                    v_assignments_reopened := v_assignments_reopened + 1;
                END IF;
            END IF;
        END IF;
    END LOOP;

    -- Phase 2: Retarget any assignments that point at inactive submissions
    -- to the currently active submission for the same assignment and
    -- student/group. Also ensure corresponding submission_reviews exist.
    --
    -- (#1543 delta L3) A review is not moved onto a current submission that already has a review of
    -- this rubric overlapping its work (target_taken): the same grader's, which the move would collide
    -- with (one review per grader and submission review), or another grader's where either review
    -- covers the whole rubric or both cover a common part. Grading automation can assign the current
    -- submission between a caller's plan and this call, since a review left on the superseded
    -- submission does not count as covering it; the move then gave two graders the same work. The
    -- review stays where it is and is reported (skipped_retargets). One this call created is removed
    -- below instead, as if its draft had been skipped.
    WITH candidate_ra AS (
        SELECT ra.id AS review_assignment_id,
               ra.rubric_id,
               ra.assignee_profile_id,
               ra.submission_id AS old_submission_id,
               s_old.assignment_id,
               s_old.class_id,
               s_old.profile_id,
               s_old.assignment_group_id
        FROM public.review_assignments ra
        JOIN public.submissions s_old ON s_old.id = ra.submission_id
        WHERE ra.id = ANY (v_review_assignment_ids)
          AND s_old.is_active = false
    ), new_active AS (
        SELECT cra.review_assignment_id,
               cra.rubric_id,
               cra.old_submission_id,
               s_new.id AS new_submission_id,
               EXISTS (
                   SELECT 1
                   FROM public.review_assignments occ
                   WHERE occ.submission_id = s_new.id
                     AND occ.rubric_id = cra.rubric_id
                     AND (
                         occ.assignee_profile_id = cra.assignee_profile_id
                         OR NOT EXISTS (
                             SELECT 1 FROM public.review_assignment_rubric_parts p
                             WHERE p.review_assignment_id = cra.review_assignment_id
                         )
                         OR NOT EXISTS (
                             SELECT 1 FROM public.review_assignment_rubric_parts p
                             WHERE p.review_assignment_id = occ.id
                         )
                         OR EXISTS (
                             SELECT 1
                             FROM public.review_assignment_rubric_parts p_mine
                             JOIN public.review_assignment_rubric_parts p_occ
                               ON p_occ.rubric_part_id = p_mine.rubric_part_id
                             WHERE p_mine.review_assignment_id = cra.review_assignment_id
                               AND p_occ.review_assignment_id = occ.id
                         )
                     )
               ) AS target_taken
        FROM candidate_ra cra
        JOIN LATERAL (
            SELECT s2.id
            FROM public.submissions s2
            WHERE s2.assignment_id = cra.assignment_id
              AND s2.class_id = cra.class_id
              AND s2.is_active = true
              AND (
                    (cra.assignment_group_id IS NOT NULL AND s2.assignment_group_id = cra.assignment_group_id)
                 OR (cra.assignment_group_id IS NULL AND s2.assignment_group_id IS NULL AND s2.profile_id = cra.profile_id)
              )
            ORDER BY s2.created_at DESC
            LIMIT 1
        ) s_new ON TRUE
    ), retarget AS (
        SELECT na.review_assignment_id, na.rubric_id, na.old_submission_id, na.new_submission_id
        FROM new_active na
        WHERE NOT na.target_taken
    ), ensured_sr AS (
        -- Use DISTINCT ON to prevent duplicate (submission_id, rubric_id) inserts
        -- when multiple review assignments retarget to the same submission/rubric combination
        INSERT INTO public.submission_reviews (
            submission_id,
            rubric_id,
            class_id,
            name,
            total_score,
            total_autograde_score,
            tweak
        )
        SELECT DISTINCT ON (na.new_submission_id, na.rubric_id)
               na.new_submission_id,
               na.rubric_id,
               p_class_id,
               (SELECT name FROM public.rubrics WHERE id = na.rubric_id),
               0,
               0,
               0
        FROM retarget na
        ORDER BY na.new_submission_id, na.rubric_id, na.review_assignment_id
        ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = public.submission_reviews.tweak
        RETURNING submission_id, rubric_id, id, (xmax = 0) AS was_inserted
    ), updated_ra AS (
        -- (#1543 delta) Joined to ensured_sr, not to the submission_reviews table: every part of this
        -- statement reads the table as it was before the statement, so a review row ensured_sr has just
        -- inserted is not there, and a review whose current submission had none for the rubric was left
        -- behind without a word. ensured_sr returns every pair, inserted or already present (ON
        -- CONFLICT DO UPDATE returns the existing row).
        SELECT ra.id AS review_assignment_id,
               na.new_submission_id,
               sr.id AS new_submission_review_id
        FROM retarget na
        JOIN public.review_assignments ra ON ra.id = na.review_assignment_id
        JOIN ensured_sr sr ON sr.submission_id = na.new_submission_id AND sr.rubric_id = na.rubric_id
    ), retargeted AS (
        UPDATE public.review_assignments ra
        SET submission_id = ura.new_submission_id,
            submission_review_id = ura.new_submission_review_id,
            completed_at = NULL,
            completed_by = NULL
        FROM updated_ra ura
        WHERE ra.id = ura.review_assignment_id
        RETURNING ra.id
    )
    SELECT (SELECT count(*) FROM retargeted)::integer,
           COALESCE(
               (SELECT array_agg(na.review_assignment_id ORDER BY na.review_assignment_id)
                FROM new_active na
                WHERE na.target_taken),
               '{}'::bigint[]
           ),
           (SELECT count(*) FROM ensured_sr WHERE ensured_sr.was_inserted)::integer
    INTO v_assignments_retargeted, v_retarget_skipped_ids, v_retarget_reviews_created;

    -- The review rows Phase 2 created count with the loop's (submission_reviews_created).
    v_submission_reviews_created := v_submission_reviews_created + v_retarget_reviews_created;

    -- A review this call created and could not move was drafted for a submission superseded since,
    -- whose current submission is already taken. It is removed, as the loop would have skipped its
    -- draft, rather than left on the superseded submission. The work is not being unassigned, so no
    -- auto-assign tombstone is recorded. Each of its rubric parts was created by this call too.
    v_retarget_removed_ids := ARRAY(
        SELECT unnest(v_retarget_skipped_ids)
        INTERSECT
        SELECT unnest(v_created_review_assignment_ids)
    );
    IF cardinality(v_retarget_removed_ids) > 0 THEN
        SELECT count(*)::integer
        INTO v_retarget_removed_parts
        FROM public.review_assignment_rubric_parts rarp
        WHERE rarp.review_assignment_id = ANY (v_retarget_removed_ids);

        PERFORM set_config('pawtograder.suppress_auto_assign_tombstone', '1', true);
        DELETE FROM public.review_assignments ra
        WHERE ra.id = ANY (v_retarget_removed_ids);
        PERFORM set_config('pawtograder.suppress_auto_assign_tombstone', '0', true);

        v_assignments_created := v_assignments_created - cardinality(v_retarget_removed_ids);
        v_parts_created := v_parts_created - v_retarget_removed_parts;
    END IF;

    -- (#1543 review L2) Track the reviews that replace automated ones only now. Tracked before Phase 2,
    -- one drafted on an inactive submission had its retarget above fire
    -- trg_refresh_auto_assigned_review_due_date, which moved the due date the caller chose to the
    -- policy's. Later resubmissions and extensions still refresh it, as for any automated review.
    IF cardinality(v_track_review_assignment_ids) > 0 THEN
        INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id)
        SELECT DISTINCT t.review_assignment_id, p_class_id
        FROM unnest(v_track_review_assignment_ids) AS t(review_assignment_id)
        WHERE NOT (t.review_assignment_id = ANY (v_retarget_removed_ids))
        ON CONFLICT (review_assignment_id) DO NOTHING;
    END IF;

    -- Build result
    v_result := jsonb_build_object(
        'success', true,
        'assignments_created', v_assignments_created,
        'assignments_updated', v_assignments_updated,
        'assignments_retargeted', v_assignments_retargeted,
        'assignments_reopened', v_assignments_reopened,
        'assignments_replaced', v_assignments_replaced,
        'parts_created', v_parts_created,
        'submission_reviews_created', v_submission_reviews_created,
        'skipped_auto_assigned', v_skipped_auto_assigned,
        'skipped_auto_assigned_submission_ids', to_jsonb(v_skipped_auto_assigned_submission_ids),
        'skipped_conflicts', v_skipped_conflicts,
        'skipped_conflict_submission_ids', to_jsonb(v_skipped_conflict_submission_ids),
        'skipped_unready', v_skipped_unready,
        'skipped_unready_submission_ids', to_jsonb(v_skipped_unready_submission_ids),
        'skipped_retargets', cardinality(v_retarget_skipped_ids),
        'skipped_retarget_review_assignment_ids', to_jsonb(ARRAY(
            SELECT t.id
            FROM unnest(v_retarget_skipped_ids) AS t(id)
            WHERE NOT (t.id = ANY (v_retarget_removed_ids))
            ORDER BY t.id
        )),
        'total_processed', jsonb_array_length(p_draft_assignments)
    );

    RETURN v_result;

EXCEPTION
    WHEN OTHERS THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', SQLERRM,
            'error_code', SQLSTATE
        );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid) IS
'Bulk assigns review assignments with proper authorization checks. Requires the manage_review_assignments
capability in the class (#1010); before 20261225110000 it required the instructor role.
Handles creation of submission_reviews, review_assignments, and review_assignment_rubric_parts atomically.
Uses explicit SELECT + INSERT/UPDATE to properly handle assigning multiple rubric parts to the same person
for the same submission by reusing the existing review_assignment row.
FIX (2026-02-21): Now clears completed_at when adding new rubric parts to an already-completed review_assignment.
Grading automation (#1530): holds the auto-assign advisory lock shared for the grading rubric. Without
p_replace_assignee_profile_id it skips drafts whose submission automation already assigned to another grader;
with it, it replaces that grader''s unfinished reviews of the drafted submissions in the same transaction, and a
replacement of a review automation made stays tracked as automation''s (auto_assigned_review_assignments).
It skips and reports (skipped_conflicts) any draft whose assignee has a grading conflict with the submission''s
student or a member of its group, by the engine''s rule (_submission_conflicted_grader_profile_ids). When
replacing, conflicts are decided before the replaced grader''s reviews are removed, and a submission with a
conflicted draft keeps the replaced grader. Every assignee must be an active grader or instructor of the class
whose class role holds grade_submissions (_class_review_assignee_profile_ids, the engine''s pool rule);
any other assignee refuses the call with insufficient_privilege, before anything is written or removed.
A review on a superseded submission is moved onto the student''s current one, except when that already has a
review of the rubric overlapping it (the same grader''s, or another''s where either covers the whole rubric or
both cover a part): it stays, or is removed if this call created it, and is reported (skipped_retargets and
skipped_retarget_review_assignment_ids, the ids of those left in place).
Readiness (#1544): it skips and reports (skipped_unready, skipped_unready_submission_ids) any draft whose
review would land on a submission that is not ready to grade (_submission_review_unready_reason): files
still ingesting, an upload or pull request without files, a rejected push, an unfinalized exam scan, or a
newer submission still syncing. The target is the drafted submission, or the submitter''s newest active
one when the drafted one is inactive. When replacing, such a submission keeps the replaced grader.';


-- Assign Single Review inserts the review assignment directly, and its edit form can point it at
-- another submission. Both are refused when the submission is not ready to grade, by the trigger
-- below. It is a separate trigger from review_assignments_direct_write_rules (#1547), which checks
-- the capability, target and assignee of the same writes; BEFORE triggers fire in name order, so
-- that one runs first where both exist.
--
-- The check reads rows a grader may not see (leases), so it is SECURITY DEFINER and the trigger
-- calls it as the signed-in user, who needs EXECUTE. It answers only callers who could write a
-- review assignment in the class or grade in it (the gate of list_live_deferred_replacement_submissions,
-- which publishes the same facts), so granting it to authenticated tells a student nothing.
-- Refuses with SQLSTATE 23514 (check_violation) and names the reason.
CREATE OR REPLACE FUNCTION public._require_review_assignment_submission_ready(
  p_class_id bigint,
  p_submission_id bigint
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_reason text;
BEGIN
  IF (
       public.authorizeforclassgrader(p_class_id)
       OR p_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
     ) IS NOT TRUE THEN
    RAISE EXCEPTION 'Access denied: grader or manage_review_assignments permission is required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_reason := public._submission_review_unready_reason(p_submission_id);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'Submission % is not ready to be assigned for grading: %', p_submission_id,
      CASE v_reason
        WHEN 'ingestion_pending' THEN 'its files are still syncing'
        WHEN 'no_files' THEN 'it has no files'
        WHEN 'rejected_push' THEN 'the push was rejected'
        WHEN 'exam_scan_unfinalized' THEN 'its exam scan is not finalized'
        WHEN 'replacement_syncing' THEN 'a newer submission is still syncing'
        ELSE v_reason
      END
      USING ERRCODE = 'check_violation',
            DETAIL = v_reason;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._require_review_assignment_submission_ready(bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._require_review_assignment_submission_ready(bigint, bigint) TO authenticated;

-- The trigger on review_assignments that calls this is in 20261226110050, its own transaction: this
-- file holds ACCESS EXCLUSIVE on submissions from its ALTER TABLE on, and creating a trigger on
-- review_assignments here could deadlock with bulk_assign_reviews, which writes review_assignments and
-- then reads submissions.

-- ---------------------------------------------------------------------------------------------
-- 10. The pending-storage-deletions-drain cron
-- ---------------------------------------------------------------------------------------------
-- autograder-create-submission removes a rejected submission's Storage objects right after
-- delete_rejected_submission_with_lease commits. Rows it leaves in pending_storage_deletions (a
-- Storage error, or a worker stopped between the commit and the drain) are removed by the
-- pending-storage-deletions-drain edge function, every 15 minutes: rows at least 10 minutes old, at
-- most 5,000 a run. Keys are scoped to a deleted submission's id, and a row whose submission still
-- exists is skipped, so the drain is safe while ingestion runs (supabase/functions/_shared/
-- pendingStorageDeletions.ts). Removing an object or a row twice is harmless, so overlapping runs are
-- too. The function ships with the other edge functions; until it is deployed the call fails and
-- the rows wait.
CREATE OR REPLACE FUNCTION public.invoke_pending_storage_deletions_drain_background_task()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.call_edge_function_internal(
    '/functions/v1/pending-storage-deletions-drain',
    'POST',
    '{"Content-type":"application/json","x-supabase-webhook-source":"pending-storage-deletions-drain"}'::jsonb,
    '{}'::jsonb,
    5000,
    NULL, NULL, NULL, NULL, NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_pending_storage_deletions_drain_background_task() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoke_pending_storage_deletions_drain_background_task() TO service_role;

-- Every 15 minutes, off the hour and the other quarter-hour jobs.
DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'pending-storage-deletions-drain') THEN
      PERFORM cron.unschedule('pending-storage-deletions-drain');
    END IF;
    PERFORM cron.schedule(
      'pending-storage-deletions-drain',
      '7-59/15 * * * *',
      $$SELECT public.invoke_pending_storage_deletions_drain_background_task();$$
    );
    RAISE NOTICE 'Pending storage deletions drain cron scheduled every 15 minutes';
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipping pending-storage-deletions-drain cron schedule: insufficient privilege';
END;
$cron$;

-- ---------------------------------------------------------------------------------------------
-- 11. Only ingestion changes the ingestion columns
-- ---------------------------------------------------------------------------------------------
-- The "Instructors and graders update" policy lets any grader update every column of a submission
-- in their class. ingestion_pending, activate_on_ingestion_complete, ingestion_leased_at,
-- ingestion_claimed_at and staff_triggered belong to the ingestion paths: a grader who cleared
-- ingestion_pending on a row still syncing would let bulk assign and direct assignment past the
-- readiness check, one who set activate_on_ingestion_complete on an old row would have it take over
-- when a lease completes, one who cleared ingestion_claimed_at would let the post-deploy sweep
-- finish a partial file set, and staff_triggered gives a retried run the staff bypasses.
-- The lease RPCs, ingest_pr_submission, submission_set_active and the push-direct RPCs are
-- SECURITY DEFINER and the workers run as service_role, so a statement sent by a signed-in user
-- through PostgREST is the only writer refused. No client code updates submissions directly.
-- is_active is not guarded here: the same policy has let graders set it since before this
-- migration, the one-active-per-student and one-active-per-group unique indexes and
-- trg_guard_individual_active_when_in_group still hold for them, and guarding it would mean auditing
-- every invoker-rights writer of is_active, which this migration does not change.
-- Modelled on guard_staged_submission_update (20261223200000): deliberately not SECURITY DEFINER,
-- so current_user is the caller.
CREATE OR REPLACE FUNCTION public.guard_submission_ingestion_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'Only submission ingestion can change ingestion_pending, activate_on_ingestion_complete, ingestion_leased_at, ingestion_claimed_at or staff_triggered'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_submission_ingestion_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_submission_ingestion_columns ON public.submissions;
CREATE TRIGGER trg_guard_submission_ingestion_columns
  BEFORE UPDATE OF ingestion_pending, activate_on_ingestion_complete, ingestion_leased_at, ingestion_claimed_at,
    staff_triggered
  ON public.submissions
  FOR EACH ROW
  WHEN (
    NEW.ingestion_pending IS DISTINCT FROM OLD.ingestion_pending
    OR NEW.activate_on_ingestion_complete IS DISTINCT FROM OLD.activate_on_ingestion_complete
    OR NEW.ingestion_leased_at IS DISTINCT FROM OLD.ingestion_leased_at
    OR NEW.ingestion_claimed_at IS DISTINCT FROM OLD.ingestion_claimed_at
    OR NEW.staff_triggered IS DISTINCT FROM OLD.staff_triggered
  )
  EXECUTE FUNCTION public.guard_submission_ingestion_columns();

-- ---------------------------------------------------------------------------------------------
-- 12. Post-deploy sweep: finish PR submissions that older code left pending
-- ---------------------------------------------------------------------------------------------
-- Migrations run as a Job beside the edge-function rollout (charts/pawtograder/templates/
-- migrations-job.yaml), so for a few minutes a github-repo-webhook or pr-link-confirm deployed
-- before this migration can call the new ingest_pr_submission. That inserts the PR row
-- ingestion_pending, and inactive with a deferred activation when a complete version is active. The
-- older code writes the files without a lease and never calls complete_submission_ingestion_lease,
-- so the row would stay pending, and the student's newest version inactive, until someone pressed
-- Retry file sync.
--
-- clear_stale_ingestion_pending finishes such rows the way complete_submission_ingestion_lease does:
-- it clears ingestion_pending and activates a deferred row unless a newer one is already active. It
-- takes pull-request rows that are pending, have submission_files, have never had a lease claimed
-- on them (ingestion_claimed_at IS NULL), have no lease row, and were created at least 15 minutes
-- ago and within the last p_lookback_hours.
--   * Only older code writes a PR row's files without claiming a lease: this migration's
--     ingestPrSubmissionFiles claims before it writes, and the claim sets ingestion_claimed_at,
--     which nothing clears. A row this migration's code ever claimed is never taken, whatever its
--     lease state: a worker killed mid-write leaves a stale lease, and a worker that then fails
--     before its cleanup (a clone error after a reclaim) releases the lease and leaves the first
--     worker's partial files. Both stay pending, unready and offered "Retry file sync", which
--     deletes the partial files first.
--   * Autograder rows are not taken: a pending autograder row with files is a run whose rejection
--     cleanup failed, and it must not become gradable.
--   * What it can finish is a set an older worker wrote. If that worker crashed mid-write, the set
--     is partial; staging graded such a row with whatever files it had, so this is no worse.
--   * Keying on the marker rather than on the deploy time keeps it correct however long older
--     functions run against this schema, for example after a failed rollout that helm rolls back.
--     Once no older code runs, it finds nothing.
-- It walks the primary key down from the newest row, so it reads only rows created within the
-- lookback: submissions has no index on created_at or ingestion_pending. Each row is finished in its
-- own subtransaction, with the lock order of complete_submission_ingestion_lease (header); a row that
-- fails is reported with a WARNING and left for the next call. The locks of every finished row are
-- held until the call returns, so a call finishes at most p_limit rows (default 100).
-- The pending-storage-deletions-drain edge function calls it every 15 minutes. After a deploy an
-- operator can run it at once, repeating until it returns 0: SELECT public.clear_stale_ingestion_pending();
CREATE OR REPLACE FUNCTION public.clear_stale_ingestion_pending(
  p_limit integer DEFAULT 100,
  p_lookback_hours integer DEFAULT 48
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit integer := GREATEST(0, COALESCE(p_limit, 100));
  v_since timestamptz := now() - make_interval(hours => GREATEST(1, COALESCE(p_lookback_hours, 48)));
  v_floor bigint;
  v_token uuid;
  v_done integer := 0;
  v_sub record;
  r record;
BEGIN
  -- The newest row created before the lookback; everything after it in id order is newer.
  SELECT s.id
  INTO v_floor
  FROM public.submissions s
  WHERE s.created_at < v_since
  ORDER BY s.id DESC
  LIMIT 1;

  FOR r IN
    SELECT s.id
    FROM public.submissions s
    WHERE s.id > COALESCE(v_floor, 0)
      AND s.created_at >= v_since
      AND s.created_at < now() - interval '15 minutes'
      AND s.submitted_via = 'pr'
      AND s.ingestion_pending
      AND s.ingestion_claimed_at IS NULL
      AND EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases l WHERE l.submission_id = s.id)
    ORDER BY s.id
    LIMIT v_limit
  LOOP
    BEGIN
      SELECT s.assignment_id, s.profile_id, s.assignment_group_id
      INTO v_sub
      FROM public.submissions s
      WHERE s.id = r.id;

      -- complete_submission_ingestion_lease's order: promote advisory lock, then the counter row,
      -- then the submission, then the lease. It takes the first two again; both are reentrant here.
      IF v_sub.assignment_group_id IS NOT NULL OR v_sub.profile_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(
          hashtextextended(
            'promote_push_direct_submission:' || v_sub.assignment_id::text || ':'
              || coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text),
            0
          )
        );
        INSERT INTO public.submission_ordinal_counters
          (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
        VALUES (
          v_sub.assignment_id,
          COALESCE(v_sub.assignment_group_id, 0),
          CASE WHEN v_sub.assignment_group_id IS NOT NULL
               THEN '00000000-0000-0000-0000-000000000000'::uuid
               ELSE v_sub.profile_id END,
          1, now())
        ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
        PERFORM 1
        FROM public.submission_ordinal_counters c
        WHERE c.assignment_id = v_sub.assignment_id
          AND c.assignment_group_id = COALESCE(v_sub.assignment_group_id, 0)
          AND c.profile_id = CASE WHEN v_sub.assignment_group_id IS NOT NULL
                                  THEN '00000000-0000-0000-0000-000000000000'::uuid
                                  ELSE v_sub.profile_id END
        FOR UPDATE;
      END IF;

      -- Checked again under the row lock: a worker may have claimed or finished it meanwhile.
      PERFORM 1
      FROM public.submissions s
      WHERE s.id = r.id
        AND s.ingestion_pending
        AND s.ingestion_claimed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases l WHERE l.submission_id = s.id)
      FOR UPDATE OF s;

      IF FOUND THEN
        v_token := gen_random_uuid();
        INSERT INTO public.submission_ingestion_leases (submission_id, lease_token, leased_at)
        VALUES (r.id, v_token, now());
        IF public.complete_submission_ingestion_lease(r.id, v_token, true) THEN
          v_done := v_done + 1;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'clear_stale_ingestion_pending: submission % left pending: % (%)', r.id, SQLERRM, SQLSTATE;
    END;
  END LOOP;

  RETURN v_done;
END;
$$;

COMMENT ON FUNCTION public.clear_stale_ingestion_pending(integer, integer) IS
  'Finishes, as complete_submission_ingestion_lease would, pull-request submissions that are ingestion_pending, have submission_files, have never had an ingestion lease claimed (ingestion_claimed_at IS NULL) and have no lease row, created between p_lookback_hours and 15 minutes ago: rows that an edge function deployed before 20261226110000 left pending. At most p_limit rows per call. Returns how many it finished. Service role only; the pending-storage-deletions-drain cron calls it.';

REVOKE ALL ON FUNCTION public.clear_stale_ingestion_pending(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clear_stale_ingestion_pending(integer, integer) TO service_role;
