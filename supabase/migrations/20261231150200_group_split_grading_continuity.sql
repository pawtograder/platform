-- Grading after a group split (#1278, PR 3 — trigger and functions).
--
-- Schema columns live in 20261231150000_group_split_grading_continuity_schema.sql and
-- idx_submissions_seed_job_id in 20261231150100_submissions_seed_job_id_index.sql.

SET LOCAL lock_timeout = '10s';

-- guard_submission_ingestion_columns: from 20261226110000_submission_ingestion_leases.sql. Covers seed_job_id
-- too: graders may update submissions, and a submission with this job's id is ignored when the job looks for
-- newer work.
CREATE OR REPLACE FUNCTION public.guard_submission_ingestion_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'Only submission ingestion can change ingestion_pending, activate_on_ingestion_complete, ingestion_leased_at, ingestion_claimed_at, staff_triggered, seed_job_id or yielded_seed_fallback_job_id'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_submission_ingestion_columns() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_submission_ingestion_columns ON public.submissions;
CREATE TRIGGER trg_guard_submission_ingestion_columns
  BEFORE UPDATE OF ingestion_pending, activate_on_ingestion_complete, ingestion_leased_at, ingestion_claimed_at,
    staff_triggered, seed_job_id, yielded_seed_fallback_job_id
  ON public.submissions
  FOR EACH ROW
  WHEN (
    NEW.ingestion_pending IS DISTINCT FROM OLD.ingestion_pending
    OR NEW.activate_on_ingestion_complete IS DISTINCT FROM OLD.activate_on_ingestion_complete
    OR NEW.ingestion_leased_at IS DISTINCT FROM OLD.ingestion_leased_at
    OR NEW.ingestion_claimed_at IS DISTINCT FROM OLD.ingestion_claimed_at
    OR NEW.staff_triggered IS DISTINCT FROM OLD.staff_triggered
    OR NEW.seed_job_id IS DISTINCT FROM OLD.seed_job_id
    OR NEW.yielded_seed_fallback_job_id IS DISTINCT FROM OLD.yielded_seed_fallback_job_id
  )
  EXECUTE FUNCTION public.guard_submission_ingestion_columns();

-- ---------------------------------------------------------------------------------------------
-- 2. Helpers
-- ---------------------------------------------------------------------------------------------
-- For record_only_push_events and unstamped_push_events, which map the id of a push to a version. Removes p_remove_key,
-- and each unstamped: id of a push to another commit than p_keep_sha whose version is at most p_upto_version, or has any
-- version if that is null. The caller found the branch at p_keep_sha after it read p_upto_version, so the branch has
-- left those pushes, and a later push can have the same id.
CREATE OR REPLACE FUNCTION public._prune_unstamped_push_events(
  p_events jsonb,
  p_upto_version bigint,
  p_keep_sha text,
  p_remove_key text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(pg_catalog.jsonb_object_agg(e.key, e.value), '{}'::jsonb)
  FROM pg_catalog.jsonb_each(p_events) AS e(key, value)
  WHERE e.key IS DISTINCT FROM p_remove_key
    AND NOT (
      e.key LIKE 'unstamped:%'
      -- unstamped:<before>:<after>:<time>
      AND pg_catalog.split_part(e.key, ':', 3) <> p_keep_sha
      AND (p_upto_version IS NULL OR (e.value)::bigint <= p_upto_version)
    );
$$;

-- The p_limit entries of such a map with the highest version.
CREATE OR REPLACE FUNCTION public._bound_jsonb_version_map(p_events jsonb, p_limit integer DEFAULT 100)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(pg_catalog.jsonb_object_agg(t.key, t.value), '{}'::jsonb)
  FROM (
    SELECT e.key, e.value
    FROM pg_catalog.jsonb_each(p_events) AS e(key, value)
    ORDER BY (e.value)::bigint DESC, e.key DESC
    LIMIT p_limit
  ) t;
$$;
REVOKE ALL ON FUNCTION public._prune_unstamped_push_events(jsonb, bigint, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._bound_jsonb_version_map(jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._prune_unstamped_push_events(jsonb, bigint, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._bound_jsonb_version_map(jsonb, integer) TO service_role;

-- Locks a seed job and everything that comes before it in the lock order, and returns it as it is then. NULL
-- when there is no such job. The group is locked FOR NO KEY UPDATE, as the membership triggers lock it, so
-- _seed_job_recipients_current stays true until the caller commits.
-- p_update_repository: the caller will update the target repository.
CREATE OR REPLACE FUNCTION public._lock_seed_job_for_dispatch(p_seed_job_id bigint, p_update_repository boolean DEFAULT false)
RETURNS public.repository_seed_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  -- The columns the locks are named after never change once the job has a repository.
  SELECT * INTO v_job FROM public.repository_seed_jobs j WHERE j.id = p_seed_job_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM public.assignments a WHERE a.id = v_job.assignment_id FOR KEY SHARE;
  PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = v_job.target_group_id FOR NO KEY UPDATE;
  IF p_update_repository THEN
    PERFORM 1 FROM public.repositories r WHERE r.id = v_job.target_repository_id FOR NO KEY UPDATE;
  END IF;
  PERFORM public._seed_target_lock(v_job.assignment_id, v_job.git_provider, v_job.target_group_id, v_job.target_profile_id);
  PERFORM 1 FROM public.repositories r WHERE r.id = v_job.target_repository_id FOR KEY SHARE;
  SELECT * INTO v_job FROM public.repository_seed_jobs j WHERE j.id = p_seed_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN v_job;
END;
$$;
REVOKE ALL ON FUNCTION public._lock_seed_job_for_dispatch(bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lock_seed_job_for_dispatch(bigint, boolean) TO service_role;

-- Whether a worker is writing a submission of the job right now. 120 seconds is how long an ingestion lease lives
-- after its last heartbeat (claim_submission_ingestion_lease). The caller holds the job.
--
-- A heartbeat or a reclaim locks the submission and then its lease, but not the job, so reading the lease without a
-- lock can see the expiry that is being replaced. The rows are locked here in the same order. One that another
-- session holds counts as being written: the caller already holds the job, and waiting could deadlock. When this
-- returns false, the locks keep it false until the caller commits.
--
-- A push-direct ingestion has no lease. It counts for 10 minutes after its claim, longer than an edge function may run.
CREATE OR REPLACE FUNCTION public._seed_job_is_ingesting(p_seed_job_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_submission_ids bigint[];
  v_lease_count integer;
  v_locked integer;
  v_live boolean;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.repository_seed_jobs j
    WHERE j.id = p_seed_job_id AND j.push_direct_claim_token IS NOT NULL
      AND j.push_direct_claimed_at > clock_timestamp() - interval '10 minutes'
  ) THEN
    RETURN true;
  END IF;
  v_submission_ids := ARRAY(SELECT s.id FROM public.submissions s WHERE s.seed_job_id = p_seed_job_id);
  SELECT count(*) INTO v_locked FROM (
    SELECT 1 FROM public.submissions s WHERE s.id = ANY (v_submission_ids) ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED
  ) held;
  IF v_locked < cardinality(v_submission_ids) THEN
    RETURN true;
  END IF;

  SELECT count(*) INTO v_lease_count
  FROM public.submission_ingestion_leases l WHERE l.submission_id = ANY (v_submission_ids);
  SELECT count(*), coalesce(bool_or(held.leased_at > clock_timestamp() - interval '120 seconds'), false)
  INTO v_locked, v_live
  FROM (
    SELECT l.leased_at FROM public.submission_ingestion_leases l
    WHERE l.submission_id = ANY (v_submission_ids) ORDER BY l.submission_id FOR UPDATE SKIP LOCKED
  ) held;
  RETURN v_live OR v_locked < v_lease_count;
END;
$$;

-- Whether a run that was reserved 15 minutes ago or more can be given up on. reserved_at counts for a worker that
-- died before it dispatched. The caller holds the job.
CREATE OR REPLACE FUNCTION public._seed_dispatch_abandoned(p_seed_job_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.repository_seed_jobs j
    WHERE j.id = p_seed_job_id
      AND j.submission_dispatch_status IN ('reserved', 'dispatched', 'ingesting')
      AND coalesce(j.dispatched_at, j.reserved_at) < now() - interval '15 minutes'
  ) THEN
    RETURN false;
  END IF;
  RETURN NOT public._seed_job_is_ingesting(p_seed_job_id);
END;
$$;

-- Locks what decides a submitter's active submission, as complete_submission_ingestion_lease does.
CREATE OR REPLACE FUNCTION public._lock_seed_submitter(p_assignment_id bigint, p_group_id bigint, p_profile_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group_id bigint := coalesce(p_group_id, 0);
  v_profile_id uuid := coalesce(p_profile_id, '00000000-0000-0000-0000-000000000000'::uuid);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'promote_push_direct_submission:' || p_assignment_id::text || ':'
      || coalesce('g' || p_group_id::text, 'p' || p_profile_id::text), 0));
  INSERT INTO public.submission_ordinal_counters (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
  VALUES (p_assignment_id, v_group_id, v_profile_id, 1, now())
  ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
  PERFORM 1 FROM public.submission_ordinal_counters c
  WHERE c.assignment_id = p_assignment_id AND c.assignment_group_id = v_group_id AND c.profile_id = v_profile_id
  FOR UPDATE;
END;
$$;

-- Whether a submission belongs to the job's target, repository and commit.
CREATE OR REPLACE FUNCTION public._submission_matches_seed_job(p_submission_id bigint, p_seed_job_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.submissions s
    JOIN public.repository_seed_jobs j
      ON j.assignment_id = s.assignment_id AND j.target_repository_id = s.repository_id AND j.result_sha = s.sha
     AND ((j.target_group_id IS NOT NULL AND s.assignment_group_id = j.target_group_id)
          OR (j.target_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = j.target_profile_id))
    WHERE s.id = p_submission_id AND j.id = p_seed_job_id
  );
$$;

-- Whether seed job p_other was ordered after seed job p_job. A job without seed_ordered_at counts from its creation.
CREATE OR REPLACE FUNCTION public._seed_job_ordered_after(p_other bigint, p_job bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.repository_seed_jobs o, public.repository_seed_jobs j
    WHERE o.id = p_other AND j.id = p_job
      AND (coalesce(o.seed_ordered_at, o.created_at), o.id) > (coalesce(j.seed_ordered_at, j.created_at), j.id)
  );
$$;

-- Whether the job's submission is permanently superseded by a newer active student submission or an active
-- submission from a later-ordered seed. Unlike a pending student push, this cannot later be rejected or abandoned.
-- The caller holds _lock_seed_submitter.
CREATE OR REPLACE FUNCTION public._seed_submission_permanently_superseded(p_submission_id bigint, p_seed_job_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.repository_seed_jobs j
    JOIN public.submissions s ON s.assignment_id = j.assignment_id
    WHERE j.id = p_seed_job_id
      AND ((j.target_group_id IS NOT NULL AND s.assignment_group_id = j.target_group_id)
           OR (j.target_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = j.target_profile_id))
      AND s.id <> p_submission_id
      AND s.is_active
      AND (
        (s.seed_job_id IS NULL
         AND s.created_at > coalesce(j.seed_ordered_at, j.created_at)
         AND NOT s.is_staged
         AND NOT s.is_not_graded)
        -- resulting_submission_id too: a later seed may have activated a submission the commit already had.
        OR EXISTS (
          SELECT 1 FROM public.repository_seed_jobs o
          WHERE (o.id = s.seed_job_id OR o.resulting_submission_id = s.id)
            AND o.id <> j.id AND public._seed_job_ordered_after(o.id, j.id)
        )
      )
  );
$$;

-- The newest in-flight student submission that will become active when its ingestion finishes and therefore
-- temporarily blocks this seed's activation. NULL when none exists. If this pending submission is later rejected
-- or abandoned, the yielded seed can be re-evaluated and activated. The caller holds _lock_seed_submitter.
CREATE OR REPLACE FUNCTION public._seed_blocking_pending_submission_id(p_submission_id bigint, p_seed_job_id bigint)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id
  FROM public.repository_seed_jobs j
  JOIN public.submissions s ON s.assignment_id = j.assignment_id
  WHERE j.id = p_seed_job_id
    AND ((j.target_group_id IS NOT NULL AND s.assignment_group_id = j.target_group_id)
         OR (j.target_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = j.target_profile_id))
    AND s.id <> p_submission_id
    AND s.seed_job_id IS NULL
    AND s.created_at > coalesce(j.seed_ordered_at, j.created_at)
    AND NOT s.is_staged
    AND NOT s.is_not_graded
    AND NOT s.is_active
    AND s.ingestion_pending
    AND s.activate_on_ingestion_complete
  ORDER BY s.created_at DESC, s.id DESC
  LIMIT 1;
$$;

-- Whether the job's submission may not replace what the target has now (permanently superseded or blocked by a
-- newer pending student submission). The caller holds _lock_seed_submitter.
CREATE OR REPLACE FUNCTION public._seed_submission_superseded(p_submission_id bigint, p_seed_job_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public._seed_submission_permanently_superseded(p_submission_id, p_seed_job_id)
      OR public._seed_blocking_pending_submission_id(p_submission_id, p_seed_job_id) IS NOT NULL;
$$;

-- Whether the target chose one of its existing submissions after the seed was ordered. That submission can be older
-- than the seed, so _seed_submission_superseded doesn't see it. The caller holds _lock_seed_submitter.
CREATE OR REPLACE FUNCTION public._seed_target_chose_since(p_seed_job_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.repository_seed_jobs j
    JOIN public.push_direct_promotion_versions v
      ON v.assignment_id = j.assignment_id
     AND v.submitter = coalesce('g' || j.target_group_id::text, 'p' || j.target_profile_id::text)
    WHERE j.id = p_seed_job_id AND v.student_promoted_at > coalesce(j.seed_ordered_at, j.created_at)
  );
$$;

-- The student_promotion_version of a submission's owner, as push_direct_promotion_version reads version.
CREATE OR REPLACE FUNCTION public.push_direct_student_promotion_version(p_submission_id bigint)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT v.student_promotion_version
       FROM public.submissions s
       JOIN public.push_direct_promotion_versions v
         ON v.assignment_id = s.assignment_id
        AND v.submitter = coalesce('g' || s.assignment_group_id::text, 'p' || s.profile_id::text)
      WHERE s.id = p_submission_id),
    0
  );
$$;

-- Makes a seed submission the target's active one: the part of complete_submission_ingestion_lease that activates,
-- without its question whether a newer one exists. The caller holds _lock_seed_submitter and has answered it.
CREATE OR REPLACE FUNCTION public._activate_seed_submission(p_submission_id bigint, p_seed_job_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.submissions%ROWTYPE;
  v_ordinal integer;
  r record;
BEGIN
  SELECT * INTO STRICT v_sub FROM public.submissions s WHERE s.id = p_submission_id FOR UPDATE;

  UPDATE public.submissions s
  SET is_active = false
  WHERE s.assignment_id = v_sub.assignment_id
    AND ((v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
         OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id))
    AND s.is_active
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
          AND s.is_active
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

  v_ordinal := v_sub.ordinal;
  IF v_ordinal = 0 THEN
    UPDATE public.submission_ordinal_counters c
    SET next_ordinal = c.next_ordinal + 1, updated_at = now()
    WHERE c.assignment_id = v_sub.assignment_id
      AND c.assignment_group_id = coalesce(v_sub.assignment_group_id, 0)
      AND c.profile_id = CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id
                              ELSE '00000000-0000-0000-0000-000000000000'::uuid END
    RETURNING c.next_ordinal - 1 INTO STRICT v_ordinal;
  END IF;

  UPDATE public.submissions
  SET is_active = true, ordinal = v_ordinal, ingestion_pending = false, ingestion_leased_at = NULL,
      activate_on_ingestion_complete = false
  WHERE id = p_submission_id;

  -- Older submissions still being ingested must not take over later. The submission of a seed ordered later may.
  -- Leave yielded_seed_fallback_job_id intact on newer pending student pushes (created after this seed was ordered),
  -- because this activation may itself be the fallback for a stalled newer push; clear it on pushes older than this seed.
  UPDATE public.submissions s
  SET activate_on_ingestion_complete = false,
      yielded_seed_fallback_job_id = CASE
        WHEN s.created_at <= (
          SELECT coalesce(j.seed_ordered_at, j.created_at)
          FROM public.repository_seed_jobs j
          WHERE j.id = p_seed_job_id
        ) THEN NULL
        ELSE s.yielded_seed_fallback_job_id
      END
  WHERE s.assignment_id = v_sub.assignment_id
    AND ((v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
         OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id))
    AND s.id <> p_submission_id
    AND NOT s.is_staged
    AND (s.activate_on_ingestion_complete OR s.yielded_seed_fallback_job_id IS NOT NULL)
    AND (s.seed_job_id IS NULL OR NOT public._seed_job_ordered_after(s.seed_job_id, p_seed_job_id));

  -- Nor may a push-direct promotion that is already on its way: see promote_push_direct_submission. The student columns
  -- stay, so that a later seed can still replace this one.
  INSERT INTO public.push_direct_promotion_versions (assignment_id, submitter, version)
  VALUES (v_sub.assignment_id, coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text), 1)
  ON CONFLICT (assignment_id, submitter) DO UPDATE
    SET version = public.push_direct_promotion_versions.version + 1,
        last_manually_selected_submission_id = NULL,
        last_manually_selected_at = NULL;

  UPDATE public.assignment_grading_policies gp
  SET next_check_at = NULL
  WHERE gp.assignment_id IN (
    SELECT p.assignment_id FROM public.assignment_grading_policies p
    WHERE p.assignment_id = v_sub.assignment_id AND p.enabled AND p.next_check_at IS NOT NULL
    FOR UPDATE SKIP LOCKED
  );
END;
$$;

-- Records how a dispatch ended, for a caller that holds the job.
CREATE OR REPLACE FUNCTION public._finish_seed_dispatch(
  p_seed_job_id bigint, p_status text, p_error text, p_submission_id bigint DEFAULT NULL
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.repository_seed_jobs j
  SET submission_dispatch_status = p_status, submission_dispatch_error = p_error,
      resulting_submission_id = coalesce(p_submission_id, j.resulting_submission_id),
      yielded_to_pending_submission_id = NULL,
      updated_at = now()
  WHERE j.id = p_seed_job_id;
$$;

-- Re-evaluates a seed job that previously yielded to a newer pending student submission, after that pending
-- submission was rejected, completed, or abandoned. Caller MUST already hold the target, job, and submitter locks
-- in LOCK ORDER. Returns true if the seed submission was activated.
CREATE OR REPLACE FUNCTION public._reevaluate_yielded_seed_job_locked(p_seed_job_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_sub public.submissions%ROWTYPE;
  v_other_pending bigint;
BEGIN
  SELECT * INTO v_job FROM public.repository_seed_jobs j WHERE j.id = p_seed_job_id;
  IF NOT FOUND OR v_job.yielded_to_pending_submission_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_job.status NOT IN ('completed', 'skipped_unchanged')
     OR v_job.submission_dispatch_status <> 'completed'
     OR v_job.resulting_submission_id IS NULL THEN
    UPDATE public.repository_seed_jobs
    SET yielded_to_pending_submission_id = NULL, updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN false;
  END IF;

  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = v_job.resulting_submission_id FOR UPDATE;
  IF NOT FOUND OR v_sub.is_active OR v_sub.is_staged OR v_sub.is_not_graded OR v_sub.ingestion_pending THEN
    UPDATE public.repository_seed_jobs
    SET yielded_to_pending_submission_id = NULL,
        submission_dispatch_error = CASE WHEN FOUND AND v_sub.is_active THEN NULL ELSE submission_dispatch_error END,
        updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN false;
  END IF;

  IF NOT public._seed_job_recipients_current(p_seed_job_id)
     OR public._seed_submission_permanently_superseded(v_sub.id, p_seed_job_id)
     OR public._seed_target_chose_since(p_seed_job_id) THEN
    UPDATE public.repository_seed_jobs
    SET yielded_to_pending_submission_id = NULL, updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN false;
  END IF;

  v_other_pending := public._seed_blocking_pending_submission_id(v_sub.id, p_seed_job_id);
  IF v_other_pending IS NOT NULL THEN
    UPDATE public.repository_seed_jobs
    SET yielded_to_pending_submission_id = v_other_pending, updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN false;
  END IF;

  PERFORM public._activate_seed_submission(v_sub.id, p_seed_job_id);
  UPDATE public.repository_seed_jobs
  SET yielded_to_pending_submission_id = NULL,
      submission_dispatch_error = NULL,
      updated_at = now()
  WHERE id = p_seed_job_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public._seed_dispatch_abandoned(bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_job_is_ingesting(bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._lock_seed_submitter(bigint, bigint, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._submission_matches_seed_job(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_job_ordered_after(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_submission_permanently_superseded(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_blocking_pending_submission_id(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_submission_superseded(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_target_chose_since(bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.push_direct_student_promotion_version(bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._activate_seed_submission(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._finish_seed_dispatch(bigint, text, text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._reevaluate_yielded_seed_job_locked(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._seed_dispatch_abandoned(bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_job_is_ingesting(bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._lock_seed_submitter(bigint, bigint, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._submission_matches_seed_job(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_job_ordered_after(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_submission_permanently_superseded(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_blocking_pending_submission_id(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_submission_superseded(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_target_chose_since(bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.push_direct_student_promotion_version(bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._activate_seed_submission(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._finish_seed_dispatch(bigint, text, text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public._reevaluate_yielded_seed_job_locked(bigint) TO service_role;

-- promote_push_direct_submission: from 20261231130000_assignment_group_archival_and_lineage.sql. Records that the
-- submitter chose the submission.
-- p_pushed_at: when the push was made. A webhook can come much later, and a seed ordered in between is the newer decision.
-- p_push_event_id: the same for every delivery of one push. A push that was recorded before changes nothing: 'duplicate'.
-- An id that starts with unstamped: can also name a later push of the same commits (see forgejoPushEventId), so it is kept
-- in unstamped_push_events only until the branch is known to have left its commit. B to A, A to B, B to A are three
-- pushes, and the third must make A active again.
-- Without them every call is a choice made now.
-- A push with an id to an active submission that no seed made is recorded, but not as a choice: it may be the push that
-- created the submission, delivered again after a seed was ordered. A submission from before this migration has no record
-- of that push. create_push_direct_submission_row records it for the others. It must be recorded, because staff can have
-- activated the submission by hand before the push: delivered again, the push would undo their next choice.
-- It still increases student_promotion_version, without student_promoted_at. A seed that read the version before and then
-- found the branch at its own commit must see that the branch has moved since. A seed that reads it later checks the
-- head after the push, so the push does not stop it.
-- p_record_only: the caller found the submission active, so normally there is nothing to activate and the push is only
-- recorded. Another submission may have become active since the caller looked. Only this function can tell why, because it
-- holds the lock that every activation takes. If somebody chose the other one by hand
-- (last_manually_selected_submission_id), it stays, and this push is no choice, but is recorded so that its redelivery
-- can't replace it either. Otherwise a seed activated the other one, or an earlier push created it late, or none is
-- active. The submission is then activated again, as a choice: the caller has checked that the branch is at its commit.
-- Two deliveries of one push can overlap. If the first found the submission active and somebody then chose another one,
-- the second finds it inactive, passes no p_record_only, and can get here first. So the push is also only recorded if
-- lookup_push_direct_submission_for_event has noted its id, or if it was made before the choice by hand that it would undo.
-- A note or a record of another push whose id starts with unstamped: is removed if that push was to another commit and
-- its version is at most p_expected_promotion_version. The caller read that version before it found the branch at this
-- submission's commit, so the branch has moved since that push, and a later one can have the same id. That of another
-- push to this commit stays: finding the branch here does not show that it has left that push. This does not depend on
-- whether anything is activated: staff may have activated this submission before. Nor does it depend on whether this
-- push is a 'duplicate', because the caller has found the branch here all the same. A 'duplicate' changes nothing else.
-- The choice by hand is forgotten only when this activates a submission. A promotion of the active one changes nothing
-- about who chose it.
DROP FUNCTION IF EXISTS public.promote_push_direct_submission(bigint, bigint, bigint, boolean);
CREATE FUNCTION public.promote_push_direct_submission(
  p_submission_id bigint,
  p_newer_than_submission_id bigint,
  p_expected_promotion_version bigint,
  p_bypass_early_finalization boolean DEFAULT false,
  p_pushed_at timestamptz DEFAULT NULL,
  p_push_event_id text DEFAULT NULL,
  p_record_only boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_sub public.submissions%ROWTYPE;
  v_submitter text;
  v_version bigint;
  v_event_ids text[];
  v_unstamped_events jsonb;
  v_last_manually_selected_submission_id bigint;
  v_last_manually_selected_at timestamptz;
  v_record_only_events jsonb;
  v_kept_record_only_events jsonb;
  v_kept_unstamped_events jsonb;
  v_active_id bigint;
  v_effective_record_only boolean;
  v_should_activate boolean;
  v_activated boolean;
  v_choice_at timestamptz;
  v_is_choice boolean;
  v_is_push_to_active boolean;
BEGIN
  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  -- An archived group's active submission is frozen. Lock the group before the promote lock,
  -- matching submission_set_active and complete_submission_ingestion_lease.
  IF v_sub.assignment_group_id IS NOT NULL
     AND public._lock_submission_group_is_archived_internal(p_submission_id) THEN
    RETURN 'archived_group';
  END IF;

  v_submitter := coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text);

  PERFORM pg_advisory_xact_lock(
    hashtextextended('promote_push_direct_submission:' || v_sub.assignment_id::text || ':' || v_submitter, 0)
  );

  IF NOT COALESCE(p_bypass_early_finalization, false)
     AND (v_sub.assignment_group_id IS NOT NULL OR v_sub.profile_id IS NOT NULL) THEN
    PERFORM public.acquire_assignment_due_date_exception_lock(
      v_sub.assignment_id,
      CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id END,
      v_sub.assignment_group_id
    );

    IF public._active_early_finalization_at(
      v_sub.assignment_id,
      CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id END,
      v_sub.assignment_group_id
    ) IS NOT NULL THEN
      RETURN 'finalized_early';
    END IF;
  END IF;

  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  -- A staged deadline-regrade preview is promoted only by apply_deadline_regrade.
  IF v_sub.is_staged THEN
    RETURN 'not_promotable';
  END IF;

  SELECT v.version, v.student_push_event_ids, v.unstamped_push_events, v.last_manually_selected_submission_id,
         v.last_manually_selected_at, v.record_only_push_events
    INTO v_version, v_event_ids, v_unstamped_events, v_last_manually_selected_submission_id,
         v_last_manually_selected_at, v_record_only_events
    FROM public.push_direct_promotion_versions v
   WHERE v.assignment_id = v_sub.assignment_id AND v.submitter = v_submitter;
  -- Whatever is active now was chosen after that push, or is what it chose.
  IF p_push_event_id IS NOT NULL
     -- In parentheses, or PL/pgSQL takes the first THEN for that of the IF.
     AND (CASE WHEN p_push_event_id LIKE 'unstamped:%' THEN coalesce(v_unstamped_events, '{}'::jsonb) ? p_push_event_id
               ELSE p_push_event_id = ANY (v_event_ids) END) THEN
    -- The version may have grown since the caller read it. What has a higher one than that stays.
    v_kept_record_only_events := public._prune_unstamped_push_events(
      v_record_only_events, coalesce(p_expected_promotion_version, 0), v_sub.sha, p_push_event_id);
    v_kept_unstamped_events := public._prune_unstamped_push_events(
      v_unstamped_events, coalesce(p_expected_promotion_version, 0), v_sub.sha);
    IF v_kept_record_only_events <> v_record_only_events OR v_kept_unstamped_events <> v_unstamped_events THEN
      UPDATE public.push_direct_promotion_versions v
         SET record_only_push_events = v_kept_record_only_events,
             unstamped_push_events = v_kept_unstamped_events
       WHERE v.assignment_id = v_sub.assignment_id AND v.submitter = v_submitter;
    END IF;
    RETURN 'duplicate';
  END IF;
  IF coalesce(v_version, 0) <> coalesce(p_expected_promotion_version, 0) THEN
    RETURN 'superseded';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.submissions s
    WHERE s.assignment_id = v_sub.assignment_id
      AND s.id > p_newer_than_submission_id
      AND s.id <> v_sub.id
      -- A staged regrade preview is not a newer delivery: it never becomes
      -- active on its own, so it must not stop this promotion.
      AND NOT s.is_staged
      AND (
        (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
        OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
      )
  ) THEN
    RETURN 'superseded';
  END IF;

  IF NOT v_sub.is_active THEN
    SELECT s.id INTO v_active_id
      FROM public.submissions s
     WHERE s.assignment_id = v_sub.assignment_id
       AND s.is_active
       AND (
         (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
         OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
       );
  END IF;

  v_effective_record_only :=
    COALESCE(p_record_only, false)
    OR (p_push_event_id IS NOT NULL AND coalesce(v_record_only_events, '{}'::jsonb) ? p_push_event_id)
    OR (
      NOT v_sub.is_active
      AND v_active_id IS NOT NULL
      AND v_active_id = v_last_manually_selected_submission_id
      AND p_pushed_at IS NOT NULL
      AND v_last_manually_selected_at IS NOT NULL
      AND p_pushed_at < v_last_manually_selected_at
    );

  -- v_active_id is null if none is active, which is never a choice by hand.
  v_should_activate := NOT v_effective_record_only
    OR (NOT v_sub.is_active
        AND (v_active_id IS NULL OR v_active_id IS DISTINCT FROM v_last_manually_selected_submission_id));
  v_activated := v_should_activate AND NOT v_sub.is_active;

  v_is_push_to_active := v_sub.is_active AND v_sub.seed_job_id IS NULL AND p_push_event_id IS NOT NULL;
  IF NOT v_should_activate THEN
    v_is_choice := v_sub.is_active AND v_sub.seed_job_id IS NOT NULL;
  ELSE
    v_is_choice := NOT v_is_push_to_active;
  END IF;

  IF v_activated THEN
    UPDATE public.submissions s
       SET is_active = false
     WHERE s.assignment_id = v_sub.assignment_id
       AND s.is_active
       AND s.id <> v_sub.id
       AND (
         (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
         OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
       );

    UPDATE public.submissions SET is_active = true WHERE id = v_sub.id;
  END IF;

  -- The clock and not now(): this may have waited for a seed that was ordered after the transaction started. Never later
  -- than the clock, whatever the host's own clock says. A push older than the last recorded choice is not a newer one.
  v_choice_at := least(clock_timestamp(), coalesce(p_pushed_at, clock_timestamp()));
  INSERT INTO public.push_direct_promotion_versions AS v
    (assignment_id, submitter, version, student_promotion_version, student_promoted_at, student_push_event_ids,
     unstamped_push_events)
  VALUES (v_sub.assignment_id, v_submitter, 1, CASE WHEN v_is_choice OR v_is_push_to_active THEN 1 ELSE 0 END,
    CASE WHEN v_is_choice THEN v_choice_at END,
    CASE WHEN p_push_event_id IS NOT NULL AND p_push_event_id NOT LIKE 'unstamped:%' THEN ARRAY[p_push_event_id] ELSE '{}' END,
    CASE WHEN p_push_event_id LIKE 'unstamped:%' THEN jsonb_build_object(p_push_event_id, 1) ELSE '{}'::jsonb END)
  ON CONFLICT (assignment_id, submitter) DO UPDATE
    SET version = v.version + 1,
        student_promotion_version = v.student_promotion_version
          + CASE WHEN v_is_push_to_active
                   OR (v_is_choice AND v_choice_at >= coalesce(v.student_promoted_at, '-infinity'::timestamptz))
                 THEN 1 ELSE 0 END,
        -- greatest ignores nulls.
        student_promoted_at = greatest(v.student_promoted_at, excluded.student_promoted_at),
        last_manually_selected_submission_id = CASE WHEN v_activated THEN NULL
          ELSE v.last_manually_selected_submission_id END,
        last_manually_selected_at = CASE WHEN v_activated THEN NULL ELSE v.last_manually_selected_at END,
        record_only_push_events = public._prune_unstamped_push_events(
          v.record_only_push_events, coalesce(p_expected_promotion_version, 0), v_sub.sha, p_push_event_id),
        unstamped_push_events = public._bound_jsonb_version_map(
          public._prune_unstamped_push_events(
            v.unstamped_push_events, coalesce(p_expected_promotion_version, 0), v_sub.sha)
          || CASE WHEN p_push_event_id LIKE 'unstamped:%' THEN jsonb_build_object(p_push_event_id, v.version + 1)
                  ELSE '{}'::jsonb END),
        -- Drops the oldest only when one is added.
        student_push_event_ids = (v.student_push_event_ids || excluded.student_push_event_ids)
          [greatest(cardinality(v.student_push_event_ids) + cardinality(excluded.student_push_event_ids) - 99, 1):];
  RETURN 'promoted';
END;
$$;
REVOKE ALL ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint, boolean, timestamptz, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint, boolean, timestamptz, text, boolean) TO service_role;

-- The push-direct submission of a pushed commit, if there is one. With p_record_intent, also notes in
-- record_only_push_events that a delivery of this push found it active. Both happen under the lock that every
-- activation takes, so nobody can choose another submission by hand between them: a later delivery that finds this one
-- inactive also finds the note, and promote_push_direct_submission only records it.
-- A note increases version, and is stored with the new one. A promotion that read the version before is then 'superseded' and checks the branch head
-- again: the branch may have moved to this push since. Noting the same push again changes nothing. student_promotion_version
-- stays, because nothing was chosen, and a seed that checks the branch head learns of the push once it is recorded.
-- Nothing is noted for a push that will not be recorded: to a submission that is inactive, staged, still being ingested
-- or rejected, after an early finalization, or recorded already. The caller leaves p_record_intent out for a late one.
-- Reads the finalization without acquire_assignment_due_date_exception_lock: promote_push_direct_submission checks it again
-- under that lock before it changes anything.
CREATE OR REPLACE FUNCTION public.lookup_push_direct_submission_for_event(
  p_assignment_id bigint,
  p_repository_id bigint,
  p_repository text,
  p_sha text,
  p_assignment_group_id bigint DEFAULT NULL,
  p_profile_id uuid DEFAULT NULL,
  p_push_event_id text DEFAULT NULL,
  p_record_intent boolean DEFAULT false,
  p_bypass_early_finalization boolean DEFAULT false
) RETURNS TABLE (
  id bigint,
  is_active boolean,
  is_not_graded boolean,
  is_staged boolean,
  ingestion_pending boolean,
  created_at timestamptz,
  seed_job_id bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_submitter text := coalesce('g' || p_assignment_group_id::text, 'p' || p_profile_id::text);
  v_record_intent boolean := coalesce(p_record_intent, false) AND p_push_event_id IS NOT NULL AND v_submitter IS NOT NULL;
BEGIN
  IF v_record_intent THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('promote_push_direct_submission:' || p_assignment_id::text || ':' || v_submitter, 0)
    );
  END IF;

  -- A statement of its own after the lock, so that it sees what the last holder committed.
  SELECT s.id, s.is_active, s.is_not_graded, s.is_staged, s.ingestion_pending, s.created_at, s.seed_job_id
    INTO id, is_active, is_not_graded, is_staged, ingestion_pending, created_at, seed_job_id
    FROM public.submissions s
   WHERE s.repository_id = p_repository_id
     AND s.repository = p_repository
     AND s.sha = p_sha
     AND s.run_number = 0
     AND s.run_attempt = 0
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_record_intent
     AND is_active AND NOT ingestion_pending AND NOT is_staged
     AND NOT EXISTS (
       SELECT 1 FROM public.workflow_run_error wre
       WHERE wre.submission_id = lookup_push_direct_submission_for_event.id
     )
     AND (
       coalesce(p_bypass_early_finalization, false)
       OR public._active_early_finalization_at(
            p_assignment_id,
            CASE WHEN p_assignment_group_id IS NULL THEN p_profile_id END,
            p_assignment_group_id
          ) IS NULL
     )
     -- Recorded, so every delivery is a 'duplicate', or noted already.
     AND NOT EXISTS (
       SELECT 1 FROM public.push_direct_promotion_versions v
       WHERE v.assignment_id = p_assignment_id AND v.submitter = v_submitter
         AND (
           v.record_only_push_events ? p_push_event_id
           OR CASE WHEN p_push_event_id LIKE 'unstamped:%' THEN v.unstamped_push_events ? p_push_event_id
                   ELSE p_push_event_id = ANY (v.student_push_event_ids) END
         )
     )
  THEN
    INSERT INTO public.push_direct_promotion_versions AS v
      (assignment_id, submitter, version, student_promotion_version, student_promoted_at, record_only_push_events)
    VALUES (p_assignment_id, v_submitter, 1, 0, NULL, pg_catalog.jsonb_build_object(p_push_event_id, 1))
    ON CONFLICT (assignment_id, submitter) DO UPDATE
      SET version = v.version + 1,
          record_only_push_events = public._bound_jsonb_version_map(
            v.record_only_push_events || pg_catalog.jsonb_build_object(p_push_event_id, v.version + 1));
  END IF;

  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.lookup_push_direct_submission_for_event(bigint, bigint, text, text, bigint, uuid, text, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lookup_push_direct_submission_for_event(bigint, bigint, text, text, bigint, uuid, text, boolean, boolean) TO service_role;

-- submission_set_active: from 20261231130000_assignment_group_archival_and_lineage.sql. Records the choice, too.
CREATE OR REPLACE FUNCTION public.submission_set_active(_submission_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
    submission_record RECORD;
    is_staff boolean;
    final_due_date timestamp with time zone;
    v_submitter text;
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

    -- Prevent NOT-GRADED submissions from becoming active
    IF submission_record.is_not_graded THEN
        RETURN FALSE;
    END IF;

    -- A staged deadline-regrade preview is promoted only by apply_deadline_regrade, which records
    -- the decision and notifies students. Checked on the unlocked read, before any lock: the
    -- preview row is locked by apply_deadline_regrade before the counter, so it must not be
    -- touched here after the counter. is_staged only ever goes from true to false.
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

    -- An archived group's active submission is the one its members were graded on. Locked, so this and the
    -- archiving happen one after the other. The group before the promote lock and the counter: archiving
    -- takes neither of those.
    IF public._lock_submission_group_is_archived_internal(_submission_id) THEN
        RETURN FALSE;
    END IF;

    v_submitter := coalesce('g' || submission_record.assignment_group_id::text, 'p' || submission_record.profile_id::text);
    PERFORM pg_advisory_xact_lock(
        hashtextextended('promote_push_direct_submission:' || submission_record.assignment_id::text || ':' || v_submitter, 0)
    );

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

    IF NOT is_staff THEN
        PERFORM public.acquire_assignment_due_date_exception_lock(
            submission_record.assignment_id,
            CASE WHEN submission_record.assignment_group_id IS NULL THEN submission_record.profile_id END,
            submission_record.assignment_group_id
        );

        -- Finalizing early fixed which submission the self-review is about.
        IF public._active_early_finalization_at(
            submission_record.assignment_id,
            CASE WHEN submission_record.assignment_group_id IS NULL THEN submission_record.profile_id END,
            submission_record.assignment_group_id
        ) IS NOT NULL THEN
            RETURN FALSE;
        END IF;

        -- Only staff can set active submissions after the effective due date
        final_due_date := public.calculate_final_due_date(submission_record.assignment_id, submission_record.profile_id, submission_record.assignment_group_id);
        IF NOW() > final_due_date THEN
            RETURN FALSE;
        END IF;
    END IF;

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

    -- A manual choice wins over a deferred activation still in flight (including a stalled push
    -- carrying a yielded_seed_fallback_job_id marker): a sibling still ingesting must not take over
    -- when its files land. Never a staged preview (see above).
    UPDATE public.submissions s
    SET activate_on_ingestion_complete = false,
        yielded_seed_fallback_job_id = NULL
    WHERE s.assignment_id = submission_record.assignment_id
      AND s.id != _submission_id
      AND (s.activate_on_ingestion_complete OR s.yielded_seed_fallback_job_id IS NOT NULL)
      AND NOT s.is_staged
      AND (
        (submission_record.assignment_group_id IS NOT NULL AND s.assignment_group_id = submission_record.assignment_group_id)
        OR (submission_record.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = submission_record.profile_id)
      );

    -- Set this submission as active
    UPDATE submissions
    SET is_active = true,
        activate_on_ingestion_complete = false,
        yielded_seed_fallback_job_id = NULL
    WHERE id = _submission_id;

    -- version stays: it only orders push-direct promotions, and the rows changed above already tell those.
    -- So does unstamped_push_events: the branch has not moved, so a push in it delivered again is still the same push.
    INSERT INTO public.push_direct_promotion_versions
        (assignment_id, submitter, version, student_promotion_version, student_promoted_at, last_manually_selected_submission_id,
         last_manually_selected_at)
    VALUES (submission_record.assignment_id, v_submitter, 0, 1, clock_timestamp(), _submission_id, clock_timestamp())
    ON CONFLICT (assignment_id, submitter) DO UPDATE
    SET student_promotion_version = public.push_direct_promotion_versions.student_promotion_version + 1,
        student_promoted_at = excluded.student_promoted_at,
        -- Also if a seed made this submission: it is active by hand now.
        last_manually_selected_submission_id = excluded.last_manually_selected_submission_id,
        last_manually_selected_at = excluded.last_manually_selected_at;

    RETURN TRUE;
END;
$$;

-- apply_deadline_regrade: from 20261231130200_assignment_group_archival_and_lineage.sql.
-- Also serializes on promote_push_direct_submission, clears activate_on_ingestion_complete on pending
-- sibling submissions, and records the instructor's promotion in push_direct_promotion_versions so a
-- delayed seed submission ordered earlier cannot overwrite the instructor-approved regrade.
CREATE OR REPLACE FUNCTION public.apply_deadline_regrade(
  p_candidate_id bigint,
  p_expected_current_submission_id bigint,
  p_expected_current_score numeric,
  p_expected_staged_submission_id bigint,
  p_expected_staged_score numeric,
  p_acknowledge_hand_grading boolean DEFAULT false,
  p_expected_current_state text DEFAULT null
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_batch_id bigint;
  v_cand record;
  v_group_archived_at timestamptz;
  v_staged_id bigint;
  v_straggler_sub_id bigint;
  v_old_sub_id bigint;
  v_old_score numeric;
  v_creator uuid;
  v_creator_name text;
  v_counter_group bigint;
  v_counter_profile uuid;
  v_submitter text;
  v_ordinal integer;
  v_new_score numeric;
  v_deadline timestamptz;
  v_staged_errors json;
  v_staged_has_result boolean;
  v_state record;
  v_assignment_title text;
  v_notified integer;
  v_new_visible_score numeric;
  v_class_id bigint;
  v_assignment_id bigint;
  r RECORD;
BEGIN
  SELECT c.batch_id, c.class_id, c.assignment_id INTO v_batch_id, v_class_id, v_assignment_id
  FROM public.deadline_regrade_candidates c WHERE c.id = p_candidate_id;
  IF v_batch_id IS NULL THEN
    RAISE EXCEPTION 'Regrade candidate % not found', p_candidate_id;
  END IF;
  IF NOT public.authorizeforclassinstructor(v_class_id) THEN
    RAISE EXCEPTION 'Only instructors can apply regrades' USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM public._deadline_regrade_settle_lock(v_assignment_id);
  PERFORM 1 FROM public.deadline_regrade_batches b
  WHERE b.id = v_batch_id
  FOR UPDATE;

  IF p_expected_staged_submission_id IS NOT NULL THEN
    PERFORM 1 FROM public.submissions s WHERE s.id = p_expected_staged_submission_id FOR UPDATE OF s;
    PERFORM 1 FROM public.grader_results gr
    WHERE gr.submission_id = p_expected_staged_submission_id AND gr.rerun_for_submission_id IS NULL
    FOR UPDATE OF gr;
  END IF;

  SELECT * INTO v_cand FROM public.deadline_regrade_candidates WHERE id = p_candidate_id FOR UPDATE;
  IF v_cand.id IS NULL THEN
    RAISE EXCEPTION 'Regrade candidate % not found', p_candidate_id;
  END IF;
  IF v_cand.decision = 'applied' THEN
    RETURN jsonb_build_object('status', 'already_applied');
  END IF;
  IF v_cand.decision <> 'pending' THEN
    RAISE EXCEPTION 'Candidate % was %; only pending candidates can be promoted', p_candidate_id, v_cand.decision;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.deadline_regrade_batches b
    WHERE b.id = v_cand.batch_id AND b.status = 'open'
  ) THEN
    RAISE EXCEPTION 'Candidate % belongs to a regrade review that is no longer open', p_candidate_id;
  END IF;

  IF v_cand.assignment_group_id IS NOT NULL THEN
    SELECT ag.archived_at INTO v_group_archived_at
    FROM public.assignment_groups ag
    WHERE ag.id = v_cand.assignment_group_id
    FOR KEY SHARE;
    IF v_group_archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot promote a late commit for an archived group (id %): archived groups'' submissions are frozen',
        v_cand.assignment_group_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v_cand.staged_submission_id IS NULL THEN
    RAISE EXCEPTION 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  END IF;
  v_staged_id := v_cand.staged_submission_id;
  IF v_staged_id IS DISTINCT FROM p_expected_staged_submission_id THEN
    RETURN jsonb_build_object(
      'status', 'active_changed',
      'old_submission_id', v_cand.current_submission_id,
      'old_score', v_cand.current_score,
      'new_submission_id', v_staged_id,
      'new_score', v_cand.staged_score
    );
  END IF;
  IF v_cand.staged_status <> 'graded' THEN
    RAISE EXCEPTION 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  END IF;
  SELECT true, gr.errors INTO v_staged_has_result, v_staged_errors
  FROM public.grader_results gr
  WHERE gr.submission_id = v_staged_id AND gr.rerun_for_submission_id IS NULL
  ORDER BY gr.id DESC
  LIMIT 1;
  IF v_staged_has_result IS NULL THEN
    RAISE EXCEPTION 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  END IF;
  IF v_staged_errors IS NOT NULL THEN
    RAISE EXCEPTION 'The preview for candidate % failed to record its feedback; grade it again before promoting', p_candidate_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.submissions WHERE id = v_staged_id AND is_not_graded) THEN
    RAISE EXCEPTION 'Candidate % is a #NOT-GRADED submission and cannot be promoted', p_candidate_id;
  END IF;

  -- Match submission_set_active and _lock_seed_submitter lock order: promote advisory lock before
  -- submission_ordinal_counters so delayed seeds and push-direct promotions serialize cleanly.
  v_submitter := coalesce('g' || v_cand.assignment_group_id::text, 'p' || v_cand.profile_id::text);
  PERFORM pg_advisory_xact_lock(
    hashtextextended('promote_push_direct_submission:' || v_cand.assignment_id::text || ':' || v_submitter, 0)
  );

  IF v_cand.assignment_group_id IS NOT NULL THEN
    v_counter_group := v_cand.assignment_group_id;
    v_counter_profile := '00000000-0000-0000-0000-000000000000'::uuid;
  ELSE
    v_counter_group := 0;
    v_counter_profile := v_cand.profile_id;
  END IF;
  INSERT INTO public.submission_ordinal_counters
    (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
  VALUES (v_cand.assignment_id, v_counter_group, v_counter_profile, 1, now())
  ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
  PERFORM 1 FROM public.submission_ordinal_counters
  WHERE assignment_id = v_cand.assignment_id
    AND assignment_group_id = v_counter_group
    AND profile_id = v_counter_profile
  FOR UPDATE;

  IF v_cand.assignment_group_id IS NOT NULL THEN
    INSERT INTO public.submission_ordinal_counters
      (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    SELECT v_cand.assignment_id, 0, agm.profile_id, 1, now()
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_group_id = v_cand.assignment_group_id
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1 FROM public.submission_ordinal_counters soc
    WHERE soc.assignment_id = v_cand.assignment_id
      AND soc.assignment_group_id = 0
      AND soc.profile_id IN (
        SELECT agm.profile_id FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = v_cand.assignment_group_id
      )
    ORDER BY soc.profile_id
    FOR UPDATE;

    SELECT s.id INTO v_straggler_sub_id
    FROM public.submissions s
    JOIN public.assignment_groups_members agm
      ON agm.assignment_id = v_cand.assignment_id
     AND agm.assignment_group_id = v_cand.assignment_group_id
     AND agm.profile_id = s.profile_id
    WHERE s.assignment_id = v_cand.assignment_id
      AND s.assignment_group_id IS NULL
      AND s.is_active
    ORDER BY s.id
    LIMIT 1;
    IF v_straggler_sub_id IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot promote group commit while a group member still has an active individual submission (id %); resolve or deactivate individual submissions first',
        v_straggler_sub_id;
    END IF;
  END IF;

  PERFORM 1 FROM public.grader_results gr
  WHERE gr.rerun_for_submission_id IS NULL
    AND gr.submission_id IN (
      SELECT s.id FROM public.submissions s
      WHERE s.assignment_id = v_cand.assignment_id
        AND (s.is_active OR s.id = v_staged_id)
        AND (
          (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
          OR (v_cand.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id AND s.assignment_group_id IS NULL)
        )
    )
  ORDER BY gr.id
  FOR UPDATE OF gr;

  PERFORM 1 FROM public.submission_reviews sr
  WHERE sr.id IN (
    SELECT s.grading_review_id FROM public.submissions s
    WHERE s.assignment_id = v_cand.assignment_id
      AND (s.is_active OR s.id = v_staged_id)
      AND (
        (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
        OR (v_cand.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id AND s.assignment_group_id IS NULL)
      )
  )
  ORDER BY sr.id
  FOR UPDATE OF sr;

  PERFORM 1 FROM public.submissions s
  WHERE s.assignment_id = v_cand.assignment_id
    AND (s.is_active OR s.id = v_staged_id)
    AND (
      (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
      OR (v_cand.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id AND s.assignment_group_id IS NULL)
    )
  ORDER BY s.id
  FOR UPDATE OF s;

  SELECT * INTO v_state
  FROM public._deadline_regrade_active_state(v_cand.assignment_id, v_cand.profile_id, v_cand.assignment_group_id);
  v_old_sub_id := v_state.submission_id;
  v_old_score := v_state.score;
  v_new_score := public._deadline_regrade_submission_score(v_staged_id);

  IF v_state.submission_id IS NOT NULL
     AND v_state.pushed_at > coalesce(v_cand.pushed_at, v_cand.commit_date) THEN
    UPDATE public.deadline_regrade_candidates
    SET current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
    WHERE id = p_candidate_id;
    RETURN jsonb_build_object(
      'status', 'newer_submission',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'current_pushed_at', v_state.pushed_at,
      'candidate_pushed_at', coalesce(v_cand.pushed_at, v_cand.commit_date)
    );
  END IF;

  IF v_old_sub_id IS DISTINCT FROM p_expected_current_submission_id
     OR coalesce(abs(v_old_score - p_expected_current_score) > 0.000001,
                 (v_old_score IS NULL) <> (p_expected_current_score IS NULL))
     OR v_state.state_token IS DISTINCT FROM p_expected_current_state
     OR coalesce(abs(v_new_score - p_expected_staged_score) > 0.000001,
                 (v_new_score IS NULL) <> (p_expected_staged_score IS NULL)) THEN
    UPDATE public.deadline_regrade_candidates
    SET current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
    WHERE id = p_candidate_id;
    RETURN jsonb_build_object(
      'status', 'active_changed',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'new_submission_id', v_staged_id,
      'new_score', v_new_score
    );
  END IF;

  IF v_state.hand_graded AND NOT coalesce(p_acknowledge_hand_grading, false) THEN
    RETURN jsonb_build_object(
      'status', 'needs_acknowledgement',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'old_released', v_state.released,
      'old_completed', v_state.completed,
      'old_hand_points', v_state.hand_points,
      'old_comment_count', v_state.comment_count,
      'old_student_tweak_count', v_state.student_tweak_count,
      'new_submission_id', v_staged_id,
      'new_score', v_new_score
    );
  END IF;

  SELECT public.calculate_final_due_date(
    v_cand.assignment_id,
    coalesce(v_cand.profile_id, public._deadline_regrade_group_member(v_cand.assignment_group_id)),
    v_cand.assignment_group_id
  ) INTO v_deadline;
  IF coalesce(v_cand.pushed_at, v_cand.commit_date) > v_deadline THEN
    RAISE EXCEPTION 'Commit % was pushed after the current deadline (%); the extension it relied on is no longer in effect',
      left(v_cand.sha, 7), v_deadline;
  END IF;

  IF v_cand.assignment_group_id IS NOT NULL THEN
    UPDATE public.submissions
    SET is_active = false
    WHERE assignment_id = v_cand.assignment_id
      AND assignment_group_id = v_cand.assignment_group_id
      AND id <> v_staged_id
      AND is_active;
    UPDATE public.submissions s
    SET is_active = false
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_id = v_cand.assignment_id
      AND agm.assignment_group_id = v_cand.assignment_group_id
      AND s.assignment_id = v_cand.assignment_id
      AND s.profile_id = agm.profile_id
      AND s.assignment_group_id IS NULL
      AND s.is_active;
  ELSE
    UPDATE public.submissions
    SET is_active = false
    WHERE assignment_id = v_cand.assignment_id
      AND profile_id = v_cand.profile_id
      AND assignment_group_id IS NULL
      AND id <> v_staged_id
      AND is_active;
  END IF;

  -- An instructor-approved regrade wins over any deferred activation still in flight (including a delayed seed
  -- or a stalled push carrying a yielded_seed_fallback_job_id marker).
  UPDATE public.submissions s
  SET activate_on_ingestion_complete = false,
      yielded_seed_fallback_job_id = NULL
  WHERE s.assignment_id = v_cand.assignment_id
    AND s.id <> v_staged_id
    AND (s.activate_on_ingestion_complete OR s.yielded_seed_fallback_job_id IS NOT NULL)
    AND NOT s.is_staged
    AND (
      (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
      OR (v_cand.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id)
    );

  UPDATE public.submission_ordinal_counters
  SET next_ordinal = next_ordinal + 1, updated_at = now()
  WHERE assignment_id = v_cand.assignment_id
    AND assignment_group_id = v_counter_group
    AND profile_id = v_counter_profile
  RETURNING next_ordinal - 1 INTO v_ordinal;

  UPDATE public.submissions
  SET is_active = true, is_staged = false, activate_on_ingestion_complete = false,
      yielded_seed_fallback_job_id = NULL, ordinal = v_ordinal
  WHERE id = v_staged_id;

  -- Record the instructor's choice just like submission_set_active so an earlier-ordered seed cannot replace it.
  INSERT INTO public.push_direct_promotion_versions
    (assignment_id, submitter, version, student_promotion_version, student_promoted_at,
     last_manually_selected_submission_id, last_manually_selected_at)
  VALUES (v_cand.assignment_id, v_submitter, 0, 1, clock_timestamp(), v_staged_id, clock_timestamp())
  ON CONFLICT (assignment_id, submitter) DO UPDATE
  SET student_promotion_version = public.push_direct_promotion_versions.student_promotion_version + 1,
      student_promoted_at = excluded.student_promoted_at,
      last_manually_selected_submission_id = excluded.last_manually_selected_submission_id,
      last_manually_selected_at = excluded.last_manually_selected_at;

  UPDATE public.deadline_regrade_candidates
  SET decision = 'applied', current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
  WHERE id = p_candidate_id;

  FOR r IN (
    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM public.gradebook_column_students gcs
    JOIN public.gradebook_columns gc
      ON gc.id = gcs.gradebook_column_id
     AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[v_cand.assignment_id]::bigint[])
    WHERE gcs.student_id IN (
      SELECT v_cand.profile_id WHERE v_cand.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id FROM public.assignment_groups_members agm
      WHERE v_cand.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_cand.assignment_group_id
    )
  ) LOOP
    PERFORM public.enqueue_gradebook_row_recalculation(
      r.class_id, r.gradebook_id, r.student_id, r.is_private, 'deadline_extension_regrade_promote', NULL
    );
  END LOOP;

  SELECT private_profile_id INTO v_creator
  FROM public.user_roles WHERE user_id = auth.uid() AND class_id = v_cand.class_id LIMIT 1;
  SELECT name INTO v_creator_name FROM public.profiles WHERE id = v_creator;
  SELECT title INTO v_assignment_title FROM public.assignments WHERE id = v_cand.assignment_id;
  SELECT gr.score INTO v_new_visible_score
  FROM public.grader_results gr
  WHERE gr.submission_id = v_staged_id AND gr.rerun_for_submission_id IS NULL
  ORDER BY gr.id DESC
  LIMIT 1;

  INSERT INTO public.notifications (class_id, subject, body, style, user_id)
  SELECT
    v_cand.class_id,
    '{}'::jsonb,
    jsonb_build_object(
      'type', 'submission_regraded',
      'action', 'promoted_after_extension',
      'submission_id', v_staged_id,
      'old_submission_id', v_old_sub_id,
      'assignment_id', v_cand.assignment_id,
      'assignment_name', coalesce(v_assignment_title, 'an assignment'),
      'old_score', o.score,
      'new_score', v_new_visible_score,
      'old_score_text', coalesce(o.score::text, 'no score'),
      'new_score_text', coalesce(v_new_visible_score::text, 'no score'),
      'regraded_by', v_creator,
      'regraded_by_name', coalesce(v_creator_name, 'An instructor')
    ),
    'info',
    ur.user_id
  FROM public.user_roles ur
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN v_state.released THEN coalesce(
        (v_state.per_student_totals ->> ur.private_profile_id::text)::numeric, v_old_score)
      ELSE v_state.autograder_score
    END AS score
  ) o
  WHERE ur.class_id = v_cand.class_id
    AND ur.role = 'student'
    AND NOT ur.disabled
    AND ur.private_profile_id IN (
      SELECT v_cand.profile_id WHERE v_cand.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id FROM public.assignment_groups_members agm
      WHERE v_cand.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_cand.assignment_group_id
    );
  GET DIAGNOSTICS v_notified = row_count;

  RETURN jsonb_build_object(
    'status', 'applied',
    'old_submission_id', v_old_sub_id,
    'new_submission_id', v_staged_id,
    'old_score', v_old_score,
    'new_score', v_new_score,
    'notified', v_notified
  );
END;
$$;
REVOKE ALL ON FUNCTION public.apply_deadline_regrade(bigint, bigint, numeric, bigint, numeric, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_deadline_regrade(bigint, bigint, numeric, bigint, numeric, boolean, text) TO authenticated, service_role;

-- seed_worker_dead_letter: from 20261231140000_repository_seeding_and_git_leases.sql.
-- Also marks completed/skipped_unchanged seed_main jobs awaiting initial grading dispatch (not_requested)
-- as failed so seed_repair_sweep stops re-enqueueing them and instructors can retry grading.
CREATE OR REPLACE FUNCTION pgmq_public.seed_worker_dead_letter(p_msg_id bigint, p_read_ct integer, p_message jsonb, p_error text)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_job_id bigint;
BEGIN
  IF p_message IS NULL THEN
    RAISE EXCEPTION 'seed_worker_dead_letter: a message is required';
  END IF;
  PERFORM 1 FROM pgmq.q_repository_seed q WHERE q.msg_id = p_msg_id AND q.read_ct = p_read_ct FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_owner';
  END IF;
  PERFORM pgmq.send('repository_seed_dlq', p_message, 0);
  PERFORM pgmq.archive('repository_seed', p_msg_id);

  -- CASE, so a malformed id is ignored: the message must leave the queue either way.
  v_job_id := CASE WHEN p_message->>'seed_job_id' ~ '^[0-9]{1,18}$' THEN (p_message->>'seed_job_id')::bigint END;
  IF v_job_id IS NOT NULL THEN
    UPDATE public.repository_seed_jobs j
    SET status = 'failed', error = p_error, updated_at = now(), completed_at = now()
    WHERE j.id = v_job_id
      AND j.status NOT IN ('completed', 'skipped_unchanged', 'cancelled', 'failed',
                           'target_diverged', 'handout_conflict', 'pr_merged_modified');

    UPDATE public.repository_seed_jobs j
    SET submission_dispatch_status = 'failed',
        submission_dispatch_error = coalesce(nullif(p_error, ''), 'Grading dispatch dead-lettered'),
        updated_at = now()
    WHERE j.id = v_job_id
      AND j.status IN ('completed', 'skipped_unchanged')
      AND j.mode = 'seed_main'
      AND j.trigger_submission
      AND j.submission_dispatch_status = 'not_requested';
  END IF;
  RETURN 'dead_lettered';
END;
$$;
REVOKE ALL ON FUNCTION pgmq_public.seed_worker_dead_letter(bigint, integer, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pgmq_public.seed_worker_dead_letter(bigint, integer, jsonb, text) TO service_role;

-- guard_user_role_during_seed: from 20261231140000_repository_seeding_and_git_leases.sql. Also takes the target lock
-- of a student whose finished seed is still to be graded. _lock_seed_job_for_dispatch holds that lock, so the student's
-- enrollment can't change between the check of the recipients and the commit. A group's row does the same for a group.
CREATE OR REPLACE FUNCTION public.guard_user_role_during_seed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group_ids bigint[];
  v_solo_assignment_ids bigint[];
  v_solo record;
  v_blocked boolean;
BEGIN
  v_group_ids := ARRAY(
    SELECT ag.id
    FROM public.assignment_groups_members m
    JOIN public.assignment_groups ag ON ag.id = m.assignment_group_id AND ag.archived_at IS NULL
    WHERE m.profile_id = NEW.private_profile_id AND ag.class_id = NEW.class_id
  );
  -- Only the student's own repositories that are being seeded or will be, or whose seed is still to be graded
  -- or awaiting yielded-submission re-evaluation. A failed grading counts: it may be retried right now.
  v_solo_assignment_ids := ARRAY(
    SELECT j.assignment_id FROM public.repository_seed_jobs j
    WHERE j.target_profile_id = NEW.private_profile_id AND j.class_id = NEW.class_id
      AND (j.status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')
           OR (j.status IN ('completed', 'skipped_unchanged') AND j.trigger_submission
               AND j.submission_dispatch_status <> 'completed')
           OR j.yielded_to_pending_submission_id IS NOT NULL)
    UNION
    SELECT r.assignment_id FROM public.repository_git_leases l
    JOIN public.repositories r ON r.id = l.repository_id
    WHERE l.operation = 'seed_repo_from_source'
      AND r.profile_id = NEW.private_profile_id AND r.assignment_group_id IS NULL AND r.class_id = NEW.class_id
  );

  PERFORM 1 FROM public.assignments a
  WHERE a.id = ANY (v_solo_assignment_ids)
     OR a.id IN (SELECT ag.assignment_id FROM public.assignment_groups ag WHERE ag.id = ANY (v_group_ids))
  ORDER BY a.id FOR KEY SHARE;
  -- FOR NO KEY UPDATE: see guard_assignment_group_membership_during_seed.
  PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = ANY (v_group_ids) ORDER BY ag.id FOR NO KEY UPDATE;
  FOR v_solo IN
    SELECT a.id, a.git_provider FROM public.assignments a WHERE a.id = ANY (v_solo_assignment_ids) ORDER BY a.id
  LOOP
    PERFORM public._seed_target_lock(v_solo.id, v_solo.git_provider, NULL, NEW.private_profile_id);
  END LOOP;

  -- The memberships are read again: one may have been added while this waited. FOR SHARE waits for a renewal in
  -- progress; the time is compared after the wait.
  SELECT bool_or(l.leased_until > clock_timestamp()) INTO v_blocked
  FROM (
    SELECT gl.leased_until
    FROM public.repository_git_leases gl
    JOIN public.repositories r ON r.id = gl.repository_id
    WHERE gl.operation = 'seed_repo_from_source' AND r.class_id = NEW.class_id
      AND (r.assignment_group_id IN (SELECT m.assignment_group_id FROM public.assignment_groups_members m
                                     WHERE m.profile_id = NEW.private_profile_id)
           OR (r.assignment_group_id IS NULL AND r.profile_id = NEW.private_profile_id))
    ORDER BY gl.repository_id
    FOR SHARE OF gl
  ) l;
  IF v_blocked THEN
    RAISE EXCEPTION 'Cannot change enrollment status while repository seeding is in progress'
      USING ERRCODE = '55P03', HINT = 'seed_in_progress';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_user_role_during_seed() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. Creating submissions
-- ---------------------------------------------------------------------------------------------
-- submissions_insert_hook_optimized: from 20261223200000_regrade-late-commits-after-extension.sql. A seed
-- submission never becomes the preview of a late commit that is under review.
CREATE OR REPLACE FUNCTION public.submissions_insert_hook_optimized()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  assigned_ordinal integer;
  v_in_group boolean;
  v_live_generation integer;
  r RECORD;
BEGIN
  CASE TG_OP
  WHEN 'INSERT' THEN
    -- A grading run for a commit whose regrade preview is in flight is that
    -- preview, whatever the writer says. This covers a preview dispatched by
    -- this version whose callback reaches an older autograder-create-submission
    -- that does not set is_staged (the provider job can outlive the edge
    -- deploy). Without it such a run would become the active submission
    -- without Promote.
    -- Except a run staff asked for: autograder-trigger-grading-workflow marks
    -- the commit's check run (triggered_by) for an ordinary "trigger grading",
    -- and a preview never does. The marker is still set at this insert
    -- (autograder-create-submission consumes it afterwards), so a TA's run of
    -- the same commit stays an ordinary, visible submission.
    -- Except also a seed submission (seed_job_id), which staff asked for as well. The check run may not say so.
    IF NOT NEW.is_staged AND NEW.repository_id IS NOT NULL AND NEW.seed_job_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.repository_check_runs cr
         WHERE cr.id = NEW.repository_check_run_id AND cr.triggered_by IS NOT NULL
       ) THEN
      SELECT c.reservation_generation INTO v_live_generation
      FROM public.deadline_regrade_candidates c
      JOIN public.deadline_regrade_batches b ON b.id = c.batch_id AND b.status = 'open'
      WHERE c.repository_id = NEW.repository_id
        AND c.sha = NEW.sha
        AND c.decision = 'pending'
        AND public._deadline_regrade_preview_busy(c.preview_in_flight, c.staged_triggered_at, c.staged_started_at)
      ORDER BY c.id DESC
      LIMIT 1;
      IF v_live_generation IS NOT NULL THEN
        NEW.is_staged := true;
        NEW.staged_generation := v_live_generation;
      END IF;
    END IF;

    IF NEW.assignment_group_id IS NOT NULL AND NEW.is_staged THEN
      -- A staged preview takes no ordinal: a skipped or retried preview would
      -- otherwise leave a permanent gap in the student's visible numbering.
      -- apply_deadline_regrade assigns the next ordinal when it promotes.
      NEW.ordinal = 0;
      NEW.is_active = false;
    ELSIF NEW.assignment_group_id IS NOT NULL THEN
      INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
      VALUES
        (NEW.assignment_id::bigint,
         NEW.assignment_group_id::bigint,
         '00000000-0000-0000-0000-000000000000'::uuid,
         2,
         now())
      ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO UPDATE SET
        next_ordinal = public.submission_ordinal_counters.next_ordinal + 1,
        updated_at = now()
      RETURNING (public.submission_ordinal_counters.next_ordinal - 1) INTO assigned_ordinal;

      NEW.ordinal = assigned_ordinal;

      IF NOT NEW.is_not_graded
         AND current_setting('pawtograder.insert_inactive_submission', true) IS DISTINCT FROM 'on' THEN
        NEW.is_active = true;
        -- `AND is_active` added 20260828: without it this rewrote every prior
        -- submission for the group, already-inactive ones included.
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = NEW.assignment_id
          AND assignment_group_id = NEW.assignment_group_id
          AND is_active;

        FOR r IN (
          WITH demoted AS (
            UPDATE public.submissions s
            SET is_active = false
            FROM public.assignment_groups_members agm
            WHERE agm.assignment_id = NEW.assignment_id
              AND agm.assignment_group_id = NEW.assignment_group_id
              AND s.assignment_id = NEW.assignment_id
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
           AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[NEW.assignment_id]::bigint[])
        ) LOOP
          PERFORM public.enqueue_gradebook_row_recalculation(
            r.class_id, r.gradebook_id, r.student_id, r.is_private, 'group_submission_demote_individual', NULL
          );
        END LOOP;
      ELSIF current_setting('pawtograder.insert_inactive_submission', true) = 'on' THEN
        NEW.is_active = false;
      END IF;
    ELSE
      IF NEW.profile_id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.assignment_groups_members
          WHERE assignment_id = NEW.assignment_id
            AND profile_id = NEW.profile_id
        ) INTO v_in_group;
        IF v_in_group THEN
          RAISE EXCEPTION
            'Cannot create individual submission for profile % on assignment %: student is in an assignment group; submissions must go through the group repository.',
            NEW.profile_id, NEW.assignment_id
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;

      IF NEW.is_staged THEN
        -- No ordinal for a staged preview; see the group branch above.
        NEW.ordinal = 0;
        NEW.is_active = false;
        RETURN NEW;
      END IF;

      INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
      VALUES
        (NEW.assignment_id::bigint, 0::bigint, NEW.profile_id::uuid, 2, now())
      ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO UPDATE SET
        next_ordinal = public.submission_ordinal_counters.next_ordinal + 1,
        updated_at = now()
      RETURNING (public.submission_ordinal_counters.next_ordinal - 1) INTO assigned_ordinal;

      NEW.ordinal = assigned_ordinal;

      IF NOT NEW.is_not_graded
         AND current_setting('pawtograder.insert_inactive_submission', true) IS DISTINCT FROM 'on' THEN
        NEW.is_active = true;
        -- `AND is_active` added 20260828: without it every insert rewrote the
        -- student's entire submission history for the assignment.
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = NEW.assignment_id
          AND profile_id = NEW.profile_id
          AND is_active;
      ELSIF current_setting('pawtograder.insert_inactive_submission', true) = 'on' THEN
        NEW.is_active = false;
      END IF;
    END IF;

    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'Unexpected TG_OP: "%". Should not occur!', TG_OP;
  END CASE;
END;
$$;

-- create_submission_with_ingestion_lease: from
-- 20261228120000_group_deadlines_late_tokens_early_finalization.sql. New parameter p_seed_job_id, only for the run
-- that has claimed that job. The old signature is dropped so that no call is ambiguous.
DROP FUNCTION IF EXISTS public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer);
CREATE FUNCTION public.create_submission_with_ingestion_lease(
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
  p_staged_generation integer DEFAULT NULL,
  p_seed_job_id bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submission_id bigint;
  v_is_staged boolean;
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  IF p_lease_token IS NULL THEN
    RAISE EXCEPTION 'p_lease_token is required' USING ERRCODE = '22004';
  END IF;

  -- Before the insert, which takes the submitter's counter row. run_number holds the provider's run id.
  IF p_seed_job_id IS NOT NULL THEN
    v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
    IF v_job.id IS NULL
       OR v_job.submission_dispatch_status <> 'ingesting'
       OR v_job.claimed_run_id IS DISTINCT FROM p_run_number
       OR v_job.claimed_run_attempt IS DISTINCT FROM p_run_attempt
       OR v_job.target_repository_id IS DISTINCT FROM p_repository_id
       OR v_job.result_sha IS DISTINCT FROM p_sha
       OR v_job.assignment_id IS DISTINCT FROM p_assignment_id
       OR v_job.target_group_id IS DISTINCT FROM p_assignment_group_id
       OR (v_job.target_group_id IS NULL AND v_job.target_profile_id IS DISTINCT FROM p_profile_id) THEN
      RAISE EXCEPTION 'Seed job % is not being graded by this run', p_seed_job_id
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'seed_job_mismatch';
    END IF;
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
    staff_triggered,
    seed_job_id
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
    COALESCE(p_staff_triggered, false),
    p_seed_job_id
  )
  RETURNING id, is_staged INTO v_submission_id, v_is_staged;

  PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', '', true);

  -- A submitter with an early finalization in force keeps the submission they finalized.
  IF NOT COALESCE(p_is_not_graded, false)
     AND NOT v_is_staged
     AND NOT COALESCE(p_staff_triggered, false)
     AND (p_assignment_group_id IS NOT NULL OR p_profile_id IS NOT NULL)
     AND public._active_early_finalization_at(
           p_assignment_id,
           CASE WHEN p_assignment_group_id IS NULL THEN p_profile_id END,
           p_assignment_group_id
         ) IS NOT NULL THEN
    RAISE EXCEPTION 'Submission already finalized'
      USING ERRCODE = 'P0001',
            DETAIL = 'finalized_early',
            HINT = 'The student or group finalized early; an instructor reopens them with an extension.';
  END IF;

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
REVOKE ALL ON FUNCTION public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer, bigint) TO service_role;

-- create_push_direct_submission_row: from
-- 20261228120000_group_deadlines_late_tokens_early_finalization.sql. New parameters p_staff_triggered and
-- p_seed_job_id. A seed's row also needs the generation and the token of seed_claim_push_direct_ingestion.
-- p_push_event_id: the push that creates the submission, as in promote_push_direct_submission. Ignored for a seed.
-- p_expected_promotion_version: the version that the webhook read before it checked the branch head. As in
-- promote_push_direct_submission, the push is refused if the version has changed since, because the branch may have moved.
-- Otherwise a late push to C could be created after one to B was recorded, and keep that record: the version that it read
-- does not cover it. The next push to B with the same id would then be a 'duplicate'. The version also decides which
-- unstamped: ids are removed from the notes and the records. Without it nothing is refused, and all those of pushes to
-- other commits are removed. A seed and a NOT-GRADED push record nothing here, so they are not refused either.
-- Returns the new submission's id, or:
--   NULL  an early finalization blocks the push.
--   0     another delivery has inserted the submission of this commit since the caller looked.
--   -1    the version has changed. Nothing was written. The caller reads the version and the branch head again, and
--         retries if the branch is still at this commit.
-- With 0 no submission changes, and a choice by hand and version stay. The unstamped: ids that its head check shows to
-- be obsolete are removed all the same: they may have been recorded after the other delivery's insert. A stamped id is
-- recorded, because no later push can have it. An unstamped: one is recorded only while an unstamped: push to this
-- commit still is. The other delivery can be of a push from another commit, with another id, and delivered again, this
-- push must not undo a choice by hand. If no such record is left, the branch has left this commit since, so the next
-- push with the same id is a new one. The id gets the version of that record, or the one that the webhook read if that
-- is higher, so a push that leaves the commit removes both. A seed gets the unique_violation instead.
DROP FUNCTION IF EXISTS public.create_push_direct_submission_row(bigint, bigint, text, bigint, text, uuid, bigint, boolean, boolean);
CREATE FUNCTION public.create_push_direct_submission_row(
  p_assignment_id bigint,
  p_class_id bigint,
  p_repository text,
  p_repository_id bigint,
  p_sha text,
  p_profile_id uuid DEFAULT NULL,
  p_assignment_group_id bigint DEFAULT NULL,
  p_is_not_graded boolean DEFAULT false,
  p_bypass_early_finalization boolean DEFAULT false,
  p_staff_triggered boolean DEFAULT false,
  p_seed_job_id bigint DEFAULT NULL,
  p_seed_generation integer DEFAULT NULL,
  p_seed_claim_token uuid DEFAULT NULL,
  p_push_event_id text DEFAULT NULL,
  p_expected_promotion_version bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submitter text;
  v_counter_group_id bigint;
  v_counter_profile_id uuid;
  v_submission_id bigint;
  v_current_version bigint;
  v_lost_race boolean := false;
  v_recorded_event_id text := p_push_event_id;
  v_stamped_event_ids text[];
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  -- Before the submitter's locks.
  IF p_seed_job_id IS NOT NULL THEN
    v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
    IF v_job.id IS NOT NULL
       AND (v_job.dispatch_generation IS DISTINCT FROM p_seed_generation
            OR p_seed_claim_token IS NULL OR v_job.push_direct_claim_token IS DISTINCT FROM p_seed_claim_token
            -- The worker may have stopped waiting for the request that is running this.
            OR v_job.submission_dispatch_status NOT IN ('ingesting', 'dispatch_uncertain')) THEN
      RAISE EXCEPTION 'Another attempt has taken over seed job %', p_seed_job_id
        USING ERRCODE = 'object_not_in_prerequisite_state', DETAIL = 'seed_claim_lost';
    END IF;
    IF v_job.id IS NULL
       OR v_job.target_repository_id IS DISTINCT FROM p_repository_id
       OR v_job.result_sha IS DISTINCT FROM p_sha
       OR v_job.assignment_id IS DISTINCT FROM p_assignment_id
       OR v_job.target_group_id IS DISTINCT FROM p_assignment_group_id
       OR (v_job.target_group_id IS NULL AND v_job.target_profile_id IS DISTINCT FROM p_profile_id) THEN
      RAISE EXCEPTION 'Seed job % does not want a submission of this commit', p_seed_job_id
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'seed_job_mismatch';
    END IF;
    IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
      RAISE EXCEPTION 'The students of seed job % have changed', p_seed_job_id
        USING ERRCODE = 'object_not_in_prerequisite_state', DETAIL = 'recipients_changed';
    END IF;
  END IF;

  v_submitter := COALESCE('g' || p_assignment_group_id::text, 'p' || p_profile_id::text);
  IF v_submitter IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('promote_push_direct_submission:' || p_assignment_id::text || ':' || v_submitter, 0)
    );
  END IF;

  -- Under that lock, which everything that changes the version takes, and before anything is written.
  IF p_seed_job_id IS NULL AND NOT COALESCE(p_is_not_graded, false)
     AND p_expected_promotion_version IS NOT NULL AND v_submitter IS NOT NULL THEN
    SELECT v.version INTO v_current_version
      FROM public.push_direct_promotion_versions v
     WHERE v.assignment_id = p_assignment_id AND v.submitter = v_submitter;
    -- No row means version 0.
    IF coalesce(v_current_version, 0) <> p_expected_promotion_version THEN
      RETURN -1;
    END IF;
  END IF;

  IF p_assignment_group_id IS NOT NULL THEN
    v_counter_group_id := p_assignment_group_id;
    v_counter_profile_id := '00000000-0000-0000-0000-000000000000'::uuid;
  ELSIF p_profile_id IS NOT NULL THEN
    v_counter_group_id := 0;
    v_counter_profile_id := p_profile_id;
  END IF;

  IF v_counter_profile_id IS NOT NULL THEN
    INSERT INTO public.submission_ordinal_counters
      (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (p_assignment_id, v_counter_group_id, v_counter_profile_id, 1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;

    PERFORM 1
    FROM public.submission_ordinal_counters
    WHERE assignment_id = p_assignment_id
      AND assignment_group_id = v_counter_group_id
      AND profile_id = v_counter_profile_id
    FOR UPDATE;
  END IF;

  IF NOT COALESCE(p_bypass_early_finalization, false)
     AND NOT COALESCE(p_is_not_graded, false)
     AND (p_assignment_group_id IS NOT NULL OR p_profile_id IS NOT NULL) THEN
    PERFORM public.acquire_assignment_due_date_exception_lock(
      p_assignment_id,
      CASE WHEN p_assignment_group_id IS NULL THEN p_profile_id END,
      p_assignment_group_id
    );

    IF public._active_early_finalization_at(
      p_assignment_id,
      CASE WHEN p_assignment_group_id IS NULL THEN p_profile_id END,
      p_assignment_group_id
    ) IS NOT NULL THEN
      RETURN NULL;
    END IF;
  END IF;

  -- The column set PushDirectSubmission used: the BEFORE INSERT trigger assigns ordinal and
  -- is_active. ingestion_pending stays true until the files and the verdict are written.
  -- A seed submission starts inactive and replaces nothing: activate_seed_push_direct_submission decides that once
  -- its files are in.
  IF p_seed_job_id IS NOT NULL THEN
    PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', 'on', true);
  END IF;
  BEGIN
    INSERT INTO public.submissions (
      profile_id, assignment_group_id, assignment_id, repository, repository_id, sha,
      run_number, run_attempt, class_id, submitted_via, is_not_graded, ingestion_pending,
      staff_triggered, seed_job_id
    ) VALUES (
      p_profile_id, p_assignment_group_id, p_assignment_id, p_repository, p_repository_id, p_sha,
      0, 0, p_class_id, 'git', COALESCE(p_is_not_graded, false), true,
      COALESCE(p_staff_triggered, false), p_seed_job_id
    )
    RETURNING id INTO v_submission_id;
  EXCEPTION WHEN unique_violation THEN
    -- This undoes what the insert triggers did, so the active submission is the same as before. The columns are those of
    -- submissions_repository_id_sha_run_unique. Any other violation is an error.
    IF p_seed_job_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.submissions s
      WHERE s.repository_id = p_repository_id AND s.repository = p_repository AND s.sha = p_sha
        AND s.run_number = 0 AND s.run_attempt = 0
    ) THEN
      RAISE;
    END IF;
    v_lost_race := true;
    IF p_push_event_id LIKE 'unstamped:%' THEN
      v_recorded_event_id := NULL;
    END IF;
  END;
  IF p_seed_job_id IS NOT NULL THEN
    PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', '', true);
  END IF;

  -- Record the push, so that another delivery of it is a 'duplicate' to promote_push_direct_submission and can't undo a
  -- later choice by hand or a later seed. This increases version, also without an id, so that the version stored with a
  -- record tells which came later. student_promotion_version and the time stay, because no existing submission was
  -- chosen. A seed is no push of the student's. After a lost race nothing was activated, so a choice by hand and version
  -- stay. An unstamped: id is then not removed from the notes, and is recorded only beside another push to this commit.
  IF p_seed_job_id IS NULL AND NOT COALESCE(p_is_not_graded, false) AND v_submitter IS NOT NULL THEN
    v_stamped_event_ids := CASE
      WHEN v_recorded_event_id IS NOT NULL AND v_recorded_event_id NOT LIKE 'unstamped:%' THEN ARRAY[v_recorded_event_id]
      ELSE '{}'::text[]
    END;
    INSERT INTO public.push_direct_promotion_versions AS v
      (assignment_id, submitter, version, student_promotion_version, student_promoted_at, student_push_event_ids,
       unstamped_push_events)
    VALUES (p_assignment_id, v_submitter, CASE WHEN v_lost_race THEN 0 ELSE 1 END, 0, NULL, v_stamped_event_ids,
      CASE WHEN v_recorded_event_id LIKE 'unstamped:%' THEN jsonb_build_object(v_recorded_event_id, 1) ELSE '{}'::jsonb END)
    ON CONFLICT (assignment_id, submitter) DO UPDATE
      SET version = v.version + CASE WHEN v_lost_race THEN 0 ELSE 1 END,
          last_manually_selected_submission_id = CASE WHEN v_lost_race THEN v.last_manually_selected_submission_id END,
          last_manually_selected_at = CASE WHEN v_lost_race THEN v.last_manually_selected_at END,
          -- The version is still the one that the webhook read, so its head check is newer than all of these.
          record_only_push_events = public._prune_unstamped_push_events(
            v.record_only_push_events, p_expected_promotion_version, p_sha, v_recorded_event_id),
          unstamped_push_events = public._bound_jsonb_version_map(
            public._prune_unstamped_push_events(v.unstamped_push_events, p_expected_promotion_version, p_sha)
            || CASE
                 WHEN v_recorded_event_id LIKE 'unstamped:%' THEN jsonb_build_object(v_recorded_event_id, v.version + 1)
                 WHEN v_lost_race AND p_push_event_id LIKE 'unstamped:%' AND NOT (v.unstamped_push_events ? p_push_event_id)
                   -- No row, and so nothing to add, if the branch has left this commit since. greatest ignores nulls.
                   THEN coalesce((
                     SELECT jsonb_build_object(p_push_event_id, greatest(max((e.value)::bigint), p_expected_promotion_version))
                       FROM jsonb_each(v.unstamped_push_events) AS e(key, value)
                      WHERE split_part(e.key, ':', 3) = p_sha
                     HAVING count(*) > 0), '{}'::jsonb)
                 ELSE '{}'::jsonb
               END),
          -- The id is there already if the submission of an earlier delivery was removed, after a failed ingestion for
          -- example. It moves to the end. Keeps the last 100.
          student_push_event_ids = (array_remove(v.student_push_event_ids, v_recorded_event_id) || excluded.student_push_event_ids)
            [greatest(cardinality(array_remove(v.student_push_event_ids, v_recorded_event_id))
                      + cardinality(excluded.student_push_event_ids) - 99, 1):];
  END IF;

  RETURN CASE WHEN v_lost_race THEN 0 ELSE v_submission_id END;
END;
$$;
REVOKE ALL ON FUNCTION public.create_push_direct_submission_row(bigint, bigint, text, bigint, text, uuid, bigint, boolean, boolean, boolean, bigint, integer, uuid, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_push_direct_submission_row(bigint, bigint, text, bigint, text, uuid, bigint, boolean, boolean, boolean, bigint, integer, uuid, text, bigint) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Reserving and claiming a grading run
-- ---------------------------------------------------------------------------------------------
-- submission_dispatch_status goes reserved -> dispatched -> ingesting -> completed or failed. Each reservation has
-- a new dispatch_generation, which every later step must name, so a run of an older one can change nothing.

-- Reserves the next grading run of a finished seed. Returns ok = false and a reason, without reserving, when the
-- job does not want or can't have one now. Only from not_requested: a message that is delivered again must not start a
-- second run. After a failure, an uncertain dispatch or a run that was given up on, retry_repository_seed_dispatch
-- puts the job back there. A changed membership also fails the dispatch. With seeding turned off the
-- grading stays not_requested, and seed_repair_sweep queues it once seeding is on.
CREATE OR REPLACE FUNCTION public.seed_reserve_grading_dispatch(p_seed_job_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_repo record;
  v_check_run_id bigint;
BEGIN
  IF NOT public._group_repo_transitions_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'transitions_disabled');
  END IF;
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'job_not_found');
  -- What import_branch pushed is on a branch of its own, which is never graded.
  ELSIF NOT v_job.trigger_submission OR v_job.mode <> 'seed_main' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_requested');
  ELSIF v_job.status NOT IN ('completed', 'skipped_unchanged') OR v_job.result_sha IS NULL
        OR v_job.target_repository_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'seed_not_finished', 'status', v_job.status);
  ELSIF v_job.submission_dispatch_status <> 'not_requested' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_dispatched',
                              'submission_dispatch_status', v_job.submission_dispatch_status);
  END IF;
  IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    PERFORM public._finish_seed_dispatch(p_seed_job_id, 'failed', 'target_membership_changed');
    RETURN jsonb_build_object('ok', false, 'reason', 'recipients_changed');
  END IF;

  UPDATE public.repository_seed_jobs
  SET dispatch_generation = dispatch_generation + 1, submission_dispatch_status = 'reserved', reserved_at = now(),
      dispatched_at = NULL, claimed_run_id = NULL, claimed_run_attempt = NULL, push_direct_claim_token = NULL,
      push_direct_claimed_at = NULL, submission_dispatch_error = NULL, updated_at = now()
  WHERE id = p_seed_job_id
  RETURNING * INTO v_job;

  SELECT r.repository, r.class_id, r.profile_id, r.assignment_group_id INTO STRICT v_repo
  FROM public.repositories r WHERE r.id = v_job.target_repository_id;
  -- An existing row stays as it is: staff may have asked for a run of this commit (triggered_by), or it records a push.
  -- 'manual trigger': the deadline regrade functions skip such a row, because its created_at is not when a student
  -- pushed (_deadline_regrade_enumerate, _deadline_regrade_submission_pushed_at).
  INSERT INTO public.repository_check_runs
    (repository_id, class_id, assignment_group_id, profile_id, sha, commit_message, check_run_id, triggered_by, status)
  VALUES (v_job.target_repository_id, v_repo.class_id, v_repo.assignment_group_id, v_repo.profile_id, v_job.result_sha,
          'Work copied from another repository by course staff', NULL, NULL,
          jsonb_build_object('created_at', now(), 'commit_author', 'Pawtograder', 'commit_date', v_job.created_at,
                             'created_by', 'manual trigger: group split', 'requested_at', now()))
  ON CONFLICT (repository_id, sha) DO NOTHING;
  SELECT cr.id INTO STRICT v_check_run_id FROM public.repository_check_runs cr
  WHERE cr.repository_id = v_job.target_repository_id AND cr.sha = v_job.result_sha;

  RETURN jsonb_build_object(
    'ok', true, 'seed_job_id', v_job.id, 'dispatch_generation', v_job.dispatch_generation,
    'class_id', v_job.class_id, 'assignment_id', v_job.assignment_id, 'git_provider', v_job.git_provider,
    'target_repository_id', v_job.target_repository_id, 'repository', v_repo.repository,
    'result_sha', v_job.result_sha, 'check_run_id', v_check_run_id,
    'triggered_by_user_id', v_job.triggered_by_user_id, 'triggered_by_profile_id', v_job.triggered_by_profile_id
  );
END;
$$;

-- The provider accepted the dispatch. Only from reserved: the run may already have been claimed, or be done.
CREATE OR REPLACE FUNCTION public.seed_mark_grading_dispatched(p_seed_job_id bigint, p_generation integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.repository_seed_jobs
  SET submission_dispatch_status = 'dispatched', dispatched_at = now(), updated_at = now()
  WHERE id = p_seed_job_id AND dispatch_generation = p_generation AND submission_dispatch_status = 'reserved';
  RETURN FOUND;
END;
$$;

-- The dispatch failed, or nobody knows whether it did. The second only from reserved, or while a push-direct request is
-- ingesting: the worker lost its answer. That request may still finish, because the generation stays.
-- p_only_if_unclaimed_submission is for a request that was rejected before it had a submission, or has withdrawn it:
-- another delivery of the same run may have one by now, and then the outcome is that one's to record. create_submission_with_ingestion_lease
-- holds the same job while it writes the submission and its lease, so it comes either before this check or after the
-- dispatch has failed, when it is refused. A lease that was released or has expired doesn't count.
CREATE OR REPLACE FUNCTION public.seed_mark_grading_dispatch_outcome(
  p_seed_job_id bigint, p_generation integer, p_status text, p_error text DEFAULT NULL,
  p_only_if_unclaimed_submission boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('dispatch_uncertain', 'failed') THEN
    RAISE EXCEPTION 'A dispatch outcome is dispatch_uncertain or failed, not %', coalesce(p_status, 'NULL')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_only_if_unclaimed_submission THEN
    PERFORM 1 FROM public.repository_seed_jobs
    WHERE id = p_seed_job_id AND dispatch_generation = p_generation FOR UPDATE;
    IF NOT FOUND OR public._seed_job_is_ingesting(p_seed_job_id) THEN
      RETURN false;
    END IF;
  END IF;
  UPDATE public.repository_seed_jobs
  SET submission_dispatch_status = p_status, submission_dispatch_error = p_error, updated_at = now()
  WHERE id = p_seed_job_id AND dispatch_generation = p_generation
    AND (submission_dispatch_status = 'reserved'
         OR (submission_dispatch_status = 'ingesting' AND push_direct_claim_token IS NOT NULL)
         OR (p_status = 'failed' AND submission_dispatch_status IN ('dispatched', 'dispatch_uncertain', 'ingesting')));
  RETURN FOUND;
END;
$$;

-- A grading run says it is the one that was dispatched. The first run to ask gets it. The same run and attempt may
-- ask again: while it is ingesting it goes on, and once it has completed it gets its submission back, because the
-- response that said so may have been lost. A failed dispatch stays failed until a new one is reserved, so a caller
-- records a failure only when the same run must not try again.
CREATE OR REPLACE FUNCTION public.seed_claim_dispatch_run(
  p_seed_job_id bigint, p_generation integer, p_repository_id bigint, p_sha text, p_run_id bigint, p_run_attempt integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_same_run boolean;
BEGIN
  IF p_run_id IS NULL OR p_run_attempt IS NULL THEN
    RAISE EXCEPTION 'A run id and attempt are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'job_not_found');
  ELSIF v_job.target_repository_id IS DISTINCT FROM p_repository_id OR v_job.result_sha IS DISTINCT FROM p_sha THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'repository_or_commit_mismatch');
  ELSIF v_job.dispatch_generation IS DISTINCT FROM p_generation THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_generation');
  END IF;

  v_same_run := coalesce(v_job.claimed_run_id = p_run_id AND v_job.claimed_run_attempt = p_run_attempt, false);
  IF v_job.submission_dispatch_status = 'completed' AND v_same_run THEN
    RETURN jsonb_build_object('ok', true, 'already_completed', true, 'submission_id', v_job.resulting_submission_id);
  ELSIF v_job.submission_dispatch_status NOT IN ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_dispatched',
                              'submission_dispatch_status', v_job.submission_dispatch_status);
  ELSIF v_job.submission_dispatch_status = 'ingesting' AND NOT v_same_run THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claimed_by_another_run');
  END IF;
  IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    PERFORM public._finish_seed_dispatch(p_seed_job_id, 'failed', 'target_membership_changed');
    RETURN jsonb_build_object('ok', false, 'reason', 'recipients_changed');
  END IF;

  IF v_job.submission_dispatch_status <> 'ingesting' THEN
    UPDATE public.repository_seed_jobs
    SET claimed_run_id = p_run_id, claimed_run_attempt = p_run_attempt, submission_dispatch_status = 'ingesting',
        submission_dispatch_error = NULL, updated_at = now()
    WHERE id = p_seed_job_id;
  END IF;
  RETURN jsonb_build_object(
    'ok', true, 'already_completed', false, 'seed_job_id', p_seed_job_id, 'dispatch_generation', p_generation,
    'triggered_by_user_id', v_job.triggered_by_user_id, 'triggered_by_profile_id', v_job.triggered_by_profile_id
  );
END;
$$;

-- The same for an assignment without an autograder, where a request of Pawtograder's own ingests the files. It claims the
-- job under a token it made up, before it removes or inserts any submission, and names the token in every later call. The
-- token stays the generation's: a second request never gets it.
CREATE OR REPLACE FUNCTION public.seed_claim_push_direct_ingestion(p_seed_job_id bigint, p_generation integer, p_claim_token uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  IF p_claim_token IS NULL THEN
    RAISE EXCEPTION 'A claim token is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'job_not_found');
  ELSIF v_job.dispatch_generation IS DISTINCT FROM p_generation THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_generation');
  ELSIF v_job.submission_dispatch_status NOT IN ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_dispatched',
                              'submission_dispatch_status', v_job.submission_dispatch_status);
  ELSIF v_job.claimed_run_id IS NOT NULL OR v_job.push_direct_claim_token <> p_claim_token THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claimed_by_another_request');
  END IF;
  IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    PERFORM public._finish_seed_dispatch(p_seed_job_id, 'failed', 'target_membership_changed');
    RETURN jsonb_build_object('ok', false, 'reason', 'recipients_changed');
  END IF;
  UPDATE public.repository_seed_jobs
  SET submission_dispatch_status = 'ingesting', push_direct_claim_token = p_claim_token,
      push_direct_claimed_at = coalesce(push_direct_claimed_at, clock_timestamp()), submission_dispatch_error = NULL,
      updated_at = now()
  WHERE id = p_seed_job_id;
  RETURN jsonb_build_object('ok', true, 'seed_job_id', p_seed_job_id, 'dispatch_generation', p_generation);
END;
$$;

-- The provider reports that a run ended without a submission. A run that got as far as claiming reports for itself.
CREATE OR REPLACE FUNCTION public.seed_fail_workflow_run(
  p_seed_job_id bigint, p_generation integer, p_repository_id bigint, p_sha text, p_error text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.repository_seed_jobs
  SET submission_dispatch_status = 'failed', submission_dispatch_error = p_error, updated_at = now()
  WHERE id = p_seed_job_id AND dispatch_generation = p_generation
    AND target_repository_id = p_repository_id AND result_sha = p_sha
    AND submission_dispatch_status IN ('reserved', 'dispatched', 'dispatch_uncertain');
  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. Finishing a seed submission
-- ---------------------------------------------------------------------------------------------
-- complete_submission_ingestion_lease for a seed submission. That one returns only whether the lease was the
-- caller's; this one also says whether the submission became active, and records it on the job.
-- lease_completed = false changes nothing. Otherwise the ingestion is over, and the submission is active unless the
-- membership changed, the target has submitted since the seed was ordered, or someone chose another submission.
CREATE OR REPLACE FUNCTION public.complete_seed_submission_ingestion_lease(
  p_submission_id bigint, p_lease_token uuid, p_seed_job_id bigint, p_generation integer, p_run_id bigint, p_run_attempt integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_sub public.submissions%ROWTYPE;
  v_token uuid;
  v_reason text;
  v_yielded_to_id bigint;
  -- The run did what it was asked, though its submission did not become active.
  v_dispatch_status text := 'completed';
BEGIN
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'job_not_found');
  END IF;
  -- Before the submitter's locks, because someone else's submission may be a staged preview (see LOCK ORDER). Its
  -- seed_job_id does not change while the job is locked.
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'submission_not_found');
  ELSIF v_sub.seed_job_id IS DISTINCT FROM p_seed_job_id THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'submission_mismatch');
  END IF;
  PERFORM public._lock_seed_submitter(v_job.assignment_id, v_job.target_group_id, v_job.target_profile_id);
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'submission_not_found');
  END IF;
  SELECT l.lease_token INTO v_token
  FROM public.submission_ingestion_leases l WHERE l.submission_id = p_submission_id FOR UPDATE;

  IF v_job.dispatch_generation IS DISTINCT FROM p_generation
     OR v_job.claimed_run_id IS DISTINCT FROM p_run_id OR v_job.claimed_run_attempt IS DISTINCT FROM p_run_attempt THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'stale_run');
  -- run_number holds the provider's run id. Each generation can leave a submission of the same job and commit, so the
  -- submission must be the claimed run's own, and the job must not name another one already.
  ELSIF v_sub.seed_job_id IS DISTINCT FROM p_seed_job_id
        OR v_sub.run_number IS DISTINCT FROM p_run_id OR v_sub.run_attempt IS DISTINCT FROM p_run_attempt
        OR v_job.resulting_submission_id <> p_submission_id
        OR NOT public._submission_matches_seed_job(p_submission_id, p_seed_job_id) THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'submission_mismatch');
  ELSIF v_token IS NULL AND v_job.submission_dispatch_status = 'completed' AND v_job.resulting_submission_id = p_submission_id THEN
    -- The same attempt again: the answer it had.
    RETURN jsonb_build_object('lease_completed', true, 'activated', v_job.submission_dispatch_error IS NULL,
                              'reason', coalesce(v_job.submission_dispatch_error, 'activated'), 'replayed', true);
  ELSIF v_token IS NULL OR v_token IS DISTINCT FROM p_lease_token THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'lease_lost');
  ELSIF v_job.submission_dispatch_status <> 'ingesting' THEN
    RETURN jsonb_build_object('lease_completed', false, 'activated', false, 'reason', 'not_ingesting');
  END IF;

  DELETE FROM public.submission_ingestion_leases WHERE submission_id = p_submission_id;

  IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    v_reason := 'recipients_changed';
    v_dispatch_status := 'failed';
  ELSIF v_sub.is_not_graded OR v_sub.is_staged THEN
    v_reason := 'not_gradable';
    v_dispatch_status := 'failed';
  ELSIF public._seed_submission_permanently_superseded(p_submission_id, p_seed_job_id) THEN
    v_reason := 'superseded_by_newer_submission';
  ELSIF NOT v_sub.activate_on_ingestion_complete AND NOT v_sub.is_active THEN
    -- submission_set_active / apply_deadline_regrade clears it: a choice made by hand wins over a run still in flight.
    v_reason := 'superseded_by_manual_choice';
  ELSIF NOT v_sub.is_active AND public._seed_target_chose_since(p_seed_job_id) THEN
    -- The same before the run inserted its submission.
    v_reason := 'superseded_by_newer_submission';
  ELSE
    v_yielded_to_id := public._seed_blocking_pending_submission_id(p_submission_id, p_seed_job_id);
    IF v_yielded_to_id IS NOT NULL THEN
      v_reason := 'superseded_by_newer_submission';
    END IF;
  END IF;

  IF v_reason IS NULL THEN
    PERFORM public._activate_seed_submission(p_submission_id, p_seed_job_id);
  ELSE
    UPDATE public.submissions
    SET is_active = false, ingestion_pending = false, ingestion_leased_at = NULL, activate_on_ingestion_complete = false
    WHERE id = p_submission_id;
  END IF;
  PERFORM public._finish_seed_dispatch(
    p_seed_job_id, v_dispatch_status,
    CASE WHEN v_reason = 'recipients_changed' THEN 'target_membership_changed' ELSE v_reason END,
    CASE WHEN v_dispatch_status = 'completed' THEN p_submission_id END
  );
  IF v_dispatch_status = 'completed' AND v_yielded_to_id IS NOT NULL THEN
    UPDATE public.repository_seed_jobs
    SET yielded_to_pending_submission_id = v_yielded_to_id, updated_at = now()
    WHERE id = p_seed_job_id;
  END IF;
  RETURN jsonb_build_object('lease_completed', true, 'activated', v_reason IS NULL, 'reason', coalesce(v_reason, 'activated'));
END;
$$;

-- The same for an assignment without an autograder. Takes the submission that the claimed request made with
-- create_push_direct_submission_row, or one the commit already had from a push. An Actions submission of the same commit
-- is refused (see createPushDirectSubmission in PushDirectSubmission.ts). The files must be written. The request's own
-- submission is still ingestion_pending, which only this clears, so nothing else can choose it before.
-- p_expected_promotion_version: a force push can activate a submission older than the seed. student_promoted_at shows
-- one that came after the seed was ordered. For any other the caller reads
-- push_direct_student_promotion_version(p_submission_id), then checks that the branch head is still the seed's commit, then
-- calls this. A version that has grown since means that the target chose another commit, or pushed back to the one that is
-- active, and wins. NULL skips this check.
-- p_claim_token: the request's claim. NULL only for a job that nobody claimed.
-- ok = false: nothing was activated, and only a changed membership was recorded.
CREATE OR REPLACE FUNCTION public.activate_seed_push_direct_submission(
  p_seed_job_id bigint, p_generation integer, p_submission_id bigint, p_expected_promotion_version bigint DEFAULT NULL,
  p_claim_token uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_sub public.submissions%ROWTYPE;
  v_reason text;
  v_yielded_to_id bigint;
BEGIN
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  -- Unlocked. Only to refuse a staged preview before the submitter's locks (see LOCK ORDER); is_staged only ever goes
  -- from true to false.
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id;
  IF v_job.id IS NULL THEN
    v_reason := 'job_not_found';
  ELSIF v_job.dispatch_generation IS DISTINCT FROM p_generation THEN
    v_reason := 'stale_generation';
  ELSIF v_job.submission_dispatch_status = 'completed' AND v_job.resulting_submission_id = p_submission_id THEN
    -- The same call again: the answer it had.
    RETURN jsonb_build_object('ok', true, 'activated', v_job.submission_dispatch_error IS NULL, 'replayed', true,
                              'reason', coalesce(v_job.submission_dispatch_error, 'activated'), 'submission_id', p_submission_id);
  ELSIF v_job.submission_dispatch_status NOT IN ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting') THEN
    v_reason := 'not_dispatched';
  ELSIF v_job.push_direct_claim_token IS DISTINCT FROM p_claim_token THEN
    v_reason := 'claim_lost';
  ELSIF v_sub.id IS NULL THEN
    v_reason := 'submission_not_found';
  ELSIF v_sub.is_staged THEN
    v_reason := 'not_gradable';
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'activated', false, 'reason', v_reason, 'submission_id', p_submission_id);
  END IF;

  PERFORM public._lock_seed_submitter(v_job.assignment_id, v_job.target_group_id, v_job.target_profile_id);
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    v_reason := 'submission_not_found';
  -- After the waits above.
  ELSIF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    PERFORM public._finish_seed_dispatch(p_seed_job_id, 'failed', 'target_membership_changed');
    v_reason := 'recipients_changed';
  ELSIF v_job.resulting_submission_id <> p_submission_id
        OR NOT public._submission_matches_seed_job(p_submission_id, p_seed_job_id) THEN
    v_reason := 'submission_mismatch';
  ELSIF v_sub.submitted_via IS DISTINCT FROM 'git' OR v_sub.run_number IS DISTINCT FROM 0
        OR v_sub.run_attempt IS DISTINCT FROM 0 THEN
    v_reason := 'not_push_direct';
  ELSIF v_sub.is_staged OR v_sub.is_not_graded THEN
    v_reason := 'not_gradable';
  -- A pending one of this job is the caller's own: whoever claims a job first removes what earlier requests left.
  ELSIF v_sub.ingestion_pending AND (p_claim_token IS NULL OR v_sub.seed_job_id IS DISTINCT FROM p_seed_job_id) THEN
    v_reason := 'ingestion_pending';
  -- A rejected push is kept, without files, to show its student the error.
  ELSIF NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = p_submission_id)
        OR EXISTS (SELECT 1 FROM public.workflow_run_error wre WHERE wre.submission_id = p_submission_id) THEN
    v_reason := 'rejected_or_empty';
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'activated', false, 'reason', v_reason, 'submission_id', p_submission_id);
  END IF;

  IF public._seed_submission_permanently_superseded(p_submission_id, p_seed_job_id)
     -- A promotion that chose this very submission is no reason to leave it.
     OR (NOT v_sub.is_active
         AND (public._seed_target_chose_since(p_seed_job_id)
              OR public.push_direct_student_promotion_version(p_submission_id) > p_expected_promotion_version)) THEN
    v_reason := 'superseded_by_newer_submission';
    -- Finished all the same: the student can choose it by hand.
    UPDATE public.submissions
    SET ingestion_pending = false, activate_on_ingestion_complete = false
    WHERE id = p_submission_id AND ingestion_pending;
  ELSE
    v_yielded_to_id := public._seed_blocking_pending_submission_id(p_submission_id, p_seed_job_id);
    IF v_yielded_to_id IS NOT NULL THEN
      v_reason := 'superseded_by_newer_submission';
      UPDATE public.submissions
      SET ingestion_pending = false, activate_on_ingestion_complete = false
      WHERE id = p_submission_id AND ingestion_pending;
    ELSIF NOT v_sub.is_active THEN
      PERFORM public._activate_seed_submission(p_submission_id, p_seed_job_id);
    END IF;
  END IF;
  PERFORM public._finish_seed_dispatch(p_seed_job_id, 'completed', v_reason, p_submission_id);
  IF v_yielded_to_id IS NOT NULL THEN
    UPDATE public.repository_seed_jobs
    SET yielded_to_pending_submission_id = v_yielded_to_id, updated_at = now()
    WHERE id = p_seed_job_id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'activated', v_reason IS NULL, 'reason', coalesce(v_reason, 'activated'),
                            'submission_id', p_submission_id);
END;
$$;

-- Deletes a submission that a push-direct request of a seed didn't finish, and records p_error on the job when there is
-- one. In one transaction, because the commit can have only one such row: a request that checked first and deleted later
-- could delete the one that a retry has just made.
-- Only a row that is still pending, inactive and the job's, and only for the request that has the job's claim, or once
-- no request has one that can still finish: seed_repair_sweep and an instructor's retry both take it away.
-- Its Storage objects go through pending_storage_deletions.
CREATE OR REPLACE FUNCTION public.cleanup_failed_seed_push_direct_submission(
  p_seed_job_id bigint, p_generation integer, p_claim_token uuid, p_submission_id bigint, p_error text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_sub public.submissions%ROWTYPE;
  v_owner boolean;
  v_live boolean;
  v_reason text;
  v_token uuid := gen_random_uuid();
BEGIN
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('deleted', false, 'recorded', false, 'reason', 'job_not_found');
  END IF;
  v_live := v_job.submission_dispatch_status IN ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting');
  v_owner := coalesce(v_job.dispatch_generation = p_generation AND v_job.push_direct_claim_token = p_claim_token, false);
  -- Unlocked, to refuse a staged preview before the submitter's locks (see LOCK ORDER).
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id;
  IF NOT v_owner AND v_live AND v_job.push_direct_claim_token IS NOT NULL THEN
    v_reason := 'claim_lost';
  ELSIF v_sub.id IS NULL THEN
    v_reason := 'submission_not_found';
  ELSIF v_sub.seed_job_id IS DISTINCT FROM p_seed_job_id OR v_sub.is_staged OR v_sub.submitted_via IS DISTINCT FROM 'git'
        OR v_sub.run_number IS DISTINCT FROM 0 OR v_sub.run_attempt IS DISTINCT FROM 0 THEN
    v_reason := 'submission_mismatch';
  ELSE
    PERFORM public._lock_seed_submitter(v_job.assignment_id, v_job.target_group_id, v_job.target_profile_id);
    SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id FOR UPDATE;
    IF NOT FOUND THEN
      v_reason := 'submission_not_found';
    ELSIF v_sub.is_active OR NOT v_sub.ingestion_pending THEN
      v_reason := 'submission_finished';
    ELSE
      -- That function deletes for the holder of the row's lease. A push-direct row has none, so it gets one here.
      INSERT INTO public.submission_ingestion_leases (submission_id, lease_token) VALUES (p_submission_id, v_token);
      PERFORM public.delete_rejected_submission_with_lease(p_submission_id, v_token);
    END IF;
  END IF;
  IF v_owner AND v_live AND p_error IS NOT NULL THEN
    PERFORM public._finish_seed_dispatch(p_seed_job_id, 'failed', p_error);
  END IF;
  RETURN jsonb_build_object('deleted', v_reason IS NULL, 'recorded', v_owner AND v_live AND p_error IS NOT NULL,
                            'reason', coalesce(v_reason, 'deleted'));
END;
$$;

-- Removes the submission that the seed's commit already has from an ordinary push, when that one can't be graded: a
-- delivery that stopped halfway more than 10 minutes ago, or a rejection for a reason that doesn't apply to staff. In one
-- transaction with the checks, so a request that lost the job, or whose recipients changed, removes nothing.
-- Never an active submission: that is what the target is graded on now.
-- When the target has no active submission, the one that the rejected push displaced becomes active again, or else its
-- newest one that can be graded, as reactivatePreviousSubmission in PushDirectSubmission.ts chooses it.
-- ok = false: nothing was changed. The caller records a changed membership on the job.
-- storage_keys: what the caller may remove once this has committed. They are in pending_storage_deletions too, so a caller
-- that dies leaves nothing behind.
CREATE OR REPLACE FUNCTION public.seed_retire_stale_push_direct_submission(
  p_seed_job_id bigint, p_generation integer, p_claim_token uuid, p_submission_id bigint
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_sub public.submissions%ROWTYPE;
  v_rejection_types constant text[] :=
    ARRAY['file_too_large', 'submission_too_large', 'empty_submission', 'after_due_date', 'finalized_early'];
  v_rejection text;
  v_displaced_id bigint;
  v_previous_id bigint;
  v_restored_id bigint;
  v_storage_keys text[];
  v_token uuid := gen_random_uuid();
  v_reason text;
BEGIN
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  -- Unlocked, to refuse a staged preview before the submitter's locks (see LOCK ORDER).
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id;
  IF v_job.id IS NULL THEN
    v_reason := 'job_not_found';
  ELSIF v_job.dispatch_generation IS DISTINCT FROM p_generation THEN
    v_reason := 'stale_generation';
  ELSIF v_job.submission_dispatch_status NOT IN ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting') THEN
    v_reason := 'not_dispatched';
  -- After 10 minutes an instructor may give the job to another request (_seed_job_is_ingesting).
  ELSIF p_claim_token IS NULL OR v_job.push_direct_claim_token IS DISTINCT FROM p_claim_token
        OR v_job.push_direct_claimed_at <= clock_timestamp() - interval '10 minutes' THEN
    v_reason := 'claim_lost';
  ELSIF v_sub.id IS NULL THEN
    v_reason := 'submission_not_found';
  ELSIF v_sub.is_staged OR v_sub.is_not_graded OR v_sub.seed_job_id IS NOT NULL OR v_sub.submitted_via IS DISTINCT FROM 'git'
        OR v_sub.run_number IS DISTINCT FROM 0 OR v_sub.run_attempt IS DISTINCT FROM 0
        OR NOT public._submission_matches_seed_job(p_submission_id, p_seed_job_id) THEN
    v_reason := 'submission_mismatch';
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', v_reason);
  END IF;

  PERFORM public._lock_seed_submitter(v_job.assignment_id, v_job.target_group_id, v_job.target_profile_id);
  SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'submission_not_found');
  -- After the waits above.
  ELSIF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'recipients_changed');
  ELSIF v_sub.is_active THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'submission_active');
  END IF;

  SELECT wre.data->>'error_type' INTO v_rejection
  FROM public.workflow_run_error wre
  WHERE wre.submission_id = p_submission_id AND wre.data->>'error_type' = ANY (v_rejection_types)
  ORDER BY wre.created_at LIMIT 1;
  IF v_sub.ingestion_pending THEN
    -- INGESTION_STALE_MS in PushDirectSubmission.ts, from the last time that somebody worked on it.
    IF greatest(v_sub.created_at, v_sub.ingestion_claimed_at, v_sub.ingestion_leased_at) > clock_timestamp() - interval '10 minutes'
       OR EXISTS (SELECT 1 FROM public.submission_ingestion_leases l WHERE l.submission_id = p_submission_id) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'ingestion_in_progress');
    END IF;
  ELSIF v_rejection IS NULL OR v_rejection NOT IN ('empty_submission', 'after_due_date', 'finalized_early') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'submission_finished');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.submissions s
    WHERE s.assignment_id = v_sub.assignment_id AND s.is_active
      AND ((v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
           OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id))
  ) THEN
    SELECT (wre.data->>'displaced_submission_id')::bigint INTO v_displaced_id
    FROM public.workflow_run_error wre
    WHERE wre.submission_id = p_submission_id AND jsonb_typeof(wre.data->'displaced_submission_id') = 'number'
    ORDER BY wre.created_at LIMIT 1;
    SELECT s.id INTO v_previous_id
    FROM public.submissions s
    WHERE s.assignment_id = v_sub.assignment_id
      AND ((v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
           OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id))
      AND s.id <> p_submission_id
      AND NOT s.is_staged AND NOT s.is_not_graded AND NOT s.ingestion_pending
      AND NOT EXISTS (SELECT 1 FROM public.workflow_run_error wre
                      WHERE wre.submission_id = s.id AND wre.data->>'error_type' = ANY (v_rejection_types))
    ORDER BY (s.id = v_displaced_id) DESC NULLS LAST, s.ordinal DESC, s.id DESC
    LIMIT 1;
  END IF;

  -- Read before the delete, which moves them to pending_storage_deletions.
  v_storage_keys := ARRAY(
    SELECT sf.storage_key FROM public.submission_files sf
    WHERE sf.submission_id = p_submission_id AND sf.is_binary AND length(sf.storage_key) > 0
  );
  BEGIN
    IF v_previous_id IS NOT NULL AND public.submission_promote_to_active(v_previous_id, v_previous_id) = 'promoted' THEN
      v_restored_id := v_previous_id;
    END IF;
    -- As in cleanup_failed_seed_push_direct_submission.
    INSERT INTO public.submission_ingestion_leases (submission_id, lease_token) VALUES (p_submission_id, v_token);
    PERFORM public.delete_rejected_submission_with_lease(p_submission_id, v_token);
  EXCEPTION WHEN check_violation THEN
    -- Somebody graded it. The block's rollback takes the restored submission back, too.
    RETURN jsonb_build_object('ok', false, 'reason', 'submission_graded');
  END;
  RETURN jsonb_build_object('ok', true, 'reason', 'retired', 'restored_submission_id', v_restored_id,
                            'storage_keys', to_jsonb(v_storage_keys));
END;
$$;

-- record_missing_required_files_rejection: from 20261226110000_submission_ingestion_leases.sql. A seed submission is
-- kept with its error too, but it replaces nothing: the dispatch fails with the error, and the target keeps the
-- submission it had.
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
  v_sub public.submissions%ROWTYPE;
  v_job public.repository_seed_jobs%ROWTYPE;
  v_seed_job_id bigint;
  v_completed boolean;
BEGIN
  -- Set when the submission is created, and cleared only when the job is deleted.
  SELECT s.seed_job_id INTO v_seed_job_id FROM public.submissions s WHERE s.id = p_submission_id;
  IF v_seed_job_id IS NULL THEN
    v_completed := public.complete_submission_ingestion_lease(p_submission_id, p_lease_token, true);
  ELSE
    v_job := public._lock_seed_job_for_dispatch(v_seed_job_id);
    PERFORM public._lock_seed_submitter(v_job.assignment_id, v_job.target_group_id, v_job.target_profile_id);
    SELECT * INTO v_sub FROM public.submissions s WHERE s.id = p_submission_id FOR UPDATE;
    PERFORM 1 FROM public.submission_ingestion_leases l
    WHERE l.submission_id = p_submission_id AND l.lease_token = p_lease_token FOR UPDATE;
    -- A new dispatch generation clears the claimed run, so a run of an older one does not match.
    v_completed := FOUND AND v_sub.seed_job_id = v_job.id
      AND v_job.submission_dispatch_status = 'ingesting'
      AND v_job.claimed_run_id IS NOT DISTINCT FROM v_sub.run_number
      AND v_job.claimed_run_attempt IS NOT DISTINCT FROM v_sub.run_attempt;
    IF v_completed THEN
      DELETE FROM public.submission_ingestion_leases WHERE submission_id = p_submission_id;
      UPDATE public.submissions
      SET is_active = false, ingestion_pending = false, ingestion_leased_at = NULL, activate_on_ingestion_complete = false
      WHERE id = p_submission_id;
      PERFORM public._finish_seed_dispatch(v_job.id, 'failed', p_error_message);
    END IF;
  END IF;
  IF v_completed IS NOT TRUE THEN
    IF NOT EXISTS (SELECT 1 FROM public.submissions s WHERE s.id = p_submission_id) THEN
      RAISE EXCEPTION 'Submission % not found', p_submission_id;
    END IF;
    RAISE EXCEPTION 'Lost the ingestion lease before recording the missing-files rejection for submission %', p_submission_id
      USING ERRCODE = 'lock_not_available';
  END IF;

  INSERT INTO public.grader_results (
    submission_id, errors, score, ret_code, lint_output, lint_output_format, lint_passed, class_id, profile_id,
    assignment_group_id
  )
  SELECT s.id, jsonb_build_object('error', p_error_message), 0, 101, '', 'text', false, s.class_id, s.profile_id,
         s.assignment_group_id
  FROM public.submissions s
  WHERE s.id = p_submission_id;
END;
$$;
REVOKE ALL ON FUNCTION public.record_missing_required_files_rejection(bigint, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_missing_required_files_rejection(bigint, uuid, text) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 6. The pull request of a seed into a protected branch
-- ---------------------------------------------------------------------------------------------
-- Records that a seed's pull request was closed. p_tree_matches: the merge commit has exactly the planned tree.
-- Only such a merge, with the recipients unchanged, completes the job and queues its grading. With seeding turned off
-- the merge is recorded, and seed_repair_sweep queues the grading once seeding is on.
-- The caller has checked that the pull request is the seed's (ADR 1, section 4.B.5) and, when
-- should_enqueue_handout_sync is true, calls enqueue_post_seed_handout_sync afterwards. A repeated call for a completed
-- job says again whether the sync is still wanted, because the caller may have died before it asked for it.
-- p_base_branch: the branch that the merge is on. It must be the one that the seed was planned for.
-- p_keep_repository_metadata: a handout sync has moved the repository on since the merge, so what it recorded stays.
-- p_lease_owner_token: the caller's lease on the repository. Completing the job writes the repository's sync
-- metadata, so it needs that lease to be live, or without a token that nobody has one. Otherwise nothing changes, and
-- the reason is lease_not_held: the caller tries again.
-- complete_submission_ingestion_lease: from 20261231130200_assignment_group_archival_and_lineage.sql.
-- Also lets a newer pending push whose lease temporarily expired (causing seed_repair_sweep to activate
-- an earlier yielded seed as fallback and record yielded_seed_fallback_job_id) replace that fallback seed
-- once ingestion succeeds, while still respecting any newer push, newer seed, or later manual choice.
CREATE OR REPLACE FUNCTION public.complete_submission_ingestion_lease(
  p_submission_id bigint,
  p_lease_token uuid,
  p_activate_if_latest boolean DEFAULT true
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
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
  SELECT s.assignment_id, s.profile_id, s.assignment_group_id, s.is_not_graded, s.is_staged,
         s.staff_triggered
  INTO v_sub
  FROM public.submissions s
  WHERE s.id = p_submission_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- An archived group keeps the active submission it had. The ingestion still completes and its lease goes.
  -- The group is locked before the promote lock and the counter, as in submission_set_active.
  v_may_activate := NOT public._lock_submission_group_is_archived_internal(p_submission_id)
    AND COALESCE(p_activate_if_latest, false)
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

    -- An early finalization in force keeps the submission the student finalized: a run or PR
    -- version created before it completes here but does not take over. finalize_submission_early
    -- writes the finalization under this promote lock and counter.
    IF NOT COALESCE(v_sub.staff_triggered, false)
       AND public._active_early_finalization_at(
             v_sub.assignment_id,
             CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id END,
             v_sub.assignment_group_id
           ) IS NOT NULL THEN
      v_may_activate := false;
    END IF;
  END IF;

  SELECT s.id, s.assignment_id, s.profile_id, s.assignment_group_id, s.is_active, s.is_not_graded,
         s.is_staged, s.ordinal, s.activate_on_ingestion_complete, s.yielded_seed_fallback_job_id,
         s.created_at, s.submitted_via, s.repository, s.pr_number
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
     AND (
       COALESCE(v_sub.activate_on_ingestion_complete, false)
       OR (
         v_sub.yielded_seed_fallback_job_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
           FROM public.push_direct_promotion_versions pv
           WHERE pv.assignment_id = v_sub.assignment_id
             AND pv.submitter = v_submitter
             AND pv.student_promoted_at > v_sub.created_at
         )
       )
     )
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
      -- A fallback seed submission ordered strictly before this push was created also does not block
      -- this push when it recovers via yielded_seed_fallback_job_id.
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
          AND NOT (
            v_sub.yielded_seed_fallback_job_id IS NOT NULL
            AND s.seed_job_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM public.repository_seed_jobs j
              WHERE j.id = s.seed_job_id
                AND coalesce(j.seed_ordered_at, j.created_at) < v_sub.created_at
            )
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
      yielded_seed_fallback_job_id = NULL,
      is_active = CASE WHEN v_activated THEN true ELSE is_active END
  WHERE id = p_submission_id;

  -- Once this row is (or stays) the active one, older rows of the same submitter (and, for a PR
  -- row, rows of other PRs) must not activate later and override it.
  IF v_may_activate AND (v_activated OR COALESCE(v_sub.is_active, false)) AND v_pr_link_confirmed THEN
    UPDATE public.submissions s
    SET activate_on_ingestion_complete = false,
        yielded_seed_fallback_job_id = NULL
    WHERE s.assignment_id = v_sub.assignment_id
      AND (
        (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
        OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
      )
      AND s.id <> p_submission_id
      AND (s.activate_on_ingestion_complete = true OR s.yielded_seed_fallback_job_id IS NOT NULL)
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

-- _submission_review_unready_reason: from 20261231130200_assignment_group_archival_and_lineage.sql.
-- Also treats a live pending replacement push carrying yielded_seed_fallback_job_id (that is still
-- eligible to replace the active fallback seed when ingestion completes) as 'replacement_syncing',
-- matching complete_submission_ingestion_lease and list_live_deferred_replacement_submissions.
CREATE OR REPLACE FUNCTION public._submission_review_unready_reason(p_submission_id bigint)
 RETURNS text
 LANGUAGE sql
 STABLE COST 10000
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN EXISTS (
           SELECT 1 FROM public.assignment_groups ag
           WHERE ag.id = s.assignment_group_id AND ag.archived_at IS NOT NULL
         )
      THEN 'group_archived'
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
             AND (
               r.activate_on_ingestion_complete
               OR (
                 r.yielded_seed_fallback_job_id IS NOT NULL
                 AND NOT COALESCE(r.is_not_graded, false)
                 AND NOT COALESCE(r.is_staged, false)
                 AND (
                   COALESCE(r.staff_triggered, false)
                   OR public._active_early_finalization_at(
                     r.assignment_id,
                     CASE WHEN r.assignment_group_id IS NULL THEN r.profile_id END,
                     r.assignment_group_id
                   ) IS NULL
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM public.push_direct_promotion_versions pv
                   WHERE pv.assignment_id = r.assignment_id
                     AND pv.submitter = coalesce('g' || r.assignment_group_id::text, 'p' || r.profile_id::text)
                     AND pv.student_promoted_at > r.created_at
                 )
                 AND (
                   COALESCE(s.ordinal, 0) < COALESCE(r.ordinal, 0)
                   OR (COALESCE(s.ordinal, 0) = COALESCE(r.ordinal, 0) AND s.id < r.id)
                   OR (
                     s.seed_job_id IS NOT NULL
                     AND EXISTS (
                       SELECT 1
                       FROM public.repository_seed_jobs j
                       WHERE j.id = s.seed_job_id
                         AND coalesce(j.seed_ordered_at, j.created_at) < r.created_at
                     )
                   )
                 )
               )
             )
             AND (
                   (s.assignment_group_id IS NOT NULL AND r.assignment_group_id = s.assignment_group_id)
                OR (s.assignment_group_id IS NULL AND r.assignment_group_id IS NULL AND r.profile_id = s.profile_id)
             )
         )
      THEN 'replacement_syncing'
  END
  FROM public.submissions s
  WHERE s.id = p_submission_id;
$function$;
REVOKE ALL ON FUNCTION public._submission_review_unready_reason(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._submission_review_unready_reason(bigint) TO service_role;

-- list_live_deferred_replacement_submissions: from 20261226110000_submission_ingestion_leases.sql.
-- Also includes live pending replacement pushes carrying yielded_seed_fallback_job_id that remain
-- eligible to replace their submitter's active fallback seed upon completion.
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
    AND (
      s.activate_on_ingestion_complete = true
      OR (
        s.yielded_seed_fallback_job_id IS NOT NULL
        AND NOT COALESCE(s.is_not_graded, false)
        AND NOT COALESCE(s.is_staged, false)
        AND (
          COALESCE(s.staff_triggered, false)
          OR public._active_early_finalization_at(
            s.assignment_id,
            CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END,
            s.assignment_group_id
          ) IS NULL
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.push_direct_promotion_versions pv
          WHERE pv.assignment_id = s.assignment_id
            AND pv.submitter = coalesce('g' || s.assignment_group_id::text, 'p' || s.profile_id::text)
            AND pv.student_promoted_at > s.created_at
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.submissions a
          WHERE a.assignment_id = s.assignment_id
            AND a.id <> s.id
            AND a.is_active = true
            AND (
                  (s.assignment_group_id IS NOT NULL AND a.assignment_group_id = s.assignment_group_id)
               OR (s.assignment_group_id IS NULL AND a.assignment_group_id IS NULL AND a.profile_id = s.profile_id)
            )
            AND (
              COALESCE(a.ordinal, 0) > COALESCE(s.ordinal, 0)
              OR (COALESCE(a.ordinal, 0) = COALESCE(s.ordinal, 0) AND a.id > s.id)
            )
            AND NOT (
              a.seed_job_id IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM public.repository_seed_jobs j
                WHERE j.id = a.seed_job_id
                  AND coalesce(j.seed_ordered_at, j.created_at) < s.created_at
              )
            )
        )
      )
    )
  ORDER BY s.id ASC;
END;
$$;
REVOKE ALL ON FUNCTION public.list_live_deferred_replacement_submissions(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_live_deferred_replacement_submissions(bigint) TO authenticated, service_role;

CREATE FUNCTION public.reconcile_seed_pull_request_closed(
  p_seed_job_id bigint,
  p_repository_id bigint,
  p_pr_number integer,
  p_merged boolean,
  p_merge_commit_sha text DEFAULT NULL,
  p_tree_matches boolean DEFAULT false,
  p_error text DEFAULT NULL,
  p_lease_owner_token uuid DEFAULT NULL,
  p_base_branch text DEFAULT NULL,
  p_keep_repository_metadata boolean DEFAULT false,
  p_closed_without_merge boolean DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
  v_lease public.repository_git_leases%ROWTYPE;
  v_leased boolean;
  v_desired_handout_sha text;
  v_dispatch_grading boolean;
BEGIN
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id, true);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'job_not_found');
  ELSIF v_job.target_repository_id IS DISTINCT FROM p_repository_id OR v_job.pr_number IS DISTINCT FROM p_pr_number THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'pull_request_mismatch', 'status', v_job.status);
  ELSIF v_job.status = 'completed' THEN
    RETURN jsonb_build_object('ok', true, 'already_reconciled', true, 'status', v_job.status, 'should_enqueue_handout_sync',
      EXISTS (SELECT 1 FROM public.repositories r
              WHERE r.id = p_repository_id AND r.git_provider = 'github' AND r.desired_handout_sha IS NULL));
  ELSIF v_job.status = 'failed' AND v_job.pr_closed_without_merge AND coalesce(p_merged, false) THEN
    -- A closed seed PR that was later reopened and merged still completes and grades once, unless a newer
    -- non-cancelled seed job for the same target has superseded it.
    IF EXISTS (
      SELECT 1 FROM public.repository_seed_jobs o
      WHERE o.assignment_id = v_job.assignment_id
        AND o.id <> v_job.id
        AND o.mode = v_job.mode
        AND (o.target_group_id = v_job.target_group_id
             OR (o.target_group_id IS NULL AND v_job.target_group_id IS NULL AND o.target_profile_id = v_job.target_profile_id))
        AND o.status <> 'cancelled'
        AND public._seed_job_ordered_after(o.id, v_job.id)
    ) THEN
      RETURN jsonb_build_object('ok', true, 'already_reconciled', true, 'status', v_job.status, 'reason', 'superseded_by_newer_seed');
    END IF;
  ELSIF v_job.status = 'failed' AND v_job.pr_closed_without_merge AND NOT coalesce(p_merged, false)
        AND p_closed_without_merge IS FALSE THEN
    -- Reopened after an unmerged close (with missed reopen webhook), then merged off-branch or reset off
    -- the default branch: clear pr_closed_without_merge so the sweep stops retrying and a later commit
    -- return cannot auto-complete this seed.
    UPDATE public.repository_seed_jobs
    SET pr_closed_without_merge = false,
        error = coalesce(p_error, error),
        updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN jsonb_build_object('ok', true, 'status', 'failed');
  ELSIF v_job.status IN ('skipped_unchanged', 'pr_merged_modified', 'failed', 'cancelled') THEN
    RETURN jsonb_build_object('ok', true, 'already_reconciled', true, 'status', v_job.status);
  ELSIF v_job.status <> 'pr_opened' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'pull_request_not_open', 'status', v_job.status);
  END IF;
  IF coalesce(p_merged, false) AND v_job.target_default_branch IS NOT NULL
        AND p_base_branch IS DISTINCT FROM v_job.target_default_branch THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'base_branch_mismatch', 'status', v_job.status);
  END IF;

  IF NOT coalesce(p_merged, false) THEN
    UPDATE public.repository_seed_jobs
    SET status = 'failed',
        pr_closed_without_merge = coalesce(p_closed_without_merge, true),
        error = coalesce(p_error, 'Seed PR closed without merging'),
        completed_at = now(), updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN jsonb_build_object('ok', true, 'status', 'failed');
  END IF;

  IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    UPDATE public.repository_seed_jobs
    SET status = 'cancelled', pr_closed_without_merge = false,
        error = 'Target membership changed before seed PR merged', completed_at = now(), updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN jsonb_build_object('ok', true, 'status', 'cancelled');
  END IF;

  IF coalesce(p_merge_commit_sha, '') = '' THEN
    RAISE EXCEPTION 'A merged pull request needs its merge commit' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF NOT coalesce(p_tree_matches, false) THEN
    UPDATE public.repository_seed_jobs
    SET status = 'pr_merged_modified', pr_closed_without_merge = false, result_sha = p_merge_commit_sha,
        error = coalesce(p_error, 'Seed PR tree differed from planned tree on merge'), completed_at = now(), updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN jsonb_build_object('ok', true, 'status', 'pr_merged_modified', 'should_dispatch_grading', false);
  END IF;

  -- FOR SHARE, and the clock after the wait, as in update_repository_metadata_with_lease. Nobody can take a new
  -- lease before this commits: acquire_repository_git_lease waits for the group or the target lock.
  SELECT * INTO v_lease FROM public.repository_git_leases l WHERE l.repository_id = p_repository_id FOR SHARE;
  v_leased := coalesce(v_lease.leased_until > clock_timestamp(), false);
  -- In parentheses, because PL/pgSQL ends an IF condition at the first THEN outside them.
  IF (CASE WHEN p_lease_owner_token IS NULL THEN v_leased
           ELSE NOT v_leased OR v_lease.owner_token IS DISTINCT FROM p_lease_owner_token END) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'lease_not_held', 'status', v_job.status);
  END IF;

  UPDATE public.repository_seed_jobs
  SET status = 'completed', pr_closed_without_merge = false, result_sha = p_merge_commit_sha,
      seed_ordered_at = coalesce(seed_ordered_at, now()),
      error = NULL, completed_at = now(), updated_at = now()
  WHERE id = p_seed_job_id;

  -- ADR 1, section 4.B.6. NULL in desired_handout_sha is what lets the repository be synced to the current handout.
  IF coalesce(p_keep_repository_metadata, false) THEN
    SELECT r.desired_handout_sha INTO v_desired_handout_sha FROM public.repositories r WHERE r.id = p_repository_id;
  ELSE
    UPDATE public.repositories r
    SET synced_handout_sha = v_job.effective_handout_sha,
        verified_handout_sha = v_job.effective_handout_sha,
        synced_repo_sha = p_merge_commit_sha,
        desired_handout_sha = CASE WHEN v_job.effective_handout_sha = a.latest_template_sha THEN v_job.effective_handout_sha END,
        sync_blocked_at = NULL, sync_block_reason = NULL, sync_data = NULL
    FROM public.assignments a
    WHERE r.id = v_job.target_repository_id AND a.id = v_job.assignment_id
    RETURNING r.desired_handout_sha INTO v_desired_handout_sha;
  END IF;
  -- The caller queues the sync once it has released its lease. If it dies before that, seed_repair_sweep does.
  UPDATE public.repository_seed_jobs
  SET post_seed_handout_sync_pending = (git_provider = 'github' AND v_desired_handout_sha IS NULL)
  WHERE id = p_seed_job_id;

  -- In this transaction, so that the grading is not lost if the caller dies after it.
  v_dispatch_grading := v_job.trigger_submission AND public._group_repo_transitions_enabled();
  IF v_dispatch_grading THEN
    PERFORM public._enqueue_repository_seed_job(p_seed_job_id);
  END IF;
  RETURN jsonb_build_object(
    'ok', true, 'status', 'completed', 'should_dispatch_grading', v_dispatch_grading,
    'should_enqueue_handout_sync', v_job.git_provider = 'github' AND v_desired_handout_sha IS NULL
  );
END;
$$;

-- enqueue_post_seed_handout_sync: from 20261231140000_repository_seeding_and_git_leases.sql. Clears
-- post_seed_handout_sync_pending in the transaction that queues the sync.
CREATE OR REPLACE FUNCTION public.enqueue_post_seed_handout_sync(p_repository_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_engine_setting jsonb;
  v_repo record;
  v_message jsonb;
BEGIN
  -- FOR SHARE and the strict comparisons below: see queue_repository_syncs.
  SELECT s.value INTO v_engine_setting
  FROM public.system_settings s WHERE s.key = 'handout_sync_engine' FOR SHARE;

  SELECT r.id, r.class_id, r.repository, r.synced_handout_sha, r.synced_repo_sha,
         a.template_repo, a.latest_template_sha, a.title, a.repo_mode
  INTO v_repo
  FROM public.repositories r
  JOIN public.assignments a ON a.id = r.assignment_id
  WHERE r.id = p_repository_id
    AND r.git_provider = 'github'
    AND r.is_github_ready
    AND r.desired_handout_sha IS NULL
    AND a.latest_template_sha IS NOT NULL
    AND coalesce(a.template_repo, '') <> ''
    AND a.repo_mode IN ('template_only_staff', 'template_with_student_forks')
    AND NOT EXISTS (SELECT 1 FROM public.assignment_groups ag
                    WHERE ag.id = r.assignment_group_id AND ag.archived_at IS NOT NULL)
  FOR UPDATE OF r;
  IF NOT FOUND THEN
    -- Nothing is left to queue, unless the repository only isn't ready yet.
    UPDATE public.repository_seed_jobs j SET post_seed_handout_sync_pending = false
    WHERE j.target_repository_id = p_repository_id AND j.post_seed_handout_sync_pending
      AND NOT EXISTS (SELECT 1 FROM public.repositories r
                      WHERE r.id = p_repository_id AND NOT r.is_github_ready AND r.desired_handout_sha IS NULL);
    RETURN false;
  END IF;

  UPDATE public.repositories SET desired_handout_sha = v_repo.latest_template_sha WHERE id = v_repo.id;
  UPDATE public.repository_seed_jobs j SET post_seed_handout_sync_pending = false
  WHERE j.target_repository_id = v_repo.id AND j.post_seed_handout_sync_pending;

  -- A waiting sync to the same handout will run after the seed, so it is enough. One a worker has claimed
  -- does not count: it may have finished its git work before the seed. Nor, when the seed left the handout
  -- unknown, does one that starts from a handout: it would sync from a commit the repository no longer has.
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT q.message, q.read_ct, q.vt FROM pgmq.q_async_calls q
      UNION ALL
      SELECT q.message, q.read_ct, q.vt FROM pgmq.q_async_calls_low_priority q
      UNION ALL
      SELECT q.message, q.read_ct, q.vt FROM pgmq.q_handout_sync q
      WHERE q.message->'shadow' IS DISTINCT FROM 'true'::jsonb
    ) m
    WHERE m.message->>'method' = 'sync_repo_to_handout'
      AND m.message->'args'->>'repository_id' = v_repo.id::text
      AND m.message->'args'->>'to_sha' = v_repo.latest_template_sha
      AND (v_repo.synced_handout_sha IS NOT NULL OR coalesce(m.message->'args'->>'from_sha', '') = '')
      AND NOT (m.read_ct > 0 AND m.vt > clock_timestamp())
  ) THEN
    RETURN true;
  END IF;

  v_message := jsonb_build_object(
    'method', 'sync_repo_to_handout',
    'args', jsonb_build_object(
      'repository_id', v_repo.id,
      'repository_full_name', v_repo.repository,
      'template_repo', v_repo.template_repo,
      'from_sha', v_repo.synced_handout_sha,
      'to_sha', v_repo.latest_template_sha,
      'assignment_title', v_repo.title,
      'sync_strategy', CASE WHEN v_repo.repo_mode = 'template_with_student_forks'
                            THEN 'fork_merge_upstream' ELSE 'template_pr' END,
      'upstream_repo_full_name', CASE WHEN v_repo.repo_mode = 'template_with_student_forks'
                                      THEN v_repo.template_repo END
    ),
    'class_id', v_repo.class_id,
    'repo_id', v_repo.id
  );
  IF coalesce(v_engine_setting->'engine' = '"git"'::jsonb, false) THEN
    PERFORM pgmq_public.send('handout_sync', v_message);
  ELSE
    PERFORM pgmq_public.send('async_calls', v_message);
    IF coalesce(v_engine_setting->'engine' = '"rest"'::jsonb AND v_engine_setting->'shadow' = 'true'::jsonb, false) THEN
      BEGIN
        PERFORM pgmq_public.send(
          'handout_sync',
          v_message
            || jsonb_build_object('shadow', true)
            || jsonb_build_object('args', (v_message->'args')
                 || jsonb_build_object('synced_repo_sha', v_repo.synced_repo_sha))
        );
      EXCEPTION WHEN OTHERS THEN
        -- A shadow copy only observes the sync, so losing one does not fail it.
        RAISE WARNING 'enqueue_post_seed_handout_sync: shadow copy for repository % not sent: %', v_repo.id, sqlerrm;
      END;
    END IF;
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_post_seed_handout_sync(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_post_seed_handout_sync(bigint) TO service_role;

-- Saves that a push moved the default branch of p_repository_id off p_before_sha at p_left_at, for each seed that can have
-- its merge there. A force push is saved whatever it left, because it can arrive before the merge is recorded. A job with a
-- pull request number is included whatever its status, as in findSeedMergePush (RepoPush.ts).
-- Keeps the earliest time of each commit. The merge's own push is older than any push off it, and every push back is not
-- older than the first one off it, so a later time would let a push back pass for the merge. Keeps the 20 commits with the
-- latest of these times. The job's own merge or result is never dropped for a newer one.
CREATE OR REPLACE FUNCTION public.record_seed_merge_branch_left(
  p_repository_id bigint, p_before_sha text, p_left_at timestamptz, p_forced boolean DEFAULT false
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.repository_seed_jobs j
  SET pr_merge_left_by_sha = (
    SELECT jsonb_object_agg(k.sha, k.left_at)
    FROM (
      SELECT e.key AS sha, e.value::timestamptz AS left_at
      FROM jsonb_each_text(j.pr_merge_left_by_sha || jsonb_build_object(
        p_before_sha,
        least(coalesce((j.pr_merge_left_by_sha->>p_before_sha)::timestamptz, 'infinity'::timestamptz), p_left_at)
      )) AS e(key, value)
      ORDER BY coalesce(e.key IN (j.pr_merge_sha, j.result_sha), false) DESC, e.value::timestamptz DESC, e.key
      LIMIT 20
    ) k
  )
  WHERE j.target_repository_id = p_repository_id AND j.mode = 'seed_main' AND j.planned_result_sha IS NOT NULL
    AND (j.pr_merge_sha = p_before_sha OR j.result_sha = p_before_sha
      OR (p_forced AND (j.pr_number IS NOT NULL
        OR j.status IN ('pending', 'running', 'pr_opened', 'completed', 'pr_merged_modified'))));
$$;
REVOKE ALL ON FUNCTION public.record_seed_merge_branch_left(bigint, text, timestamptz, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_seed_merge_branch_left(bigint, text, timestamptz, boolean) TO service_role;

-- Saves p_merge_sha as the merge of the seed's pull request, and p_pushed_at as the time of its push, each only if the job
-- has none. Saves nothing if the branch had left p_merge_sha by then: the push is then one back to the merge. A push
-- without a time can't be older than that, so it saves nothing either once the branch has left.
CREATE OR REPLACE FUNCTION public.claim_seed_merge_push(
  p_job_id bigint, p_merge_sha text, p_pushed_at timestamptz DEFAULT NULL
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.repository_seed_jobs j
  SET pr_merge_sha = coalesce(j.pr_merge_sha, p_merge_sha),
      pr_merge_pushed_at = coalesce(j.pr_merge_pushed_at, p_pushed_at)
  WHERE j.id = p_job_id
    AND (j.pr_merge_sha IS NULL OR j.pr_merge_pushed_at IS NULL)
    AND (j.pr_merge_left_by_sha->>p_merge_sha IS NULL
      OR p_pushed_at < (j.pr_merge_left_by_sha->>p_merge_sha)::timestamptz);
$$;
REVOKE ALL ON FUNCTION public.claim_seed_merge_push(bigint, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_seed_merge_push(bigint, text, timestamptz) TO service_role;

-- Restores an unmerged-closed seed pull request back to active 'pr_opened' tracking when reopened
-- (by webhook or reconciliation sweep), provided no newer seed has superseded it and no other seed
-- is currently active for the target.
CREATE FUNCTION public.reopen_seed_pull_request(
  p_seed_job_id bigint,
  p_repository_id bigint,
  p_pr_number integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id, true);
  IF v_job.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'job_not_found');
  ELSIF v_job.target_repository_id IS DISTINCT FROM p_repository_id OR v_job.pr_number IS DISTINCT FROM p_pr_number THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'pull_request_mismatch', 'status', v_job.status);
  ELSIF v_job.status = 'pr_opened' THEN
    RETURN jsonb_build_object('ok', true, 'already_open', true, 'status', 'pr_opened');
  ELSIF NOT (v_job.status = 'failed' AND v_job.pr_closed_without_merge) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_reopenable', 'status', v_job.status);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.repository_seed_jobs o
    WHERE o.assignment_id = v_job.assignment_id
      AND o.id <> v_job.id
      AND o.mode = v_job.mode
      AND (o.target_group_id = v_job.target_group_id
           OR (o.target_group_id IS NULL AND v_job.target_group_id IS NULL AND o.target_profile_id = v_job.target_profile_id))
      AND o.status <> 'cancelled'
      AND public._seed_job_ordered_after(o.id, v_job.id)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'superseded_by_newer_seed', 'status', v_job.status);
  END IF;

  IF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    UPDATE public.repository_seed_jobs
    SET status = 'cancelled', pr_closed_without_merge = false,
        error = 'Target membership changed before seed PR reopened', completed_at = now(), updated_at = now()
    WHERE id = p_seed_job_id;
    RETURN jsonb_build_object('ok', false, 'reason', 'recipients_changed', 'status', 'cancelled');
  END IF;

  BEGIN
    UPDATE public.repository_seed_jobs
    SET status = 'pr_opened',
        pr_closed_without_merge = false,
        error = NULL,
        completed_at = NULL,
        updated_at = now()
    WHERE id = p_seed_job_id;
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'another_seed_active', 'status', v_job.status);
  END;

  RETURN jsonb_build_object('ok', true, 'status', 'pr_opened');
END;
$$;

-- Seeds that wait for their pull request, for a sweep that catches missed webhooks: those not updated for
-- p_min_age_minutes, oldest updated_at first within each bucket. Reserves a bounded share of each page
-- (20%, at least 1 slot when p_limit >= 2) for unmerged-closed fallback rows so perpetually open PRs
-- cannot starve them, while prioritizing active pr_opened rows ahead of failed rows and filling unused
-- slots from the other bucket. The sweep sets updated_at on each job it checks.
CREATE OR REPLACE FUNCTION public.list_open_seed_pull_requests_for_reconciliation(
  p_min_age_minutes integer DEFAULT 5, p_limit integer DEFAULT 50
) RETURNS TABLE (
  seed_job_id bigint,
  class_id bigint,
  assignment_id bigint,
  target_repository_id bigint,
  repository text,
  target_default_branch text,
  pr_number integer,
  planned_tree_sha text,
  updated_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH eligible AS (
    SELECT j.id AS seed_job_id, j.class_id, j.assignment_id, j.target_repository_id, r.repository,
           j.target_default_branch, j.pr_number, j.planned_tree_sha, j.updated_at,
           (j.status = 'pr_opened') AS is_open,
           row_number() OVER (PARTITION BY (j.status = 'pr_opened') ORDER BY j.updated_at, j.id) AS bucket_rn
    FROM public.repository_seed_jobs j
    JOIN public.repositories r ON r.id = j.target_repository_id
    WHERE j.git_provider = 'github' AND j.pr_number IS NOT NULL
      AND (
        j.status = 'pr_opened'
        OR (
          j.status = 'failed'
          AND j.pr_closed_without_merge
          AND NOT EXISTS (
            SELECT 1 FROM public.repository_seed_jobs o
            WHERE o.assignment_id = j.assignment_id
              AND o.id <> j.id
              AND o.mode = j.mode
              AND (o.target_group_id = j.target_group_id
                   OR (o.target_group_id IS NULL AND j.target_group_id IS NULL AND o.target_profile_id = j.target_profile_id))
              AND o.status <> 'cancelled'
              AND public._seed_job_ordered_after(o.id, j.id)
          )
        )
      )
      AND j.updated_at <= now() - make_interval(mins => greatest(coalesce(p_min_age_minutes, 5), 0))
  ),
  lim AS (
    SELECT greatest(coalesce(p_limit, 50), 0) AS n,
           CASE
             WHEN greatest(coalesce(p_limit, 50), 0) <= 1 THEN 0
             ELSE greatest(greatest(coalesce(p_limit, 50), 0) / 5, 1)
           END AS failed_reserve
  )
  SELECT e.seed_job_id, e.class_id, e.assignment_id, e.target_repository_id, e.repository,
         e.target_default_branch, e.pr_number, e.planned_tree_sha, e.updated_at
  FROM eligible e, lim
  ORDER BY
    CASE
      WHEN lim.n <= 1 THEN 0
      WHEN e.is_open AND e.bucket_rn <= (lim.n - lim.failed_reserve) THEN 0
      WHEN NOT e.is_open AND e.bucket_rn <= lim.failed_reserve THEN 1
      ELSE 2
    END,
    CASE WHEN lim.n <= 1 THEN 0 WHEN e.is_open THEN 0 ELSE 1 END,
    e.updated_at,
    e.seed_job_id
  LIMIT (SELECT n FROM lim);
$$;

REVOKE ALL ON FUNCTION public.seed_reserve_grading_dispatch(bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seed_mark_grading_dispatched(bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seed_mark_grading_dispatch_outcome(bigint, integer, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seed_claim_dispatch_run(bigint, integer, bigint, text, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seed_fail_workflow_run(bigint, integer, bigint, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_seed_submission_ingestion_lease(bigint, uuid, bigint, integer, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.activate_seed_push_direct_submission(bigint, integer, bigint, bigint, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seed_claim_push_direct_ingestion(bigint, integer, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cleanup_failed_seed_push_direct_submission(bigint, integer, uuid, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seed_retire_stale_push_direct_submission(bigint, integer, uuid, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_seed_pull_request_closed(bigint, bigint, integer, boolean, text, boolean, text, uuid, text, boolean, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reopen_seed_pull_request(bigint, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_open_seed_pull_requests_for_reconciliation(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seed_reserve_grading_dispatch(bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.seed_mark_grading_dispatched(bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.seed_mark_grading_dispatch_outcome(bigint, integer, text, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.seed_claim_dispatch_run(bigint, integer, bigint, text, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.seed_fail_workflow_run(bigint, integer, bigint, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_seed_submission_ingestion_lease(bigint, uuid, bigint, integer, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.activate_seed_push_direct_submission(bigint, integer, bigint, bigint, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.seed_claim_push_direct_ingestion(bigint, integer, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_failed_seed_push_direct_submission(bigint, integer, uuid, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.seed_retire_stale_push_direct_submission(bigint, integer, uuid, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_seed_pull_request_closed(bigint, bigint, integer, boolean, text, boolean, text, uuid, text, boolean, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.reopen_seed_pull_request(bigint, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_open_seed_pull_requests_for_reconciliation(integer, integer) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. The instructor's retries
-- ---------------------------------------------------------------------------------------------
-- What both retries require, and the locked job. The role is checked, not the manage_groups capability, which
-- graders can have: seeding hands one student's work to others.
CREATE OR REPLACE FUNCTION public._lock_seed_job_for_retry(p_seed_job_id bigint)
RETURNS public.repository_seed_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  IF NOT public._group_repo_transitions_enabled() THEN
    RAISE EXCEPTION 'Copying repositories for group splits and merges is turned off' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The same answer for a job that does not exist and one of another class.
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.repository_seed_jobs j
    JOIN public.user_privileges up
      ON up.user_id = auth.uid() AND (up.role = 'admin' OR (up.class_id = j.class_id AND up.role = 'instructor'))
    WHERE j.id = p_seed_job_id
  ) THEN
    RAISE EXCEPTION 'Only instructors can retry copying a repository' USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_job := public._lock_seed_job_for_dispatch(p_seed_job_id);
  IF v_job.id IS NULL THEN
    RAISE EXCEPTION 'Seed job % no longer exists', p_seed_job_id USING ERRCODE = 'no_data_found';
  ELSIF EXISTS (SELECT 1 FROM public.assignment_groups ag WHERE ag.id = v_job.target_group_id AND ag.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION 'The group this work was copied for is archived' USING ERRCODE = 'object_not_in_prerequisite_state';
  ELSIF NOT public._seed_job_recipients_current(p_seed_job_id) THEN
    RAISE EXCEPTION 'The students who would receive this work have changed since it was approved'
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'recipients_changed';
  END IF;
  RETURN v_job;
END;
$$;
REVOKE ALL ON FUNCTION public._lock_seed_job_for_retry(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lock_seed_job_for_retry(bigint) TO service_role;

-- Runs a failed copy again. Its plan is kept (expected_target_sha, planned_result_sha), so a retry never replaces
-- commits that were pushed since the instructor approved it. A failed job's pull request was closed, so the worker opens
-- another. It still looks for a merged or an open one from the seed's branch first.
CREATE OR REPLACE FUNCTION public.retry_repository_seed_job(p_seed_job_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  v_job := public._lock_seed_job_for_retry(p_seed_job_id);
  IF v_job.status NOT IN ('failed', 'handout_conflict', 'target_diverged') OR v_job.target_repository_id IS NULL THEN
    RAISE EXCEPTION 'This copy can''t be retried: its status is %', v_job.status USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  BEGIN
    UPDATE public.repository_seed_jobs
    SET status = 'pending', error = NULL, attempts = 0, completed_at = NULL, updated_at = now(),
        pr_closed_without_merge = false,
        yielded_to_pending_submission_id = NULL,
        pr_closed_numbers = CASE WHEN status = 'failed' AND pr_number IS NOT NULL AND pr_number <> ALL (pr_closed_numbers)
                                 THEN pr_closed_numbers || pr_number ELSE pr_closed_numbers END,
        pr_number = CASE WHEN status <> 'failed' THEN pr_number END,
        pr_url = CASE WHEN status <> 'failed' THEN pr_url END
    WHERE id = p_seed_job_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Another copy into this repository is already in progress' USING ERRCODE = 'object_not_in_prerequisite_state';
  END;
  PERFORM public._enqueue_repository_seed_job(p_seed_job_id);
  RETURN jsonb_build_object('ok', true, 'seed_job_id', p_seed_job_id, 'status', 'pending');
END;
$$;

-- Grades a finished copy again, without touching the repository. The new generation shuts out a run that may still
-- be on its way; the worker reserves the next one.
CREATE OR REPLACE FUNCTION public.retry_repository_seed_dispatch(p_seed_job_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.repository_seed_jobs%ROWTYPE;
BEGIN
  v_job := public._lock_seed_job_for_retry(p_seed_job_id);
  IF v_job.status NOT IN ('completed', 'skipped_unchanged') OR v_job.result_sha IS NULL THEN
    RAISE EXCEPTION 'This copy can''t be graded: its status is %', v_job.status USING ERRCODE = 'object_not_in_prerequisite_state';
  ELSIF v_job.submission_dispatch_status NOT IN ('failed', 'dispatch_uncertain')
        AND NOT public._seed_dispatch_abandoned(p_seed_job_id) THEN
    RAISE EXCEPTION 'Grading can''t be retried: its status is %', v_job.submission_dispatch_status
      USING ERRCODE = 'object_not_in_prerequisite_state';
  -- In every one of these states: a gateway timeout records dispatch_uncertain while the request that has the claim goes
  -- on. A failed dispatch already shuts its request out.
  ELSIF v_job.submission_dispatch_status IN ('dispatch_uncertain', 'reserved', 'dispatched', 'ingesting')
        AND public._seed_job_is_ingesting(p_seed_job_id) THEN
    RAISE EXCEPTION 'Grading can''t be retried: its status is %, and a request is still working on it. Try again in 10 minutes',
      v_job.submission_dispatch_status USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE public.repository_seed_jobs
  SET trigger_submission = true, dispatch_generation = dispatch_generation + 1, submission_dispatch_status = 'not_requested',
      reserved_at = NULL, dispatched_at = NULL, claimed_run_id = NULL, claimed_run_attempt = NULL,
      push_direct_claim_token = NULL, push_direct_claimed_at = NULL, submission_dispatch_error = NULL,
      yielded_to_pending_submission_id = NULL, updated_at = now()
  WHERE id = p_seed_job_id
  RETURNING * INTO v_job;
  PERFORM public._enqueue_repository_seed_job(p_seed_job_id);
  RETURN jsonb_build_object('ok', true, 'seed_job_id', p_seed_job_id, 'dispatch_generation', v_job.dispatch_generation);
END;
$$;

REVOKE ALL ON FUNCTION public.retry_repository_seed_job(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.retry_repository_seed_dispatch(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retry_repository_seed_job(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retry_repository_seed_dispatch(bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 8. The sweep
-- ---------------------------------------------------------------------------------------------
-- seed_repair_sweep: from 20261231140000_repository_seeding_and_git_leases.sql. Also gives up on grading runs that
-- were reserved 15 minutes ago and that nobody is working on, so that an instructor can retry them, and queues jobs
-- whose message was lost. Queues the handout sync of a merged seed whose reconciler died before it could.
-- Still returns how many jobs it woke.
-- With seeding turned off it only gives up on runs, queues those syncs and deletes old leases: a job that is grading blocks
-- delete_assignment_with_all_data.
CREATE OR REPLACE FUNCTION public.seed_repair_sweep()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_repository_ids bigint[] := '{}'::bigint[];
  v_repository_id bigint;
  v_target record;
  v_job_id bigint;
  v_yielded_job_ids bigint[] := '{}'::bigint[];
  v_yielded_job public.repository_seed_jobs%ROWTYPE;
  v_blocker public.submissions%ROWTYPE;
  v_leased_at timestamptz;
  v_woken integer := 0;
BEGIN
  -- Identify yielded jobs whose blocking pending student submission is gone, finished, or abandoned,
  -- and waiting jobs whose target repositories are now ready. Acquire every lock of one kind in
  -- canonical ascending LOCK ORDER across the union of both sets before mutating, so concurrent
  -- transitions, enrollment changes, and delete paths cannot deadlock with this sweep.
  v_yielded_job_ids := ARRAY(
    SELECT j.id
    FROM public.repository_seed_jobs j
    LEFT JOIN public.submissions b ON b.id = j.yielded_to_pending_submission_id
    LEFT JOIN public.submission_ingestion_leases l ON l.submission_id = b.id
    WHERE j.yielded_to_pending_submission_id IS NOT NULL
      AND (
        b.id IS NULL
        OR b.is_active
        OR NOT b.ingestion_pending
        OR NOT b.activate_on_ingestion_complete
        OR (l.submission_id IS NOT NULL AND l.leased_at <= clock_timestamp() - interval '120 seconds')
        OR (l.submission_id IS NULL AND b.created_at <= clock_timestamp() - interval '10 minutes')
      )
    ORDER BY coalesce(j.seed_ordered_at, j.created_at) DESC, j.id DESC
  );

  IF public._group_repo_transitions_enabled() THEN
    v_repository_ids := ARRAY(
      SELECT DISTINCT r.id
      FROM public.repository_seed_jobs j
      JOIN public.repositories r
        ON r.assignment_id = j.assignment_id AND r.git_provider = j.git_provider
       AND (r.assignment_group_id = j.target_group_id
            OR (r.assignment_group_id IS NULL AND r.profile_id = j.target_profile_id))
      WHERE j.status IN ('waiting_for_target', 'waiting_for_repo') AND r.is_github_ready
        AND (j.target_repository_id IS NULL OR j.target_repository_id = r.id)
      ORDER BY r.id
    );
  END IF;

  IF cardinality(v_yielded_job_ids) > 0 OR cardinality(v_repository_ids) > 0 THEN
    -- 1. Assignments (ascending id)
    PERFORM 1 FROM public.assignments a
    WHERE a.id IN (
      SELECT r.assignment_id FROM public.repositories r WHERE r.id = ANY (v_repository_ids)
      UNION
      SELECT j.assignment_id FROM public.repository_seed_jobs j WHERE j.id = ANY (v_yielded_job_ids)
    )
    ORDER BY a.id FOR KEY SHARE;

    -- 2. Assignment groups (ascending id across both yielded and waking jobs)
    PERFORM 1 FROM public.assignment_groups ag
    WHERE ag.id IN (
      SELECT j.target_group_id FROM public.repository_seed_jobs j
      WHERE j.id = ANY (v_yielded_job_ids) AND j.target_group_id IS NOT NULL
      UNION
      SELECT r.assignment_group_id FROM public.repositories r
      WHERE r.id = ANY (v_repository_ids) AND r.assignment_group_id IS NOT NULL
    )
    ORDER BY ag.id FOR NO KEY UPDATE;

    -- 3. Target advisory locks (canonical order)
    FOR v_target IN
      SELECT DISTINCT t.assignment_id, t.git_provider, t.target_group_id, t.target_profile_id
      FROM (
        SELECT r.assignment_id, r.git_provider, r.assignment_group_id AS target_group_id,
               CASE WHEN r.assignment_group_id IS NULL THEN r.profile_id END AS target_profile_id
        FROM public.repositories r WHERE r.id = ANY (v_repository_ids)
        UNION ALL
        SELECT j.assignment_id, j.git_provider, j.target_group_id,
               CASE WHEN j.target_group_id IS NULL THEN j.target_profile_id END AS target_profile_id
        FROM public.repository_seed_jobs j WHERE j.id = ANY (v_yielded_job_ids)
      ) t
      ORDER BY 1, 2, 3, 4
    LOOP
      PERFORM public._seed_target_lock(
        v_target.assignment_id, v_target.git_provider, v_target.target_group_id, v_target.target_profile_id
      );
    END LOOP;

    -- 4. Repositories (ascending id)
    PERFORM 1 FROM public.repositories r
    WHERE r.id = ANY (v_repository_ids)
       OR r.id IN (
         SELECT j.target_repository_id FROM public.repository_seed_jobs j
         WHERE j.id = ANY (v_yielded_job_ids) AND j.target_repository_id IS NOT NULL
       )
    ORDER BY r.id FOR KEY SHARE;

    -- 5. Seed jobs (ascending id)
    PERFORM 1
    FROM public.repository_seed_jobs j
    WHERE j.id = ANY (v_yielded_job_ids)
       OR (j.status IN ('waiting_for_target', 'waiting_for_repo')
           AND EXISTS (SELECT 1 FROM public.repositories r
                       WHERE r.id = ANY (v_repository_ids) AND r.assignment_id = j.assignment_id AND r.git_provider = j.git_provider
                         AND (r.assignment_group_id = j.target_group_id
                              OR (r.assignment_group_id IS NULL AND r.profile_id = j.target_profile_id))))
    ORDER BY j.id FOR UPDATE;
  END IF;

  -- Wake waiting jobs while no submitter/submission locks are held.
  FOREACH v_repository_id IN ARRAY v_repository_ids LOOP
    v_woken := v_woken + public._wake_repository_seed_jobs(v_repository_id);
  END LOOP;

  -- 6. Submitters, blocking submissions, and leases in canonical ascending order, then evaluate newest-first.
  IF cardinality(v_yielded_job_ids) > 0 THEN
    FOR v_target IN
      SELECT DISTINCT j.assignment_id, j.target_group_id,
             CASE WHEN j.target_group_id IS NULL THEN j.target_profile_id END AS target_profile_id
      FROM public.repository_seed_jobs j
      WHERE j.id = ANY (v_yielded_job_ids) AND j.yielded_to_pending_submission_id IS NOT NULL
      ORDER BY 1, 2, 3
    LOOP
      PERFORM public._lock_seed_submitter(
        v_target.assignment_id, v_target.target_group_id, v_target.target_profile_id
      );
    END LOOP;

    -- Lock every non-staged submission that re-evaluation or _activate_seed_submission may touch
    -- (blocking rows, resulting rows, active/deferred rows for each target, and group members' active
    -- individual rows) in ascending id order BEFORE locking any submission_ingestion_leases.
    PERFORM 1 FROM public.submissions s
    WHERE NOT s.is_staged
      AND (
        s.id IN (
          SELECT j.yielded_to_pending_submission_id FROM public.repository_seed_jobs j
          WHERE j.id = ANY (v_yielded_job_ids) AND j.yielded_to_pending_submission_id IS NOT NULL
          UNION
          SELECT j.resulting_submission_id FROM public.repository_seed_jobs j
          WHERE j.id = ANY (v_yielded_job_ids) AND j.resulting_submission_id IS NOT NULL
        )
        OR (
          (s.is_active OR s.activate_on_ingestion_complete)
          AND EXISTS (
            SELECT 1 FROM public.repository_seed_jobs j
            WHERE j.id = ANY (v_yielded_job_ids)
              AND j.yielded_to_pending_submission_id IS NOT NULL
              AND j.assignment_id = s.assignment_id
              AND (
                (j.target_group_id IS NOT NULL AND s.assignment_group_id = j.target_group_id)
                OR (j.target_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = j.target_profile_id)
                OR (j.target_group_id IS NOT NULL AND s.assignment_group_id IS NULL AND s.is_active
                    AND EXISTS (
                      SELECT 1 FROM public.assignment_groups_members agm
                      WHERE agm.assignment_id = j.assignment_id
                        AND agm.assignment_group_id = j.target_group_id
                        AND agm.profile_id = s.profile_id
                    ))
              )
          )
        )
      )
    ORDER BY s.id FOR UPDATE;

    PERFORM 1 FROM public.submission_ingestion_leases l
    WHERE l.submission_id IN (
      SELECT j.yielded_to_pending_submission_id FROM public.repository_seed_jobs j
      WHERE j.id = ANY (v_yielded_job_ids) AND j.yielded_to_pending_submission_id IS NOT NULL
    )
    ORDER BY l.submission_id FOR UPDATE;

    FOREACH v_job_id IN ARRAY v_yielded_job_ids LOOP
      SELECT * INTO v_yielded_job FROM public.repository_seed_jobs j WHERE j.id = v_job_id;
      IF NOT FOUND OR v_yielded_job.yielded_to_pending_submission_id IS NULL THEN
        CONTINUE;
      END IF;
      SELECT * INTO v_blocker
      FROM public.submissions s
      WHERE s.id = v_yielded_job.yielded_to_pending_submission_id;
      IF FOUND AND NOT v_blocker.is_active AND v_blocker.ingestion_pending AND v_blocker.activate_on_ingestion_complete THEN
        SELECT l.leased_at INTO v_leased_at
        FROM public.submission_ingestion_leases l
        WHERE l.submission_id = v_blocker.id;
        IF FOUND THEN
          IF v_leased_at > clock_timestamp() - interval '120 seconds' THEN
            CONTINUE;
          END IF;
        ELSIF v_blocker.created_at > clock_timestamp() - interval '10 minutes' THEN
          CONTINUE;
        END IF;
        UPDATE public.submissions
        SET activate_on_ingestion_complete = false,
            yielded_seed_fallback_job_id = v_job_id
        WHERE id = v_blocker.id;
      END IF;
      PERFORM public._reevaluate_yielded_seed_job_locked(v_job_id);
    END LOOP;
  END IF;

  IF public._group_repo_transitions_enabled() THEN
    -- Work whose message was lost: a copy that has not started, and grading that was asked for but never reserved.
    -- seed_worker_dead_letter fails an unfinished job, so a pending one without a message is not one that was given
    -- up on.
    FOR v_job_id IN
      SELECT j.id FROM public.repository_seed_jobs j
      WHERE (j.status = 'pending'
             OR (j.status IN ('completed', 'skipped_unchanged') AND j.mode = 'seed_main' AND j.trigger_submission
                 AND j.submission_dispatch_status = 'not_requested' AND j.result_sha IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM pgmq.q_repository_seed q WHERE q.message->>'seed_job_id' = j.id::text)
      ORDER BY j.id
      FOR UPDATE SKIP LOCKED
    LOOP
      PERFORM public._enqueue_repository_seed_job(v_job_id);
    END LOOP;
  END IF;

  -- The new generation shuts out the run that was given up on, so that it can't finish after an instructor retried.
  -- seed_mark_grading_dispatch_outcome keeps the generation when it records dispatch_uncertain: nobody knows then
  -- whether the run started, and it may still claim the job. SKIP LOCKED, because whoever holds the job is working
  -- on it. The job is locked before its lease is checked.
  FOR v_job_id IN
    SELECT j.id FROM public.repository_seed_jobs j
    WHERE j.status IN ('completed', 'skipped_unchanged')
      AND j.submission_dispatch_status IN ('reserved', 'dispatched', 'ingesting')
      AND coalesce(j.dispatched_at, j.reserved_at) < now() - interval '15 minutes'
    ORDER BY j.id
    FOR UPDATE SKIP LOCKED
  LOOP
    IF public._seed_dispatch_abandoned(v_job_id) THEN
      UPDATE public.repository_seed_jobs
      SET submission_dispatch_status = 'dispatch_uncertain', dispatch_generation = dispatch_generation + 1,
          claimed_run_id = NULL, claimed_run_attempt = NULL, push_direct_claim_token = NULL, push_direct_claimed_at = NULL,
          submission_dispatch_error = 'Grading dispatch timed out before completion; ready for instructor retry',
          updated_at = now()
      WHERE id = v_job_id;
    END IF;
  END LOOP;

  -- A lease means that the reconciler is still at work, or that something else is. SKIP LOCKED for both rows, because the
  -- jobs above are already locked and repositories come first in the lock order.
  FOR v_repository_id IN
    SELECT j.target_repository_id
    FROM public.repository_seed_jobs j
    JOIN public.repositories r ON r.id = j.target_repository_id
    WHERE j.post_seed_handout_sync_pending AND j.status = 'completed'
      AND NOT EXISTS (SELECT 1 FROM public.repository_git_leases l
                      WHERE l.repository_id = r.id AND l.leased_until > clock_timestamp())
    ORDER BY r.id, j.id
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.enqueue_post_seed_handout_sync(v_repository_id);
  END LOOP;

  DELETE FROM public.repository_git_leases l
  WHERE l.repository_id IN (
    SELECT e.repository_id FROM public.repository_git_leases e
    WHERE e.leased_until < now() - interval '1 hour'
    FOR UPDATE SKIP LOCKED
  );
  RETURN v_woken;
END;
$$;
REVOKE ALL ON FUNCTION public.seed_repair_sweep() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seed_repair_sweep() TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 9. Delete paths
-- ---------------------------------------------------------------------------------------------
-- delete_repository_rows: from 20261231140000_repository_seeding_and_git_leases.sql. Unlinks submissions from the
-- seed jobs it deletes. cleanup_individual_repositories_for_assignment deletes its jobs through this function, after
-- their submissions, so it needs no change.
CREATE OR REPLACE FUNCTION public.delete_repository_rows(p_repository_ids bigint[])
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_deleted integer;
    v_seed_job_ids bigint[];
BEGIN
    PERFORM 1 FROM public.repositories r WHERE r.id = ANY (p_repository_ids) ORDER BY r.id FOR UPDATE;
    v_seed_job_ids := public._claim_idle_repository_seed_jobs(NULL, p_repository_ids);
    DELETE FROM public.repository_git_leases WHERE repository_id = ANY (p_repository_ids);
    -- A submission in the other repository of a job stays, without its link to the job.
    UPDATE public.submissions SET seed_job_id = NULL WHERE seed_job_id = ANY (v_seed_job_ids);
    DELETE FROM public.repository_seed_jobs WHERE id = ANY (v_seed_job_ids);
    DELETE FROM public.repository_check_runs WHERE repository_id = ANY (p_repository_ids);
    DELETE FROM public.workflow_events WHERE repository_id = ANY (p_repository_ids);
    DELETE FROM public.deadline_regrade_candidates WHERE repository_id = ANY (p_repository_ids);
    DELETE FROM public.repositories WHERE id = ANY (p_repository_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;
REVOKE ALL ON FUNCTION public.delete_repository_rows(bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_repository_rows(bigint[]) TO service_role;

-- delete_rejected_submission_with_lease: from 20261231130000_assignment_group_archival_and_lineage.sql. Unlinks
-- the seed job of the submission.
CREATE OR REPLACE FUNCTION public.delete_rejected_submission_with_lease(p_submission_id bigint, p_lease_token uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_sub_meta record;
  v_git_provider text;
  v_yielded_job_ids bigint[] := '{}'::bigint[];
  v_yielded_job_id bigint;
  v_is_active boolean;
  v_token uuid;
  v_previous_exemption text;
BEGIN
  -- Read immutable routing columns unlocked so target, seed job, and submitter locks are acquired in LOCK ORDER
  -- before touching submissions.
  SELECT s.assignment_id, s.assignment_group_id, s.profile_id, s.repository_id, s.seed_job_id
  INTO v_sub_meta
  FROM public.submissions s
  WHERE s.id = p_submission_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT coalesce(r.git_provider, a.git_provider)
  INTO v_git_provider
  FROM public.assignments a
  LEFT JOIN public.repositories r ON r.id = v_sub_meta.repository_id
  WHERE a.id = v_sub_meta.assignment_id;

  PERFORM 1 FROM public.assignments a WHERE a.id = v_sub_meta.assignment_id FOR KEY SHARE;
  IF v_sub_meta.assignment_group_id IS NOT NULL THEN
    PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = v_sub_meta.assignment_group_id FOR NO KEY UPDATE;
  END IF;
  IF v_git_provider IS NOT NULL AND (v_sub_meta.assignment_group_id IS NOT NULL OR v_sub_meta.profile_id IS NOT NULL) THEN
    PERFORM public._seed_target_lock(
      v_sub_meta.assignment_id, v_git_provider, v_sub_meta.assignment_group_id,
      CASE WHEN v_sub_meta.assignment_group_id IS NULL THEN v_sub_meta.profile_id END
    );
  END IF;
  PERFORM 1 FROM public.repositories r
  WHERE r.id = v_sub_meta.repository_id
     OR r.id IN (
       SELECT j.target_repository_id FROM public.repository_seed_jobs j
       WHERE j.target_repository_id IS NOT NULL
         AND (j.resulting_submission_id = p_submission_id
              OR j.id = v_sub_meta.seed_job_id
              OR j.yielded_to_pending_submission_id = p_submission_id)
     )
  ORDER BY r.id FOR KEY SHARE;

  -- Seed jobs come before submissions in the lock order.
  PERFORM 1 FROM public.repository_seed_jobs j
  WHERE j.resulting_submission_id = p_submission_id
     OR j.id = v_sub_meta.seed_job_id
     OR j.yielded_to_pending_submission_id = p_submission_id
  ORDER BY j.id FOR UPDATE;

  v_yielded_job_ids := ARRAY(
    SELECT j.id FROM public.repository_seed_jobs j
    WHERE j.yielded_to_pending_submission_id = p_submission_id
    ORDER BY coalesce(j.seed_ordered_at, j.created_at) DESC, j.id DESC
  );
  IF cardinality(v_yielded_job_ids) > 0 THEN
    PERFORM public._lock_seed_submitter(
      v_sub_meta.assignment_id, v_sub_meta.assignment_group_id,
      CASE WHEN v_sub_meta.assignment_group_id IS NULL THEN v_sub_meta.profile_id END
    );
  END IF;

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
  -- A push rejected after its group was archived is still withdrawn.
  v_previous_exemption := COALESCE(pg_catalog.current_setting('pawtograder.allow_archived_review_delete', true), '');
  PERFORM pg_catalog.set_config('pawtograder.allow_archived_review_delete', 'on', true);
  PERFORM pg_catalog.set_config('pawtograder.suppress_auto_assign_tombstone', '1', true);
  DELETE FROM public.review_assignments
  WHERE submission_id = p_submission_id;
  PERFORM pg_catalog.set_config('pawtograder.suppress_auto_assign_tombstone', '0', true);

  DELETE FROM public.auto_assign_review_tombstones
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_reviews
  WHERE submission_id = p_submission_id;
  PERFORM pg_catalog.set_config('pawtograder.allow_archived_review_delete', v_previous_exemption, true);

  DELETE FROM public.submission_files
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_ingestion_leases
  WHERE submission_id = p_submission_id;

  -- The dispatch keeps its status. The same run may try again, as it does after a failed download, and otherwise its
  -- caller records why it failed.
  UPDATE public.repository_seed_jobs
  SET resulting_submission_id = NULL, updated_at = now()
  WHERE resulting_submission_id = p_submission_id;

  DELETE FROM public.submissions
  WHERE id = p_submission_id;

  FOREACH v_yielded_job_id IN ARRAY v_yielded_job_ids LOOP
    PERFORM public._reevaluate_yielded_seed_job_locked(v_yielded_job_id);
  END LOOP;

  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.delete_rejected_submission_with_lease(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_rejected_submission_with_lease(bigint, uuid) TO service_role;

-- delete_assignment_with_all_data: from 20261231140000_repository_seeding_and_git_leases.sql. Clears
-- submissions.seed_job_id before it deletes the seed jobs.
CREATE OR REPLACE FUNCTION public.delete_assignment_with_all_data(p_assignment_id bigint, p_class_id bigint, p_enqueue_github_archives boolean DEFAULT false, p_expected_repository_ids bigint[] DEFAULT NULL::bigint[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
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
    v_previous_exemption text;
    v_previous_suppress text;
    v_seed_job_ids bigint[];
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
          -- An archived group's reviews can't be unreleased, so they don't count. Keep the same rule in
          -- assertNoReleasedSubmissionReviews (supabase/functions/assignment-delete).
          AND NOT EXISTS (SELECT 1 FROM public.assignment_groups ag
                          WHERE ag.id = s.assignment_group_id AND ag.archived_at IS NOT NULL)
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

    -- Seed jobs copying work between those repositories. Refuses while one is active, whoever cleans up GitHub,
    -- and removes the messages of the others.
    v_seed_job_ids := public._claim_idle_repository_seed_jobs(p_assignment_id, v_repository_ids);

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

    v_previous_exemption := COALESCE(current_setting('pawtograder.allow_archived_review_delete', true), '');
    v_previous_suppress := COALESCE(current_setting('pawtograder.suppress_repo_sync', true), '');
    -- The reviews of archived groups are deleted too.
    PERFORM set_config('pawtograder.allow_archived_review_delete', 'on', true);
    -- Deleting memberships would otherwise create personal repositories for the students, after the
    -- assignment's repository rows are gone, and the assignment could not be deleted (23503).
    PERFORM set_config('pawtograder.suppress_repo_sync', 'on', true);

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

        -- Seed jobs reference submissions, repositories, groups and transitions, so they go first. Submissions
        -- reference them too, so both links are cleared before either is deleted.
        UPDATE public.repository_seed_jobs
        SET source_submission_id = NULL, resulting_submission_id = NULL
        WHERE id = ANY (v_seed_job_ids)
          AND (source_submission_id IS NOT NULL OR resulting_submission_id IS NOT NULL);
        UPDATE public.submissions SET seed_job_id = NULL WHERE seed_job_id = ANY (v_seed_job_ids);
        DELETE FROM public.repository_git_leases WHERE repository_id = ANY (v_repository_ids);
        DELETE FROM public.repository_seed_jobs WHERE id = ANY (v_seed_job_ids);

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

        -- Both hold group history. The snapshots reference their group with NO ACTION.
        DELETE FROM public.assignment_group_archive_snapshots WHERE assignment_id = p_assignment_id;
        DELETE FROM public.assignment_group_transitions WHERE assignment_id = p_assignment_id;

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

        PERFORM set_config('pawtograder.allow_archived_review_delete', v_previous_exemption, true);
        PERFORM set_config('pawtograder.suppress_repo_sync', v_previous_suppress, true);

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
GRANT EXECUTE ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[]) TO service_role;
