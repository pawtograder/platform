-- Feature: Re-grade late commits after a deadline extension
--
-- When an instructor extends an assignment deadline, students who pushed code
-- after the *original* deadline never got a graded submission (the autograder's
-- deadline check rejected the push and no `submissions` row was created). This
-- migration adds an instructor-driven workflow to surface those late commits,
-- grade them in a "staged" (non-active, non-counting) state so a before/after
-- score can be previewed, and then explicitly promote the chosen commit.
--
-- Design notes (decided with the requesting instructor):
--   * Candidates = anyone who pushed in the (old_effective, new_effective] window,
--     including students who already have an on-time submission.
--   * One candidate commit per student/group: the latest push inside the window.
--   * Promoting is always a manual, per-student instructor action. Lower scores
--     are allowed but the UI requires an explicit per-row confirmation.
--   * Only instructors (not graders) may enumerate/preview/apply, because this
--     mutates real grades and notifies students.
--   * Two entry points open a review: a class-wide due date (or lab offset)
--     moved later in the assignment editor, and a due date exception granted
--     to one student or group on the due-date-exceptions page. Both ask the
--     instructor first; neither promotes anything automatically.

-- =====================================================================
-- 0. Locks
-- =====================================================================
-- The deploy image runs each migration file in one transaction (psql
-- --single-transaction). This one takes ACCESS EXCLUSIVE on submissions and the
-- four grader-result tables (ADD COLUMN, ALTER POLICY, CREATE TRIGGER), which
-- can queue behind a long reader and then block every read of submissions
-- behind it. Wait at most 5 seconds for a lock, then fail and retry the deploy
-- (precedent: 20261128120000_discussion_by_capability).
-- Take the locks first, in the order writers take them: a row insert locks its
-- own table and then, for the foreign-key check, its parent (grader_result_tests
-- -> grader_results -> submissions). Locking children before parents means this
-- migration does not hold a parent while it waits for a child that such a
-- writer is inserting into, which avoids the deadlock with feedback ingestion.
-- A transaction that takes these tables in another order can still deadlock
-- with it; the deploy then fails and is retried.
-- Inside a DO block because the supabase CLI (local resets) runs each statement
-- on its own, where a bare LOCK TABLE is an error. There the locks end with the
-- block, which is harmless; in the deploy transaction they last to COMMIT.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE
    public.grader_result_tests,
    public.grader_result_output,
    public.submission_artifacts,
    public.grader_results,
    public.submissions
  IN ACCESS EXCLUSIVE MODE;
END
$$;

-- =====================================================================
-- 1. Staging columns
-- =====================================================================

-- A "staged" submission is fully graded (real grader_results) but is NOT active
-- and does NOT count toward the gradebook until an instructor promotes it.
alter table public.submissions
  add column if not exists is_staged boolean not null default false,
  add column if not exists staged_generation integer;
comment on column public.submissions.is_staged is
  'When true, this submission was created by the deadline-extension regrade flow. It is graded but never auto-activated; an instructor must explicitly promote it (which clears this flag and sets is_active).';
comment on column public.submissions.staged_generation is
  'When is_staged is true, the deadline_regrade_candidates.reservation_generation of the preview dispatch that produced this submission (parsed from refs/tags/pawtograder-preview/<generation>/<sha>). Null for direct/untagged inserts.';

-- Note: the existing partial unique indexes on submissions filter on
-- `WHERE is_active = true`, and staged submissions are is_active=false, so no
-- index changes are required - staged rows are naturally excluded.

-- Students must not see a staged submission until an instructor promotes it.
-- Same policy as 20250923022246_submissions-perf-rls.sql, with the two
-- student branches (own profile, own group) gated on `NOT is_staged`. The
-- staff branch is unchanged, so instructors and graders still read staged rows.
ALTER POLICY "Instructors and graders can view all submissions in class, stud" ON public.submissions
USING (
  (
    NOT is_staged AND profile_id IN (
      SELECT up.private_profile_id
      FROM public.user_privileges up
      WHERE up.user_id = auth.uid() AND up.private_profile_id IS NOT NULL
    )
  )
  OR (
    class_id IN (
      SELECT up.class_id
      FROM public.user_privileges up
      WHERE up.user_id = auth.uid() AND up.role IN ('instructor','grader')
    )
  )
  OR (
    NOT is_staged AND assignment_group_id IS NOT NULL AND assignment_group_id IN (
      SELECT DISTINCT agm.assignment_group_id
      FROM public.assignment_groups_members agm
      JOIN public.user_privileges upg ON upg.private_profile_id = agm.profile_id
      WHERE upg.user_id = auth.uid()
    )
  )
);

-- =====================================================================
-- 2. Redefine the submissions insert hook to skip activation for staged rows
--    (verbatim copy of the current body from
--    20261213120400_reactivation_unreleases_reopened_grading_review.sql,
--    preserving the pawtograder.insert_inactive_submission GUC check and
--    extending both branches to exclude is_staged submissions).
-- =====================================================================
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
    IF NOT NEW.is_staged AND NEW.repository_id IS NOT NULL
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

COMMENT ON FUNCTION public.submissions_insert_hook_optimized() IS
  'Assigns ordinals, manages is_active, rejects individual INSERT when the student is in a group, demotes straggler individual rows on new group submission and enqueues gradebook row recalc for demoted students. Deactivation UPDATEs are predicated on is_active so an insert does not rewrite already-inactive history (20260828). When transaction-local GUC pawtograder.insert_inactive_submission is ''on'', leaves NEW.is_active = false and demotes nothing (20261213). Staged submissions (is_staged=true) take no ordinal and are never auto-activated.';

-- =====================================================================
-- 2b. Guard #1497/#1430 reactivation & promotion paths against staged rows
--     (verbatim bodies from 20261213120400 and 20261124120000 with
--     is_staged exclusions added so staged previews can never be promoted
--     by push-direct recovery or receive review assignments via fallback).
-- =====================================================================
CREATE OR REPLACE FUNCTION public.update_review_assignments_on_submission_deactivation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
    new_active_submission_id bigint;
    successor_is_active boolean := false;
    moved_rubric_ids bigint[] := '{}'::bigint[];
    blocking_conflicts_count integer := 0;
    deleted_conflicting_assignments integer := 0;
    updated_assignments_count integer := 0;
    updated_links_count integer := 0;
    reset_submission_reviews_count integer := 0;
    unreleased_grading_reviews_count integer := 0;
BEGIN
    -- Only proceed if is_active changed from true to false.
    IF OLD.is_active = true AND NEW.is_active = false THEN
        -- Find the replacement submission for the same assignment and student/group.
        -- Prefer currently-active successors, but fall back to the most recent
        -- non-staged submission to support out-of-order activation/deactivation flows.
        IF OLD.assignment_group_id IS NOT NULL THEN
            SELECT id INTO new_active_submission_id
            FROM public.submissions
            WHERE assignment_id = OLD.assignment_id
              AND assignment_group_id = OLD.assignment_group_id
              AND is_active = true
              AND id != OLD.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1;
            successor_is_active := new_active_submission_id IS NOT NULL;

            IF new_active_submission_id IS NULL THEN
                SELECT id INTO new_active_submission_id
                FROM public.submissions
                WHERE assignment_id = OLD.assignment_id
                  AND assignment_group_id = OLD.assignment_group_id
                  AND NOT is_staged
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        ELSE
            SELECT id INTO new_active_submission_id
            FROM public.submissions
            WHERE assignment_id = OLD.assignment_id
              AND profile_id = OLD.profile_id
              AND is_active = true
              AND id != OLD.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1;
            successor_is_active := new_active_submission_id IS NOT NULL;

            IF new_active_submission_id IS NULL THEN
                SELECT id INTO new_active_submission_id
                FROM public.submissions
                WHERE assignment_id = OLD.assignment_id
                  AND profile_id = OLD.profile_id
                  AND NOT is_staged
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        END IF;

        IF new_active_submission_id IS NOT NULL THEN
            SELECT COALESCE(array_agg(DISTINCT ra.rubric_id), '{}'::bigint[])
            INTO moved_rubric_ids
            FROM public.review_assignments ra
            WHERE ra.submission_id = OLD.id;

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
                new_active_submission_id,
                ra.rubric_id,
                ra.class_id,
                (SELECT name FROM public.rubrics WHERE id = ra.rubric_id),
                0,
                0,
                0
            FROM public.review_assignments ra
            WHERE ra.submission_id = OLD.id
            ON CONFLICT (submission_id, rubric_id) DO NOTHING;

            SELECT COUNT(*)
            INTO blocking_conflicts_count
            FROM public.review_assignments ra_target
            WHERE ra_target.submission_id = new_active_submission_id
              AND EXISTS (
                  SELECT 1
                  FROM public.review_assignments ra_old
                  WHERE ra_old.submission_id = OLD.id
                    AND ra_old.assignee_profile_id = ra_target.assignee_profile_id
                    AND ra_old.rubric_id = ra_target.rubric_id
              )
              AND (
                  ra_target.completed_at IS NOT NULL
                  OR EXISTS (
                      SELECT 1
                      FROM public.submission_comments sc
                      WHERE sc.submission_review_id = ra_target.submission_review_id
                        AND sc.author = ra_target.assignee_profile_id
                        AND sc.deleted_at IS NULL
                      UNION ALL
                      SELECT 1
                      FROM public.submission_file_comments sfc
                      WHERE sfc.submission_review_id = ra_target.submission_review_id
                        AND sfc.author = ra_target.assignee_profile_id
                        AND sfc.deleted_at IS NULL
                      UNION ALL
                      SELECT 1
                      FROM public.submission_artifact_comments sac
                      WHERE sac.submission_review_id = ra_target.submission_review_id
                        AND sac.author = ra_target.assignee_profile_id
                        AND sac.deleted_at IS NULL
                  )
              );

            IF blocking_conflicts_count > 0 THEN
                RAISE EXCEPTION
                    'Cannot move review assignments from submission % to %: % conflicting target assignment(s) already have progress.',
                    OLD.id,
                    new_active_submission_id,
                    blocking_conflicts_count;
            END IF;

            DELETE FROM public.review_assignments ra_target
            WHERE ra_target.submission_id = new_active_submission_id
              AND ra_target.completed_at IS NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.submission_comments sc
                  WHERE sc.submission_review_id = ra_target.submission_review_id
                    AND sc.author = ra_target.assignee_profile_id
                    AND sc.deleted_at IS NULL
                  UNION ALL
                  SELECT 1
                  FROM public.submission_file_comments sfc
                  WHERE sfc.submission_review_id = ra_target.submission_review_id
                    AND sfc.author = ra_target.assignee_profile_id
                    AND sfc.deleted_at IS NULL
                  UNION ALL
                  SELECT 1
                  FROM public.submission_artifact_comments sac
                  WHERE sac.submission_review_id = ra_target.submission_review_id
                    AND sac.author = ra_target.assignee_profile_id
                    AND sac.deleted_at IS NULL
              )
              AND EXISTS (
                  SELECT 1
                  FROM public.review_assignments ra_old
                  WHERE ra_old.submission_id = OLD.id
                    AND ra_old.assignee_profile_id = ra_target.assignee_profile_id
                    AND ra_old.rubric_id = ra_target.rubric_id
              );
            GET DIAGNOSTICS deleted_conflicting_assignments = ROW_COUNT;

            UPDATE public.review_assignments
            SET submission_id = new_active_submission_id,
                completed_at = NULL,
                completed_by = NULL
            WHERE submission_id = OLD.id;
            GET DIAGNOSTICS updated_assignments_count = ROW_COUNT;

            UPDATE public.review_assignments AS ra
            SET submission_review_id = sr.id
            FROM public.submission_reviews AS sr
            WHERE ra.submission_id = new_active_submission_id
              AND ra.rubric_id = ANY(moved_rubric_ids)
              AND sr.submission_id = new_active_submission_id
              AND sr.rubric_id = ra.rubric_id;
            GET DIAGNOSTICS updated_links_count = ROW_COUNT;

            IF array_length(moved_rubric_ids, 1) > 0 THEN
                UPDATE public.submission_reviews
                SET completed_at = NULL,
                    completed_by = NULL
                WHERE submission_id = new_active_submission_id
                  AND rubric_id = ANY(moved_rubric_ids);
                GET DIAGNOSTICS reset_submission_reviews_count = ROW_COUNT;

                IF successor_is_active THEN
                    UPDATE public.submission_reviews AS sr
                    SET released = false
                    FROM public.submissions AS s
                    WHERE s.id = new_active_submission_id
                      AND sr.id = s.grading_review_id
                      AND sr.rubric_id = ANY(moved_rubric_ids)
                      AND sr.released;
                    GET DIAGNOSTICS unreleased_grading_reviews_count = ROW_COUNT;
                END IF;
            END IF;

            RAISE LOG 'Updated submission % -> % (successor active: %): deleted % conflicting assignments, moved % assignments, updated % submission_review links, reset % submission_reviews, unreleased % grading reviews. Comments intentionally left on old submission.',
                OLD.id,
                new_active_submission_id,
                successor_is_active,
                deleted_conflicting_assignments,
                updated_assignments_count,
                updated_links_count,
                reset_submission_reviews_count,
                unreleased_grading_reviews_count;
        ELSE
            RAISE LOG 'No new active submission found for deactivated submission_id %', OLD.id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.submission_promote_to_active(
    p_submission_id bigint,
    p_expected_active_submission_id bigint DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
    target public.submissions%ROWTYPE;
    v_submitter text;
    counter_group_id bigint;
    counter_profile_id uuid;
BEGIN
    SELECT * INTO target FROM public.submissions WHERE id = p_submission_id;
    IF NOT FOUND THEN
        RETURN 'not_promotable';
    END IF;

    v_submitter := coalesce('g' || target.assignment_group_id::text, 'p' || target.profile_id::text);
    PERFORM pg_advisory_xact_lock(
        hashtextextended('promote_push_direct_submission:' || target.assignment_id::text || ':' || v_submitter, 0)
    );

    IF target.assignment_group_id IS NOT NULL THEN
        counter_group_id := target.assignment_group_id;
        counter_profile_id := '00000000-0000-0000-0000-000000000000'::uuid;
    ELSE
        counter_group_id := 0;
        counter_profile_id := target.profile_id;
    END IF;
    INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (target.assignment_id, counter_group_id, counter_profile_id, 1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1
    FROM public.submission_ordinal_counters
    WHERE assignment_id = target.assignment_id
      AND assignment_group_id = counter_group_id
      AND profile_id = counter_profile_id
    FOR UPDATE;

    SELECT * INTO target
    FROM public.submissions
    WHERE id = p_submission_id
    FOR UPDATE;

    -- Refuse missing, NOT-GRADED, incomplete (ingestion_pending), or staged preview rows.
    IF NOT FOUND OR target.is_not_graded OR target.ingestion_pending OR target.is_staged THEN
        RETURN 'not_promotable';
    END IF;

    IF target.is_active THEN
        RETURN 'already_active';
    END IF;

    IF p_expected_active_submission_id IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.submissions s
            WHERE s.assignment_id = target.assignment_id
              AND s.is_active
              AND s.id <> target.id
              AND s.id <> p_expected_active_submission_id
              AND (
                  (target.assignment_group_id IS NOT NULL AND s.assignment_group_id = target.assignment_group_id)
                  OR (target.assignment_group_id IS NULL AND s.assignment_group_id IS NULL
                      AND s.profile_id = target.profile_id)
              )
        ) THEN
            RETURN 'superseded';
        END IF;

        BEGIN
            IF p_expected_active_submission_id <> target.id THEN
                IF target.assignment_group_id IS NOT NULL THEN
                    UPDATE public.submissions
                    SET is_active = false
                    WHERE id = p_expected_active_submission_id
                      AND assignment_id = target.assignment_id
                      AND assignment_group_id = target.assignment_group_id
                      AND is_active = true;
                ELSE
                    UPDATE public.submissions
                    SET is_active = false
                    WHERE id = p_expected_active_submission_id
                      AND assignment_id = target.assignment_id
                      AND profile_id = target.profile_id
                      AND assignment_group_id IS NULL
                      AND is_active = true;
                END IF;
            END IF;

            UPDATE public.submissions
            SET is_active = true
            WHERE id = target.id;
        EXCEPTION
            WHEN unique_violation THEN
                RETURN 'superseded';
        END;

        RETURN 'promoted';
    END IF;

    IF target.assignment_group_id IS NOT NULL THEN
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = target.assignment_id
          AND assignment_group_id = target.assignment_group_id
          AND is_active = true
          AND id != target.id;
    ELSE
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = target.assignment_id
          AND profile_id = target.profile_id
          AND assignment_group_id IS NULL
          AND is_active = true
          AND id != target.id;
    END IF;

    UPDATE public.submissions
    SET is_active = true
    WHERE id = target.id;

    RETURN 'promoted';
END;
$$;

REVOKE ALL ON FUNCTION public.submission_promote_to_active(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submission_promote_to_active(bigint, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.promote_push_direct_submission(
  p_submission_id bigint,
  p_newer_than_submission_id bigint,
  p_expected_promotion_version bigint
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub public.submissions%ROWTYPE;
  v_submitter text;
  v_version bigint;
BEGIN
  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  v_submitter := coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text);

  PERFORM pg_advisory_xact_lock(
    hashtextextended('promote_push_direct_submission:' || v_sub.assignment_id::text || ':' || v_submitter, 0)
  );

  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  IF v_sub.is_staged THEN
    RETURN 'not_promotable';
  END IF;

  SELECT v.version INTO v_version
    FROM public.push_direct_promotion_versions v
   WHERE v.assignment_id = v_sub.assignment_id AND v.submitter = v_submitter;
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

  UPDATE public.submissions s
     SET is_active = false
   WHERE s.assignment_id = v_sub.assignment_id
     AND s.is_active
     AND s.id <> v_sub.id
     AND (
       (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
       OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
     );

  UPDATE public.submissions SET is_active = true WHERE id = v_sub.id AND NOT is_active;

  INSERT INTO public.push_direct_promotion_versions (assignment_id, submitter, version)
  VALUES (v_sub.assignment_id, v_submitter, 1)
  ON CONFLICT (assignment_id, submitter) DO UPDATE
    SET version = public.push_direct_promotion_versions.version + 1;
  RETURN 'promoted';
END;
$$;

REVOKE ALL ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint) TO service_role;


-- Realtime: broadcast_submission_change pushes every submission row to the
-- owning students' user channels, which bypasses the SELECT policy above.
-- Verbatim copy of the body from
-- 20251011000000_broadcast_submissions_and_notifications.sql, with the
-- per-user broadcasts skipped while the row is staged. The staff broadcast is
-- unchanged.
CREATE OR REPLACE FUNCTION public.broadcast_submission_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
    submission_class_id bigint;
    submission_profile_id UUID;
    submission_group_id bigint;
    affected_profile_ids UUID[];
    profile_id UUID;
    payload JSONB;
    submission_is_staged boolean;
BEGIN
    -- Get the submission details
    IF TG_OP = 'INSERT' THEN
        submission_class_id := NEW.class_id;
        submission_profile_id := NEW.profile_id;
        submission_group_id := NEW.assignment_group_id;
    ELSIF TG_OP = 'UPDATE' THEN
        submission_class_id := NEW.class_id;
        submission_profile_id := NEW.profile_id;
        submission_group_id := NEW.assignment_group_id;
    ELSIF TG_OP = 'DELETE' THEN
        submission_class_id := OLD.class_id;
        submission_profile_id := OLD.profile_id;
        submission_group_id := OLD.assignment_group_id;
    END IF;

    -- A staged (deadline-regrade preview) submission is staff-only until promoted.
    -- Promotion is an UPDATE that clears is_staged, which broadcasts to students then.
    submission_is_staged := CASE WHEN TG_OP = 'DELETE' THEN OLD.is_staged ELSE NEW.is_staged END;

    -- Get affected profile IDs (submission author and/or group members)
    IF submission_group_id IS NOT NULL THEN
        -- Group submission: notify all group members
        SELECT ARRAY(
            SELECT DISTINCT agm.profile_id
            FROM assignment_groups_members agm
            WHERE agm.assignment_group_id = submission_group_id
        ) INTO affected_profile_ids;
    ELSIF submission_profile_id IS NOT NULL THEN
        -- Individual submission: notify the author
        affected_profile_ids := ARRAY[submission_profile_id];
    END IF;

    -- Only broadcast if we have affected profiles
    IF affected_profile_ids IS NOT NULL AND array_length(affected_profile_ids, 1) > 0 THEN
        -- Create payload
        payload := jsonb_build_object(
            'type', 'table_change',
            'operation', TG_OP,
            'table', 'submissions',
            'row_id', CASE 
                WHEN TG_OP = 'DELETE' THEN OLD.id
                ELSE NEW.id
            END,
            'data', CASE 
                WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD)
                ELSE to_jsonb(NEW)
            END,
            'class_id', submission_class_id,
            'timestamp', NOW(),
            'target_audience', 'user'
        );

        -- Broadcast to each affected user's channel (never for staged rows)
        IF NOT submission_is_staged THEN
            FOREACH profile_id IN ARRAY affected_profile_ids
            LOOP
                PERFORM public.safe_broadcast(
                    payload,
                    'broadcast',
                    'class:' || submission_class_id || ':user:' || profile_id,
                    true
                );
            END LOOP;
        END IF;

        -- Broadcast to staff channel (instructors/graders)
        DECLARE
            payload_for_staff JSONB;
        BEGIN
            payload_for_staff := payload || jsonb_build_object('target_audience', 'staff');
            PERFORM public.safe_broadcast(
                payload_for_staff,
                'broadcast',
                'class:' || submission_class_id || ':staff',
                true
            );
        END;
    END IF;

    -- Return the appropriate record
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    ELSE
        RETURN NEW;
    END IF;
END;
$$;

-- =====================================================================
-- 3. Batch + candidate tables
-- =====================================================================

-- One row per "instructor extended a deadline -> review these late commits" session.
create table if not exists public.deadline_regrade_batches (
  id bigint generated by default as identity primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  class_id bigint not null references public.classes(id) on delete cascade,
  assignment_id bigint not null references public.assignments(id) on delete cascade,
  created_by uuid references public.profiles(id),
  old_due_date timestamptz not null,
  -- The assignment's minutes_due_after_lab before the save that extended it
  -- (the same save can change it); NULL means not lab-scheduled.
  old_minutes_due_after_lab integer,
  new_due_date timestamptz not null,
  -- open: awaiting instructor review; applied: at least one promotion done and closed;
  -- dismissed: instructor closed without (further) action; superseded: replaced by a newer batch.
  status text not null default 'open' check (status in ('open', 'applied', 'dismissed', 'superseded'))
);
create index if not exists deadline_regrade_batches_assignment_idx
  on public.deadline_regrade_batches (assignment_id, status);
create index if not exists deadline_regrade_batches_class_idx
  on public.deadline_regrade_batches (class_id);
-- At most one open review per assignment (enumeration also takes an advisory lock).
create unique index if not exists deadline_regrade_batches_one_open_per_assignment
  on public.deadline_regrade_batches (assignment_id) where status = 'open';

-- One row per student/group candidate commit within a batch.
create table if not exists public.deadline_regrade_candidates (
  id bigint generated by default as identity primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  batch_id bigint not null references public.deadline_regrade_batches(id) on delete cascade,
  class_id bigint not null references public.classes(id) on delete cascade,
  assignment_id bigint not null references public.assignments(id) on delete cascade,
  profile_id uuid references public.profiles(id),
  assignment_group_id bigint references public.assignment_groups(id),
  repository_id bigint not null references public.repositories(id),
  repository text not null,
  sha text not null,
  commit_message text,
  commit_date timestamptz,
  -- When the commit was pushed (check run created_at): what the window is judged on.
  pushed_at timestamptz,
  -- Snapshot of the currently-active submission at enumeration time (for display).
  current_submission_id bigint references public.submissions(id),
  current_score numeric,
  -- The staged (preview) submission created for this candidate, once graded.
  staged_submission_id bigint references public.submissions(id),
  staged_score numeric,
  staged_status text not null default 'none' check (staged_status in ('none', 'grading', 'graded', 'error')),
  staged_triggered_at timestamptz,
  -- Set by every preview reservation from deadline_regrade_reservation_seq, so
  -- it identifies one dispatch across every candidate and batch: a failed
  -- dispatch releases only the reservation it made, and a result binds only to
  -- the reservation whose tag it ran on. 0 = never reserved.
  reservation_generation integer not null default 0,
  -- True from reservation until the matching run posts a result, fails, or is
  -- released. Kept apart from staged_status so a retry of an already graded
  -- candidate still counts as in flight (staged_status stays 'graded').
  preview_in_flight boolean not null default false,
  -- When the reserved run reached autograder-create-submission (its claim).
  -- NULL while the dispatch is still waiting for a runner. The reservation's
  -- 30 minutes run from here, so time spent in the runner queue does not count.
  staged_started_at timestamptz,
  -- Why the latest preview failed, and a link to its workflow run when known.
  staged_error text,
  staged_run_url text,
  -- Start of the (window_start, deadline] push window this candidate was
  -- selected from. A later review of the same assignment widens a
  -- repository's window back to here, so a superseded review strands nothing.
  window_start timestamptz,
  decision text not null default 'pending' check (decision in ('pending', 'applied', 'skipped'))
);
create sequence if not exists public.deadline_regrade_reservation_seq as integer;
revoke all on sequence public.deadline_regrade_reservation_seq from public, anon, authenticated;
create index if not exists deadline_regrade_candidates_batch_idx
  on public.deadline_regrade_candidates (batch_id);
create unique index if not exists deadline_regrade_candidates_unique_target
  on public.deadline_regrade_candidates (batch_id, repository_id);
-- The preview-run RPCs look candidates up by commit.
create index if not exists deadline_regrade_candidates_commit_idx
  on public.deadline_regrade_candidates (repository_id, sha);

-- RLS: instructors read; all writes go through SECURITY DEFINER RPCs below.
alter table public.deadline_regrade_batches enable row level security;
alter table public.deadline_regrade_candidates enable row level security;

drop policy if exists deadline_regrade_batches_instructor_select on public.deadline_regrade_batches;
create policy deadline_regrade_batches_instructor_select
  on public.deadline_regrade_batches for select
  to authenticated
  using (public.authorizeforclassinstructor(class_id));

drop policy if exists deadline_regrade_candidates_instructor_select on public.deadline_regrade_candidates;
create policy deadline_regrade_candidates_instructor_select
  on public.deadline_regrade_candidates for select
  to authenticated
  using (public.authorizeforclassinstructor(class_id));


-- =====================================================================
-- 3b. Effective due date for an arbitrary base due date
--     The regrade window needs each student's effective deadline under the OLD
--     due date. For lab-scheduled assignments that is not new_effective minus
--     the extension: the lab meeting is chosen relative to the base due date,
--     so the result jumps when the base crosses a meeting.
--     Extends the internal `_calculate_effective_due_date` from
--     20261223132000_section_time_zones.sql (lab times read in the lab
--     section's own time zone, #986) so the public
--     `calculate_effective_due_date` keeps its `_due_date_lookup_allowed`
--     authorization check intact.
-- =====================================================================
CREATE OR REPLACE FUNCTION public._calculate_effective_due_date(assignment_id_param bigint, student_profile_id_param uuid, base_due_date_param timestamp with time zone, base_minutes_due_after_lab_param integer)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path = public, pg_temp
AS $$
DECLARE
    assignment_record RECORD;
    student_lab_section_id bigint;
    most_recent_lab_meeting_date date;
    lab_section_record RECORD;
    course_record RECORD;
    lab_based_due_date timestamp with time zone;
    lab_meeting_timestamp timestamp with time zone;
    lab_end_time time;
    base_due_date timestamp with time zone;
    base_minutes_due_after_lab integer;
    lab_time_zone text;
BEGIN
    -- Get assignment details
    SELECT * INTO assignment_record
    FROM public.assignments
    WHERE id = assignment_id_param;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment with id % not found', assignment_id_param;
    END IF;

    -- With no base supplied, use the assignment as it is now. With one, the
    -- caller supplies the whole old schedule: its due date AND its lab offset
    -- (NULL offset = not lab-scheduled), since one save can change both.
    IF base_due_date_param IS NULL THEN
        base_due_date := assignment_record.due_date;
        base_minutes_due_after_lab := assignment_record.minutes_due_after_lab;
    ELSE
        base_due_date := base_due_date_param;
        base_minutes_due_after_lab := base_minutes_due_after_lab_param;
    END IF;

    -- If assignment doesn't use lab-based scheduling, return original due date
    IF base_minutes_due_after_lab IS NULL THEN
        RETURN base_due_date;
    END IF;

    -- Get student's lab section for this class
    SELECT lab_section_id INTO student_lab_section_id
    FROM public.user_roles
    WHERE private_profile_id = student_profile_id_param
    AND class_id = assignment_record.class_id
    AND lab_section_id IS NOT NULL;

    -- If student is not in a lab section, fall back to original due date
    IF student_lab_section_id IS NULL THEN
        RETURN base_due_date;
    END IF;

    -- Get lab section details (for end_time and time_zone)
    SELECT * INTO lab_section_record
    FROM public.lab_sections
    WHERE id = student_lab_section_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Lab section with id % not found', student_lab_section_id;
    END IF;

    -- Get course details (for time_zone)
    SELECT * INTO course_record
    FROM public.classes
    WHERE id = assignment_record.class_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Class with id % not found', assignment_record.class_id;
    END IF;

    -- end_time is nullable, and concatenating a NULL into the meeting timestamp below would
    -- NULL the whole comparison, match no meeting, and silently skip the lab offset. A section
    -- with no recorded end time is treated as ending at the end of its meeting day, which is
    -- what the assignment form's Lab Section Due Date Preview already shows.
    lab_end_time := COALESCE(lab_section_record.end_time, TIME '23:59:59');

    -- The lab's times are wall-clock times where the lab meets (#986).
    lab_time_zone := COALESCE(lab_section_record.time_zone, course_record.time_zone);

    -- Find the most recent lab section meeting before the assignment's original due date
    -- Convert meeting date + lab section end time to timestamp in the lab's time zone
    SELECT meeting_date INTO most_recent_lab_meeting_date
    FROM public.lab_section_meetings lsm
    WHERE lsm.lab_section_id = student_lab_section_id
    AND (
        (lsm.meeting_date::text || ' ' || lab_end_time::text)::timestamp AT TIME ZONE lab_time_zone
    ) <= base_due_date
    AND NOT lsm.cancelled
    ORDER BY lsm.meeting_date DESC
    LIMIT 1;

    -- If no lab meeting found before due date, fall back to original due date
    IF most_recent_lab_meeting_date IS NULL THEN
        RETURN base_due_date;
    END IF;

    -- Combine meeting date with lab section end time and apply the lab's time zone
    lab_meeting_timestamp := (
        most_recent_lab_meeting_date::text || ' ' || lab_end_time::text
    )::timestamp AT TIME ZONE lab_time_zone;

    -- Calculate lab-based due date
    lab_based_due_date := lab_meeting_timestamp
                         + (base_minutes_due_after_lab * INTERVAL '1 minute');

    -- Return the lab-based due date
    RETURN lab_based_due_date;
END;
$$;

CREATE OR REPLACE FUNCTION public._calculate_effective_due_date(assignment_id_param bigint, student_profile_id_param uuid)
 RETURNS timestamp with time zone
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path = public, pg_temp
AS $$
    SELECT public._calculate_effective_due_date(assignment_id_param, student_profile_id_param, NULL::timestamp with time zone, NULL::integer);
$$;

REVOKE ALL ON FUNCTION public._calculate_effective_due_date(bigint, uuid, timestamp with time zone, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._calculate_effective_due_date(bigint, uuid, timestamp with time zone, integer) TO service_role;
REVOKE ALL ON FUNCTION public._calculate_effective_due_date(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._calculate_effective_due_date(bigint, uuid) TO service_role;

-- =====================================================================
-- 4. Enumerate candidates (creates a batch + candidate rows)
--    Two public entry points share _deadline_regrade_enumerate:
--      * enumerate_deadline_regrade_candidates: the assignment editor, after
--        the class-wide due date or lab offset moved later.
--      * enumerate_exception_regrade_candidates: the due-date-exceptions page,
--        after granting one or more exceptions to students or groups.
-- =====================================================================
create or replace function public._deadline_regrade_enumerate(
  p_assignment_id bigint,
  p_class_id bigint,
  -- The class-wide schedule before the save being handled. An exception grant
  -- passes the current schedule, which opens no class-wide window.
  p_old_due_date timestamptz,
  p_old_minutes_due_after_lab integer,
  -- Exceptions granted by the save being handled (empty for the editor).
  p_exception_ids bigint[]
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_new_due_date timestamptz;
  v_earliest record;
  v_old_due_date timestamptz;
  v_old_minutes integer;
  v_creator uuid;
  v_batch_id bigint;
  v_superseded bigint[];
  v_count integer;
begin
  select due_date into v_new_due_date from public.assignments where id = p_assignment_id;

  select private_profile_id into v_creator
  from public.user_roles
  where user_id = auth.uid() and class_id = p_class_id
  limit 1;

  -- Two instructors saving the same assignment at once must not both see "no
  -- open batch" and each open a review. Serialize per assignment; the partial
  -- unique index on open batches is the backstop.
  perform pg_advisory_xact_lock(hashtextextended('deadline_regrade_batches:' || p_assignment_id::text, 0));

  -- A second extension before the first review is finished supersedes the open
  -- batch. Widen the class-wide window back to the earliest open batch's old
  -- schedule, and each repository's window back to its superseded candidate's
  -- window (below), so unresolved commits are re-enumerated here rather than
  -- stranded.
  select array_agg(id) into v_superseded
  from public.deadline_regrade_batches
  where assignment_id = p_assignment_id and status = 'open';
  select old_due_date, old_minutes_due_after_lab into v_earliest
  from public.deadline_regrade_batches
  where assignment_id = p_assignment_id and status = 'open'
  order by old_due_date asc
  limit 1;
  -- An open batch's old schedule predates the save being handled now (it was
  -- the schedule before an earlier, still-unreviewed extension), so always
  -- keep it whole -- due date AND lab offset -- rather than comparing only the
  -- due dates, which are equal when the extensions were lab-offset-only.
  if v_earliest.old_due_date is not null then
    v_old_due_date := v_earliest.old_due_date;
    v_old_minutes := v_earliest.old_minutes_due_after_lab;
  else
    v_old_due_date := p_old_due_date;
    v_old_minutes := p_old_minutes_due_after_lab;
  end if;

  update public.deadline_regrade_batches
  set status = 'superseded', updated_at = now()
  where id = any(coalesce(v_superseded, '{}'::bigint[]));
  -- Hold the replaced review's candidates while they are copied below, batch
  -- first and then candidates in id order, as the other regrade RPCs lock.
  -- The advisory lock above keeps claim, fail, the result backfill and apply
  -- (_deadline_regrade_settle_lock) from changing them until this commits.
  perform 1 from public.deadline_regrade_candidates c
  where c.batch_id = any(coalesce(v_superseded, '{}'::bigint[]))
  order by c.id
  for update;

  insert into public.deadline_regrade_batches
    (class_id, assignment_id, created_by, old_due_date, old_minutes_due_after_lab, new_due_date, status)
  values (p_class_id, p_assignment_id, v_creator, v_old_due_date, v_old_minutes, v_new_due_date, 'open')
  returning id into v_batch_id;

  -- For each repository (one per student or group) compute the per-student
  -- effective window and select the latest commit pushed inside it.
  insert into public.deadline_regrade_candidates
    (batch_id, class_id, assignment_id, profile_id, assignment_group_id,
     repository_id, repository, sha, commit_message, commit_date, pushed_at,
     current_submission_id, current_score, staged_status, decision, window_start)
  select
    v_batch_id, p_class_id, p_assignment_id, r.profile_id, r.assignment_group_id,
    r.id, r.repository, cand.sha, cand.commit_message, cand.commit_date, cand.pushed_at,
    act.id, act.score, 'none', 'pending', win.old_eff
  from public.repositories r
  -- Group repositories have no profile_id, but calculate_final_due_date derives
  -- the lab-based deadline from a student profile. apply_deadline_regrade
  -- re-checks the deadline with the same member (6c).
  cross join lateral (
    select case when r.assignment_group_id is not null
      then public._deadline_regrade_group_member(r.assignment_group_id) end as profile_id
  ) member
  cross join lateral (
    select public.calculate_final_due_date(
      p_assignment_id, coalesce(r.profile_id, member.profile_id), r.assignment_group_id
    ) as new_eff,
    public._calculate_effective_due_date(p_assignment_id, coalesce(r.profile_id, member.profile_id)) as new_base,
    public._calculate_effective_due_date(
      p_assignment_id, coalesce(r.profile_id, member.profile_id), v_old_due_date, v_old_minutes
    ) as old_base
  ) eff
  cross join lateral (
    -- Minutes this call's exceptions add to this repository's deadline, matched
    -- the way calculate_final_due_date sums exceptions (the profile's own plus
    -- the group's).
    select coalesce(sum(e.hours * 60 + e.minutes), 0) as minutes
    from public.assignment_due_date_exceptions e
    where e.id = any(coalesce(p_exception_ids, '{}'::bigint[]))
      and e.assignment_id = p_assignment_id
      and (
        e.student_id = coalesce(r.profile_id, member.profile_id)
        or (r.assignment_group_id is not null and e.assignment_group_id = r.assignment_group_id)
      )
  ) granted
  cross join lateral (
    select min(p.window_start) as window_start
    from public.deadline_regrade_candidates p
    where p.batch_id = any(coalesce(v_superseded, '{}'::bigint[]))
      and p.repository_id = r.id
  ) prev
  cross join lateral (
    -- least() skips NULLs, so each term only widens the window.
    select eff.new_eff as new_eff,
           least(
             -- Class-wide move: the old lab/regular deadline plus the student's
             -- exceptions, which that save did not change. new_eff - new_base is
             -- the sum of the student's CURRENT exceptions, so this term alone
             -- cannot see a newly granted exception: it adds it to the old
             -- deadline as well and the window comes out empty.
             eff.old_base + (eff.new_eff - eff.new_base),
             -- Newly granted exceptions: the deadline without them.
             case when granted.minutes > 0 then eff.new_eff - granted.minutes * interval '1 minute' end,
             -- A superseded review's window for this repository.
             prev.window_start
           ) as old_eff
  ) win
  left join lateral (
    -- The window is judged on push time (check run created_at), which is what
    -- autograder-create-submission's deadline check uses; the commit's own
    -- timestamp is kept for display only. #NOT-GRADED commits are practice
    -- runs that must never become the graded submission. A row inserted by a
    -- staff manual trigger records when staff asked for grading, not when the
    -- student pushed, so it cannot place a commit inside the window.
    select cr.sha, cr.commit_message,
           coalesce((cr.status->>'commit_date')::timestamptz, cr.created_at) as commit_date,
           cr.created_at as pushed_at
    from public.repository_check_runs cr
    where cr.repository_id = r.id
      and cr.created_at > win.old_eff
      and cr.created_at <= win.new_eff
      and upper(coalesce(cr.commit_message, '')) not like '%#NOT-GRADED%'
      and coalesce(cr.status->>'created_by', '') not like 'manual trigger%'
    order by cr.created_at desc, cr.id desc
    limit 1
  ) cand on true
  left join lateral (
    select a.submission_id as id, a.score
    from public._deadline_regrade_active_state(p_assignment_id, r.profile_id, r.assignment_group_id) a
  ) act on true
  where r.assignment_id = p_assignment_id
    and cand.sha is not null
    -- Only students still enrolled: repositories and their push history
    -- outlive an SIS drop (user_roles.disabled). A group needs one enabled member.
    and exists (
      select 1 from public.user_roles ur
      where ur.class_id = p_class_id and ur.role = 'student' and not ur.disabled
        and (
          ur.private_profile_id = r.profile_id
          or (r.assignment_group_id is not null and ur.private_profile_id in (
                select agm.profile_id from public.assignment_groups_members agm
                where agm.assignment_group_id = r.assignment_group_id))
        )
    )
    -- A personal repository retained after its owner joined a group cannot be
    -- graded (autograder-create-submission rejects it); the group repo covers them.
    and not (
      r.assignment_group_id is null and exists (
        select 1 from public.assignment_groups_members agm
        where agm.assignment_id = p_assignment_id and agm.profile_id = r.profile_id
      )
    )
    -- skip when the candidate commit is already the active submission's commit
    and (act.id is null or not exists (
          select 1 from public.submissions s2 where s2.id = act.id and s2.sha = cand.sha
        ));
  get diagnostics v_count = row_count;

  -- Carry forward work already done in superseded batches on the same commit:
  -- a graded preview does not need re-grading, a skip stays a skip, and a
  -- preview still in flight keeps its reservation. reservation_generation is
  -- unique across batches, so the carried reservation is the same one: its
  -- result or its release applies to both copies.
  if v_superseded is not null then
    update public.deadline_regrade_candidates c
    set staged_submission_id = prev.staged_submission_id,
        staged_score = prev.staged_score,
        staged_status = prev.staged_status,
        staged_triggered_at = prev.staged_triggered_at,
        staged_started_at = prev.staged_started_at,
        staged_error = prev.staged_error,
        staged_run_url = prev.staged_run_url,
        reservation_generation = prev.reservation_generation,
        preview_in_flight = prev.preview_in_flight,
        decision = prev.decision,
        updated_at = now()
    from (
      select distinct on (p.repository_id, p.sha) p.*
      from public.deadline_regrade_candidates p
      where p.batch_id = any(v_superseded) and p.decision <> 'applied'
      order by p.repository_id, p.sha, p.id desc
    ) prev
    where c.batch_id = v_batch_id
      and c.repository_id = prev.repository_id
      and c.sha = prev.sha;
  end if;

  -- Nothing to review: close the batch so the dashboard does not show an empty
  -- "late commits await review" banner.
  if v_count = 0 then
    update public.deadline_regrade_batches
    set status = 'dismissed', updated_at = now()
    where id = v_batch_id;
  end if;

  return v_batch_id;
end;
$$;

revoke all on function public._deadline_regrade_enumerate(bigint, bigint, timestamptz, integer, bigint[])
  from public, anon, authenticated;

create or replace function public.enumerate_deadline_regrade_candidates(
  p_assignment_id bigint,
  p_old_due_date timestamptz,
  p_old_minutes_due_after_lab integer
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_class_id bigint;
  v_new_due_date timestamptz;
  v_has_autograder boolean;
  v_new_minutes integer;
begin
  select class_id, due_date, has_autograder, minutes_due_after_lab
  into v_class_id, v_new_due_date, v_has_autograder, v_new_minutes
  from public.assignments where id = p_assignment_id;
  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;

  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can enumerate deadline regrade candidates'
      using errcode = 'insufficient_privilege';
  end if;

  -- Without an autograder there is no grading workflow to stage, so every
  -- candidate would fail at the trigger's grade.yml preflight.
  if not coalesce(v_has_autograder, false) then
    raise exception 'Assignment % has no autograder; there is nothing to re-grade', p_assignment_id;
  end if;

  -- An extension can come from the base due date OR from the lab offset alone
  -- (minutes_due_after_lab raised, or lab scheduling switched off). Per-student
  -- windows are computed exactly, so a student whose deadline did not move
  -- simply gets an empty window.
  if p_old_due_date is null or v_new_due_date is null
     or (v_new_due_date <= p_old_due_date
         and v_new_minutes is not distinct from p_old_minutes_due_after_lab) then
    raise exception 'The assignment due date or lab offset must have moved later to enumerate late commits';
  end if;

  return public._deadline_regrade_enumerate(
    p_assignment_id, v_class_id, p_old_due_date, p_old_minutes_due_after_lab, '{}'::bigint[]
  );
end;
$$;

-- Called by the due-date-exceptions page after an instructor grants (or adds
-- to) an extension for a student or group. Each exception row is additive, so
-- the old effective deadline is the current one minus the granted exceptions.
-- Returns the batch id (dismissed when nothing is in the window), or NULL when
-- there is nothing to look for: no autograder, or no exception that moves a
-- deadline later.
create or replace function public.enumerate_exception_regrade_candidates(
  p_exception_ids bigint[]
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_assignment_id bigint;
  v_assignment_count integer;
  v_class_id bigint;
  v_has_autograder boolean;
  v_due_date timestamptz;
  v_minutes integer;
begin
  if p_exception_ids is null or cardinality(p_exception_ids) = 0 then
    return null;
  end if;

  select min(e.assignment_id), count(distinct e.assignment_id)
  into v_assignment_id, v_assignment_count
  from public.assignment_due_date_exceptions e
  where e.id = any(p_exception_ids);
  if v_assignment_id is null then
    raise exception 'Due date exceptions not found';
  end if;
  if v_assignment_count > 1 then
    raise exception 'Due date exceptions must all belong to one assignment';
  end if;

  select class_id, has_autograder, due_date, minutes_due_after_lab
  into v_class_id, v_has_autograder, v_due_date, v_minutes
  from public.assignments where id = v_assignment_id;

  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can enumerate deadline regrade candidates'
      using errcode = 'insufficient_privilege';
  end if;

  if not coalesce(v_has_autograder, false) or v_due_date is null then
    return null;
  end if;
  if not exists (
    select 1 from public.assignment_due_date_exceptions e
    where e.id = any(p_exception_ids) and e.hours * 60 + e.minutes > 0
  ) then
    return null;
  end if;

  -- The class-wide schedule did not change: pass the current one, which opens
  -- no class-wide window (an open review's older schedule is still inherited).
  return public._deadline_regrade_enumerate(v_assignment_id, v_class_id, v_due_date, v_minutes, p_exception_ids);
end;
$$;

-- =====================================================================
-- 5. Preview-run reservation (service role only; called by
--    autograder-trigger-grading-workflow and autograder-create-submission).
--    A preview is dispatched on its own tag,
--    refs/tags/pawtograder-preview/<generation>/<sha>. Reserving authorizes
--    the preview against a pending candidate in an open review, takes a
--    generation from deadline_regrade_reservation_seq and marks it in flight.
--    autograder-create-submission stages a run only after
--    regrade_claim_preview_run confirms that the run's tag names a reservation
--    that is still in flight for that commit, so the tag alone (which a
--    repository writer could create) grants nothing, and no staff marker is
--    written to the commit's shared check run.
-- =====================================================================
-- How long a reservation counts as live. A dispatched run can wait in the
-- runner queue for a long time, so the clock that frees a stuck preview for a
-- retry starts when the run reaches autograder-create-submission
-- (staged_started_at), not at dispatch: 30 minutes of running. A run that
-- never starts holds its reservation for a day; a cancelled or failed run is
-- reported by the workflow_run webhook (regrade_fail_preview_run) long before.
-- While this holds, a retry or Finish must wait, the run may still be claimed,
-- and the insert hook still stages it; afterwards none of these.
create or replace function public._deadline_regrade_preview_busy(
  p_in_flight boolean, p_triggered_at timestamptz, p_started_at timestamptz
) returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(p_in_flight, false) and case
    when p_started_at is null then p_triggered_at > now() - interval '24 hours'
    else p_started_at > now() - interval '30 minutes'
  end;
$$;

revoke all on function public._deadline_regrade_preview_busy(boolean, timestamptz, timestamptz) from public, anon;
-- The review page applies the same rule client-side; this grants nothing.
grant execute on function public._deadline_regrade_preview_busy(boolean, timestamptz, timestamptz) to authenticated, service_role;

-- Opening a review copies the open review's candidates, preview state
-- included, under an exclusive per-assignment advisory lock
-- (_deadline_regrade_enumerate). Everything that settles a preview (claim,
-- fail, the result backfill, apply) takes the same lock shared first, so it
-- either finishes before the copy is made or runs after the copy commits and
-- then finds the copy. Without it, a result could land on the replaced
-- review's candidate after the copy and leave the copy in flight.
create or replace function public._deadline_regrade_settle_lock(p_assignment_id bigint)
returns void
language sql
volatile
set search_path = public, pg_temp
as $$
  select pg_advisory_xact_lock_shared(hashtextextended('deadline_regrade_batches:' || p_assignment_id::text, 0));
$$;

revoke all on function public._deadline_regrade_settle_lock(bigint) from public, anon, authenticated;

create or replace function public.regrade_reserve_preview_run(
  p_repository_id bigint,
  p_sha text,
  -- The review the instructor's page shows. When it is no longer the open
  -- review for this commit (a newer one replaced it, or it was closed), the
  -- preview is refused, so a "Grade all" started on the old page cannot
  -- dispatch into the new one.
  p_batch_id bigint default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch_id bigint;
  v_id bigint;
  v_generation integer;
begin
  -- Total lock order across regrade RPCs: lock deadline_regrade_batches FIRST,
  -- then deadline_regrade_candidates, so concurrent reserve / apply / finish
  -- calls serialize without deadlocking.
  if p_batch_id is not null then
    v_batch_id := p_batch_id;
  else
    select b.id into v_batch_id
    from public.deadline_regrade_candidates c
    join public.deadline_regrade_batches b on b.id = c.batch_id and b.status = 'open'
    where c.repository_id = p_repository_id and c.sha = p_sha and c.decision = 'pending'
    order by c.id desc
    limit 1;
  end if;
  if v_batch_id is null then
    raise exception 'No pending deadline regrade candidate for this commit in an open review';
  end if;

  perform 1
  from public.deadline_regrade_batches b
  where b.id = v_batch_id and b.status = 'open'
  for update;
  if not found then
    if p_batch_id is not null then
      raise exception 'This regrade review was replaced or closed; open the current review to grade previews';
    end if;
    raise exception 'No pending deadline regrade candidate for this commit in an open review';
  end if;

  select c.id into v_id
  from public.deadline_regrade_candidates c
  where c.batch_id = v_batch_id
    and c.repository_id = p_repository_id
    and c.sha = p_sha
    and c.decision = 'pending'
  order by c.id desc
  limit 1
  for update of c;
  if v_id is null then
    raise exception 'No pending deadline regrade candidate for this commit in an open review';
  end if;
  -- One live preview per candidate, including a retry of an already graded
  -- one. A retry while the first run is queued would only join the same queue.
  -- Once the run has been running for 30 minutes without a result, a retry may
  -- replace it; the old run's tag then names a dead generation and is refused.
  if exists (
    select 1 from public.deadline_regrade_candidates
    where id = v_id
      and public._deadline_regrade_preview_busy(preview_in_flight, staged_triggered_at, staged_started_at)
  ) then
    raise exception 'A preview for this commit is already being graded';
  end if;

  update public.deadline_regrade_candidates
  set staged_triggered_at = now(),
      staged_started_at = null,
      staged_error = null,
      staged_run_url = null,
      -- A run may already have graded the candidate; keep showing that result
      -- (preview_in_flight tracks the retry).
      staged_status = case when staged_status = 'graded' then 'graded' else 'grading' end,
      reservation_generation = nextval('public.deadline_regrade_reservation_seq'),
      preview_in_flight = true,
      updated_at = now()
  where id = v_id
  returning reservation_generation into v_generation;
  return jsonb_build_object('candidate_id', v_id, 'generation', v_generation);
end;
$$;

create or replace function public.regrade_release_preview_run(
  p_candidate_id bigint,
  p_generation integer
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- Compare-and-swap on the generation: only this reservation, never a newer
  -- retry (another instructor's dispatch may be in flight, and clearing it
  -- would stop polling and re-enable Finish under it). The generation is
  -- unique across batches, so this also releases the copy a later review
  -- carried forward. p_candidate_id also names the assignment whose settle
  -- lock this waits on: a review that is replacing this one finishes copying
  -- the reservation first, and the update below (a later statement, so a
  -- later snapshot) then releases the copy as well.
  perform public._deadline_regrade_settle_lock(
    (select c.assignment_id from public.deadline_regrade_candidates c where c.id = p_candidate_id));
  update public.deadline_regrade_candidates
  set staged_status = case when staged_status = 'grading' then 'none' else staged_status end,
      preview_in_flight = false,
      updated_at = now()
  where reservation_generation = p_generation
    and p_generation > 0
    and preview_in_flight;
end;
$$;

-- autograder-create-submission, for a run dispatched on a preview tag: returns
-- the candidate id if that generation is still in flight for this commit in an
-- open review, otherwise NULL (and the run must not be staged or exempted).
-- Records when the run started: the time it waited for a runner is not held
-- against it. The generation is unique, so a late run is still the right run.
create or replace function public.regrade_claim_preview_run(
  p_repository_id bigint,
  p_sha text,
  p_generation integer
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id bigint;
begin
  if p_generation is null or p_generation <= 0 then
    return null;
  end if;
  -- Waits for a review that is replacing this one to finish copying it (see
  -- _deadline_regrade_enumerate), so the copy sees this update.
  perform public._deadline_regrade_settle_lock(
    (select r.assignment_id from public.repositories r where r.id = p_repository_id));
  -- The generation identifies one reservation, carried copies included. The
  -- run's clock starts at its first claim; a later claim (create-submission
  -- retrying the same run) does not restart it, and once the run has had its
  -- 30 minutes it can no longer be claimed.
  select c.id into v_id
  from public.deadline_regrade_candidates c
  join public.deadline_regrade_batches b on b.id = c.batch_id and b.status = 'open'
  where c.repository_id = p_repository_id
    and c.sha = p_sha
    and c.reservation_generation = p_generation
    and c.decision = 'pending'
    and public._deadline_regrade_preview_busy(c.preview_in_flight, c.staged_triggered_at, c.staged_started_at)
  order by c.id desc
  limit 1;
  if v_id is not null then
    update public.deadline_regrade_candidates c
    set staged_started_at = coalesce(c.staged_started_at, now()), updated_at = now()
    where c.reservation_generation = p_generation
      and c.repository_id = p_repository_id
      and c.sha = p_sha;
  end if;
  return v_id;
end;
$$;

-- A preview run failed for good: autograder-create-submission (no matching
-- files, an oversized archive, ...) or the workflow_run webhook (the run failed
-- or was cancelled before it got that far). End the reservation so the
-- instructor can retry or finish now, and keep the reason and a link to the
-- run for the review page.
create or replace function public.regrade_fail_preview_run(
  p_repository_id bigint,
  p_sha text,
  p_generation integer,
  p_reason text default null,
  p_run_url text default null
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public._deadline_regrade_settle_lock(
    (select r.assignment_id from public.repositories r where r.id = p_repository_id));
  update public.deadline_regrade_candidates
  set staged_status = case when staged_status = 'graded' then 'graded' else 'error' end,
      preview_in_flight = false,
      staged_error = coalesce(left(p_reason, 2000), 'The preview run failed'),
      staged_run_url = coalesce(left(p_run_url, 2000), staged_run_url),
      updated_at = now()
  where repository_id = p_repository_id
    and sha = p_sha
    and reservation_generation = p_generation
    and p_generation > 0
    and preview_in_flight;
end;
$$;

revoke all on function public.regrade_reserve_preview_run(bigint, text, bigint) from public, anon, authenticated;
revoke all on function public.regrade_release_preview_run(bigint, integer) from public, anon, authenticated;
revoke all on function public.regrade_claim_preview_run(bigint, text, integer) from public, anon, authenticated;
revoke all on function public.regrade_fail_preview_run(bigint, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.regrade_reserve_preview_run(bigint, text, bigint) to service_role;
grant execute on function public.regrade_release_preview_run(bigint, integer) to service_role;
grant execute on function public.regrade_claim_preview_run(bigint, text, integer) to service_role;
grant execute on function public.regrade_fail_preview_run(bigint, text, integer, text, text) to service_role;

-- The instructor's way out of a preview whose run never started. A dispatch
-- that failed ambiguously keeps its reservation (GitHub may have created the
-- run), and a request that died between the reservation and the dispatch never
-- released it. Either holds the candidate for a day
-- (_deadline_regrade_preview_busy): Retry is refused and Finish waits.
-- Only a reservation no run has claimed (staged_started_at is null) can be
-- cancelled; a started run finishes or times out in 30 minutes. The candidate
-- moves to a generation no run was dispatched with, so a late run of the
-- cancelled one is ignored at every step: regrade_claim_preview_run does not
-- find it (create-submission refuses the run), and if it was claimed just
-- before the cancel, its result (regrade_backfill_staged_result), finish
-- (regrade_finalize_preview_result) and failure (regrade_fail_preview_run)
-- all bind to a generation no candidate has.
-- Returns status 'cancelled', 'started' (a run has claimed it), or 'changed'
-- (the candidate is no longer waiting on p_generation: it finished, failed,
-- was retried or decided).
create or replace function public.cancel_deadline_regrade_preview(
  p_candidate_id bigint,
  -- The reservation the page showed (deadline_regrade_candidates.reservation_generation).
  p_generation integer
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch_id bigint;
  v_class_id bigint;
  v_assignment_id bigint;
  v_cand record;
begin
  -- Authorize before taking any lock (see apply_deadline_regrade).
  select c.batch_id, c.class_id, c.assignment_id into v_batch_id, v_class_id, v_assignment_id
  from public.deadline_regrade_candidates c where c.id = p_candidate_id;
  if v_batch_id is null then
    raise exception 'Regrade candidate % not found', p_candidate_id;
  end if;
  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can cancel a regrade preview' using errcode = 'insufficient_privilege';
  end if;

  -- The lock order of the other regrade RPCs: the settle lock (shared), the
  -- batch, then the candidate.
  perform public._deadline_regrade_settle_lock(v_assignment_id);
  perform 1 from public.deadline_regrade_batches b where b.id = v_batch_id and b.status = 'open' for update;
  if not found then
    raise exception 'This regrade review was replaced or closed; open the current review';
  end if;
  select * into v_cand from public.deadline_regrade_candidates where id = p_candidate_id for update;
  if v_cand.decision <> 'pending' or not v_cand.preview_in_flight
     or v_cand.reservation_generation is distinct from p_generation then
    return jsonb_build_object('status', 'changed');
  end if;
  if v_cand.staged_started_at is not null then
    return jsonb_build_object('status', 'started');
  end if;

  -- Copies a replaced review carried forward share the generation; end
  -- theirs too, as regrade_release_preview_run does.
  update public.deadline_regrade_candidates c
  set preview_in_flight = false,
      staged_status = case when c.staged_status = 'grading' then 'none' else c.staged_status end,
      reservation_generation = nextval('public.deadline_regrade_reservation_seq'),
      updated_at = now()
  where c.reservation_generation = p_generation
    and c.preview_in_flight
    and c.staged_started_at is null;
  return jsonb_build_object('status', 'cancelled');
end;
$$;

revoke all on function public.cancel_deadline_regrade_preview(bigint, integer) from public, anon;
grant execute on function public.cancel_deadline_regrade_preview(bigint, integer) to authenticated, service_role;

-- =====================================================================
-- 6. Backfill staged result when grading completes
-- =====================================================================
create or replace function public.regrade_backfill_staged_result()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub record;
  v_row record;
begin
  if TG_OP = 'DELETE' then
    v_row := OLD;
  else
    v_row := NEW;
  end if;
  -- Only care about primary (non-what-if) results attached to a submission.
  if v_row.submission_id is null or v_row.rerun_for_submission_id is not null then
    return v_row;
  end if;

  select id, assignment_id, sha, profile_id, assignment_group_id, is_staged, staged_generation
  into v_sub
  from public.submissions where id = v_row.submission_id;
  if not found or not v_sub.is_staged then
    return v_row;
  end if;

  perform public._deadline_regrade_settle_lock(v_sub.assignment_id);

  if TG_OP = 'DELETE' then
    -- autograder-create-submission deletes a reused preview's result before it
    -- re-ingests the same run. Until the run posts again the candidate has no
    -- result, so it must not offer Promote on the deleted one.
    update public.deadline_regrade_candidates c
    set staged_submission_id = null,
        staged_score = null,
        staged_status = 'grading',
        -- A run already in flight keeps its clock; otherwise (a staff rerun of
        -- the preview) this is a new run and its 30 minutes start now.
        staged_triggered_at = case when c.preview_in_flight then c.staged_triggered_at else now() end,
        staged_started_at = case when c.preview_in_flight then coalesce(c.staged_started_at, now()) else now() end,
        preview_in_flight = true,
        updated_at = now()
    where c.staged_submission_id = v_sub.id
      and c.decision = 'pending';
    return v_row;
  end if;

  -- Bind each completion to the reservation whose tag it ran on. Generations
  -- are unique across candidates and batches, so a stale run cannot complete a
  -- retry or a later review's reservation of the same commit. A staged row
  -- without a generation belongs to no reservation and attaches nowhere.
  -- autograder-submit-feedback writes the result row first and its test rows,
  -- output and artifacts in later requests, so a result without errors is not
  -- complete yet: the candidate stays 'grading' and in flight until
  -- regrade_finalize_preview_result marks it graded at the end of that
  -- function. A failure it records in grader_results.errors ends the preview
  -- here. If the finalize call never comes, the run's 30 minutes run out
  -- (_deadline_regrade_preview_busy) and the instructor can grade it again.
  update public.deadline_regrade_candidates c
  set staged_submission_id = v_sub.id,
      -- A failed result's score (0) is not a grade.
      staged_score = case when NEW.errors is null then NEW.score end,
      staged_status = case when NEW.errors is null then 'grading' else 'error' end,
      staged_error = case
        when NEW.errors is null then null
        -- The synthetic row recordMissingGraderResult inserts carries no
        -- user_visible_message; keep the reason regrade_fail_preview_run
        -- stored from the workflow run instead of replacing it. Without one,
        -- use the row's own message: recordMissingGraderResult and
        -- autograder-create-submission's missing-files row put a fixed or
        -- file-list message in errors.error as a string. Only a string:
        -- autograder-submit-feedback's catch-all stores a serialized
        -- exception object there, which is not for display.
        else coalesce(
          left(NEW.errors->>'user_visible_message', 2000),
          c.staged_error,
          case when json_typeof(NEW.errors->'error') = 'string'
            then left(NEW.errors->>'error', 2000) end,
          'The preview''s feedback could not be recorded')
      end,
      staged_triggered_at = case
        when NEW.errors is null and not c.preview_in_flight then now() else c.staged_triggered_at end,
      staged_started_at = case
        when NEW.errors is not null then c.staged_started_at
        when c.preview_in_flight then coalesce(c.staged_started_at, now())
        else now()
      end,
      preview_in_flight = NEW.errors is null,
      updated_at = now()
  from public.deadline_regrade_batches b
  where c.batch_id = b.id
    and b.status = 'open'
    and c.assignment_id = v_sub.assignment_id
    and c.sha = v_sub.sha
    and c.decision = 'pending'
    and v_sub.staged_generation is not null
    and c.reservation_generation = v_sub.staged_generation
    and (
      (v_sub.assignment_group_id is not null and c.assignment_group_id = v_sub.assignment_group_id)
      or (v_sub.assignment_group_id is null and c.profile_id = v_sub.profile_id)
    );

  return NEW;
end;
$$;

drop trigger if exists trg_regrade_backfill_staged_result on public.grader_results;
-- Also on score and errors updates: autograder-submit-feedback resolves a
-- duplicate result for a submission (a retried preview run) by rewriting the
-- existing row, and records a later failure in errors. And on delete, when a
-- run's re-ingestion clears the result it posted earlier.
create trigger trg_regrade_backfill_staged_result
  after insert or update of score, errors or delete on public.grader_results
  for each row execute function public.regrade_backfill_staged_result();

-- autograder-submit-feedback, after it has written every part of a preview's
-- feedback without error: the preview becomes promotable. Returns whether a
-- candidate was marked graded. Bound like the backfill: the result's
-- submission must be a staged preview whose generation is the candidate's
-- reservation, in an open review.
create or replace function public.regrade_finalize_preview_result(p_grader_result_id bigint)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_gr record;
  v_sub record;
  v_count integer;
begin
  select gr.submission_id, gr.score, gr.errors, gr.rerun_for_submission_id into v_gr
  from public.grader_results gr
  where gr.id = p_grader_result_id;
  if not found or v_gr.submission_id is null or v_gr.rerun_for_submission_id is not null
     or v_gr.errors is not null then
    return false;
  end if;
  select s.id, s.assignment_id, s.is_staged, s.staged_generation into v_sub
  from public.submissions s
  where s.id = v_gr.submission_id;
  if not found or not v_sub.is_staged or v_sub.staged_generation is null then
    return false;
  end if;

  perform public._deadline_regrade_settle_lock(v_sub.assignment_id);
  update public.deadline_regrade_candidates c
  set staged_status = 'graded',
      staged_score = v_gr.score,
      staged_error = null,
      preview_in_flight = false,
      updated_at = now()
  from public.deadline_regrade_batches b
  where c.batch_id = b.id
    and b.status = 'open'
    and c.staged_submission_id = v_sub.id
    and c.reservation_generation = v_sub.staged_generation
    and c.decision = 'pending'
    and c.staged_status = 'grading';
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function public.regrade_finalize_preview_result(bigint) from public, anon, authenticated;
grant execute on function public.regrade_finalize_preview_result(bigint) to service_role;

-- =====================================================================
-- 6b. Students cannot read a preview's results until it is promoted
--     autograder-submit-feedback copies the submission's profile and group
--     onto grader_results, grader_result_tests, grader_result_output and
--     submission_artifacts, and their student SELECT branches authorize by
--     those columns without looking at the submission. Hiding the submission
--     row (above) therefore does not hide its score. These helpers are
--     SECURITY DEFINER because the student cannot see the staged submission
--     row they need to inspect.
--     The policies apply to every role, so anon must be able to execute the
--     helpers. They answer only signed-in callers: anon gets false and so
--     cannot probe which submission ids are previews. (The student branches
--     need auth.uid() anyway, so false hides nothing from anon.)
-- =====================================================================
create or replace function public.submission_is_staged_preview(p_submission_id bigint)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select auth.uid() is not null
     and coalesce((select s.is_staged from public.submissions s where s.id = p_submission_id), false);
$$;

create or replace function public.grader_result_is_staged_preview(p_grader_result_id bigint)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select auth.uid() is not null and coalesce((
    select s.is_staged
    from public.grader_results gr
    join public.submissions s on s.id = gr.submission_id
    where gr.id = p_grader_result_id
  ), false);
$$;

revoke all on function public.submission_is_staged_preview(bigint) from public;
revoke all on function public.grader_result_is_staged_preview(bigint) from public;
grant execute on function public.submission_is_staged_preview(bigint) to anon, authenticated, service_role;
grant execute on function public.grader_result_is_staged_preview(bigint) to anon, authenticated, service_role;

-- Same expressions as the current policies, with the student branches gated on
-- the parent submission not being a preview. Staff branches are unchanged.
ALTER POLICY "visible to instructors graders and self" ON public.grader_results
USING (
  (class_id IN (
    SELECT up.class_id FROM public.user_privileges up
    WHERE up.user_id = auth.uid() AND up.role = ANY (ARRAY['instructor'::public.app_role, 'grader'::public.app_role])
  ))
  OR (
    (
      (profile_id IN (
        SELECT up.private_profile_id FROM public.user_privileges up
        WHERE up.user_id = auth.uid() AND up.private_profile_id IS NOT NULL
      ))
      OR (assignment_group_id IS NOT NULL AND assignment_group_id IN (
        SELECT agm.assignment_group_id
        FROM public.assignment_groups_members agm
        JOIN public.user_privileges up ON up.private_profile_id = agm.profile_id
        WHERE up.user_id = auth.uid()
      ))
    )
    AND NOT public.submission_is_staged_preview(submission_id)
  )
);

ALTER POLICY "visible to instructors graders and self" ON public.grader_result_tests
USING (
  (class_id IN (
    SELECT up.class_id FROM public.user_privileges up
    WHERE up.user_id = auth.uid() AND up.role = ANY (ARRAY['instructor'::public.app_role, 'grader'::public.app_role])
  ))
  OR (
    (
      (is_released = true AND student_id IN (
        SELECT up.private_profile_id FROM public.user_privileges up
        WHERE up.user_id = auth.uid() AND up.private_profile_id IS NOT NULL
      ))
      OR (assignment_group_id IS NOT NULL AND assignment_group_id IN (
        SELECT agm.assignment_group_id
        FROM public.assignment_groups_members agm
        JOIN public.user_privileges up ON up.private_profile_id = agm.profile_id
        WHERE up.user_id = auth.uid()
      ))
    )
    AND NOT public.submission_is_staged_preview(submission_id)
  )
);

ALTER POLICY "visible to instructors and graders always, and self conditional" ON public.grader_result_output
USING (
  (class_id IN (
    SELECT up.class_id FROM public.user_privileges up
    WHERE up.user_id = auth.uid() AND up.role = ANY (ARRAY['instructor'::public.app_role, 'grader'::public.app_role])
  ))
  OR (
    visibility = 'visible'::public.feedback_visibility
    AND (
      (student_id IN (
        SELECT up.private_profile_id FROM public.user_privileges up
        WHERE up.user_id = auth.uid() AND up.private_profile_id IS NOT NULL
      ))
      OR (assignment_group_id IS NOT NULL AND assignment_group_id IN (
        SELECT agm.assignment_group_id
        FROM public.assignment_groups_members agm
        JOIN public.user_privileges up ON up.private_profile_id = agm.profile_id
        WHERE up.user_id = auth.uid()
      ))
    )
    AND NOT public.grader_result_is_staged_preview(grader_result_id)
  )
);

ALTER POLICY "instructors, graders view all in class, students view own" ON public.submission_artifacts
USING (
  (class_id IN (
    SELECT up.class_id FROM public.user_privileges up
    WHERE up.user_id = auth.uid() AND up.role = ANY (ARRAY['instructor'::public.app_role, 'grader'::public.app_role])
  ))
  OR (
    (
      (profile_id IN (
        SELECT up.private_profile_id FROM public.user_privileges up
        WHERE up.user_id = auth.uid() AND up.private_profile_id IS NOT NULL
      ))
      OR (assignment_group_id IS NOT NULL AND assignment_group_id IN (
        SELECT agm.assignment_group_id
        FROM public.assignment_groups_members agm
        JOIN public.user_privileges up ON up.private_profile_id = agm.profile_id
        WHERE up.user_id = auth.uid()
      ))
    )
    AND NOT public.submission_is_staged_preview(submission_id)
  )
);

-- =====================================================================
-- 6c. What Promote would replace
--     Promote deactivates the student's active submission. Its grading
--     review's hand-graded comments stay on that submission and the promoted
--     row starts with a fresh, unreleased review, so the comparison has to be
--     on the review totals (hand points included), and a completed, released
--     or commented review, or one with a tweak or an individual adjustment,
--     needs the instructor's explicit acknowledgement.
--     A submission that is newer than the candidate commit is never replaced.
--     The review page (deadline_regrade_comparisons) and apply_deadline_regrade
--     read the same helpers, so what the page shows is what apply checks.
-- =====================================================================

-- The member whose lab schedule a group's deadline is computed from: the one
-- added to the group first. calculate_final_due_date needs a profile for the
-- lab offset, and enumeration and apply must use the same one.
create or replace function public._deadline_regrade_group_member(p_assignment_group_id bigint)
returns uuid
language sql
stable
set search_path = public, pg_temp
as $$
  select agm.profile_id
  from public.assignment_groups_members agm
  where agm.assignment_group_id = p_assignment_group_id
  order by agm.id
  limit 1;
$$;

-- When a submission's commit was pushed: the commit's push-recorded check run,
-- the same clock candidates use. A staff-triggered run of an older commit is
-- therefore as old as that commit, not as old as the run. Falls back to when
-- the row was created if no push was recorded.
create or replace function public._deadline_regrade_submission_pushed_at(p_submission_id bigint)
returns timestamptz
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(
    (select min(cr.created_at)
     from public.repository_check_runs cr
     where cr.repository_id = s.repository_id
       and cr.sha = s.sha
       and coalesce(cr.status->>'created_by', '') not like 'manual trigger%'),
    s.created_at)
  from public.submissions s
  where s.id = p_submission_id;
$$;

-- The score a submission's grade shows: its grading review's total when it has
-- one (autograder tests + hand grading + tweak), else the autograder score.
create or replace function public._deadline_regrade_submission_score(p_submission_id bigint)
returns numeric
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(
    (select sr.total_score from public.submission_reviews sr where sr.id = s.grading_review_id),
    (select gr.score from public.grader_results gr
     where gr.submission_id = s.id and gr.rerun_for_submission_id is null
     order by gr.id desc limit 1))
  from public.submissions s
  where s.id = p_submission_id;
$$;

-- The active submission a promotion for this student or group would replace.
--
-- Hand grading leaves out the autograder's annotations. autograder-submit-feedback
-- (insertComments) writes them as grading comments by the author the grader
-- names: a profile of that name in the class, or a new private profile that no
-- user holds. A person's comment always has an author they hold
-- (authorizeforprofile(author) in the comment insert policies), so a comment
-- whose author no user_roles row holds is the autograder's.
--
-- An annotation a person has acted on is hand grading, because the preview's
-- grader posts it again as it was: one a person deleted (the grading page and
-- a CLI comment import in sync mode set only deleted_at), or one with a regrade
-- request past draft (resolving it can change its points). Deleting a rubric
-- check deletes every comment on it in one statement that also sets edited_at
-- to the same time and clears rubric_check_id; the check is gone for the
-- preview too, so those deletions are not hand grading. Hand-graded points
-- count what a person changed: a deleted annotation's points, and a regraded
-- one's change from its initial points.
--
-- Three cases come out wrong:
--  * Editing an annotation's points or check on the grading page leaves no
--    mark. Those writes set no edited_at or edited_by, and updated_at also
--    moves on release, on regrade-request links and on rubric point changes,
--    so the edit still counts as the autograder's.
--  * Annotations by an author named like an enrolled person count as hand
--    grading.
--  * A staff member's comments count as the autograder's once their
--    user_roles row is deleted (an enrollment sync that removes them).
create or replace function public._deadline_regrade_active_state(
  p_assignment_id bigint, p_profile_id uuid, p_assignment_group_id bigint
) returns table (
  submission_id bigint,
  score numeric,
  autograder_score numeric,
  released boolean,
  completed boolean,
  -- The review total less the autograder's tests and annotations: hand grading,
  -- tweak and individual adjustments.
  hand_points numeric,
  -- Grading comments, not counting the autograder's annotations unless a
  -- person deleted one or a regrade request was opened on it.
  comment_count integer,
  pushed_at timestamptz,
  hand_graded boolean,
  -- Individual adjustments (per_student_tweaks) that are numbers other than 0.
  student_tweak_count integer,
  -- What the instructor confirms: changes whenever the review, its release or
  -- completion, its total or adjustments, a group member's line or which
  -- member an assign-to-student part belongs to, or any grading comment
  -- changes (annotations included).
  -- apply_deadline_regrade compares it with the one the page showed.
  state_token text,
  -- Each group member's released line (per_student_grading_totals).
  per_student_totals jsonb
)
language sql
stable
set search_path = public, pg_temp
as $$
  with active as (
    select s.id
    from public.submissions s
    where s.assignment_id = p_assignment_id
      and s.is_active
      and (
        (p_assignment_group_id is not null and s.assignment_group_id = p_assignment_group_id)
        or (p_assignment_group_id is null and s.profile_id = p_profile_id and s.assignment_group_id is null)
      )
    order by s.id desc
    limit 1
  ),
  comments as (
    select x.*,
           not exists (
             select 1 from public.user_roles ur
             where ur.private_profile_id = x.author or ur.public_profile_id = x.author
           ) as annotation,
           rr.regraded is not null as regraded,
           rr.initial_points
    from active a
    cross join lateral (
      select c.author, c.submission_review_id, c.rubric_check_id, c.points, c.deleted_at, c.edited_at,
             c.regrade_request_id, greatest(c.created_at, c.updated_at, c.edited_at, c.deleted_at) as changed_at
      from public.submission_comments c where c.submission_id = a.id
      union all
      select c.author, c.submission_review_id, c.rubric_check_id, c.points, c.deleted_at, c.edited_at,
             c.regrade_request_id, greatest(c.created_at, c.updated_at, c.edited_at, c.deleted_at)
      from public.submission_file_comments c where c.submission_id = a.id
      union all
      select c.author, c.submission_review_id, c.rubric_check_id, c.points, c.deleted_at, c.edited_at,
             c.regrade_request_id, greatest(c.created_at, c.updated_at, c.edited_at, c.deleted_at)
      from public.submission_artifact_comments c where c.submission_id = a.id
    ) x
    left join lateral (
      select true as regraded, r.initial_points
      from public.submission_regrade_requests r
      where r.id = x.regrade_request_id and r.status <> 'draft'
    ) rr on true
  ),
  classified as (
    select c.*,
           c.annotation and (
             c.regraded
             -- Deleted, but not by deleting its rubric check.
             or (c.deleted_at is not null
                 and not (c.rubric_check_id is null and c.edited_at is not distinct from c.deleted_at))
           ) as touched
    from comments c
  )
  select
    s.id,
    public._deadline_regrade_submission_score(s.id),
    (select gr.score from public.grader_results gr
     where gr.submission_id = s.id and gr.rerun_for_submission_id is null
     order by gr.id desc limit 1),
    coalesce(sr.released, false),
    sr.completed_at is not null,
    sr.total_score - sr.total_autograde_score - ag.points,
    cm.n,
    public._deadline_regrade_submission_pushed_at(s.id),
    coalesce(sr.released, false) or sr.completed_at is not null or cm.n > 0 or coalesce(sr.tweak, 0) <> 0
      or tw.n > 0,
    tw.n,
    -- Times as epoch seconds: format('%s') of a timestamptz depends on the
    -- session's TimeZone and DateStyle.
    md5(format('%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s',
      s.id, sr.id, coalesce(sr.released, false), extract(epoch from sr.completed_at), sr.total_score, sr.tweak,
      sr.per_student_tweaks, sr.per_student_grading_totals, sr.rubric_part_student_assignments,
      cm.n_all, extract(epoch from cm.last_change))),
    sr.per_student_grading_totals
  from active a
  join public.submissions s on s.id = a.id
  left join public.submission_reviews sr on sr.id = s.grading_review_id
  cross join lateral (
    select count(*) filter (where (x.deleted_at is null and not x.annotation) or x.touched)::integer as n,
           count(*) filter (where x.deleted_at is null)::integer as n_all,
           max(x.changed_at) as last_change
    from classified x
  ) cm
  -- What the annotations add to the review total as the autograder posted
  -- them: each criterion's score with the people's comments and the
  -- annotations (a deleted one included, a regraded one at its initial
  -- points), less its score with the people's comments alone, scored the way
  -- _submission_review_recompute_scores scores a criterion. (The total's cap
  -- at the assignment's points and floor at 0 are not taken into account.)
  cross join lateral (
    select coalesce(sum(
      case
        when cr.is_deduction_only then greatest(-p.all_points, -cr.total_points)
        when cr.is_additive then least(p.all_points, cr.total_points)
        else greatest(cr.total_points - p.all_points, 0)
      end
      - case
        when cr.is_deduction_only then greatest(-p.hand_points, -cr.total_points)
        when cr.is_additive then least(p.hand_points, cr.total_points)
        else greatest(cr.total_points - p.hand_points, 0)
      end), 0) as points
    from (
      select ch.rubric_criteria_id,
             coalesce(sum(case when x.touched then coalesce(x.initial_points, x.points) else x.points end), 0)
               as all_points,
             coalesce(sum(x.points) filter (where not x.annotation), 0) as hand_points
      from classified x
      join public.rubric_checks ch on ch.id = x.rubric_check_id
      where x.submission_review_id = sr.id and (x.deleted_at is null or x.touched)
      group by ch.rubric_criteria_id
      having bool_or(x.annotation)
    ) p
    join public.rubric_criteria cr on cr.id = p.rubric_criteria_id and cr.rubric_id = sr.rubric_id
  ) ag
  -- The recompute adds every map entry that casts to a finite number; count
  -- the ones that change a score (not empty, not zero, not junk).
  cross join lateral (
    select count(*)::integer as n
    from jsonb_each(case when jsonb_typeof(sr.per_student_tweaks) = 'object'
                         then sr.per_student_tweaks else '{}'::jsonb end) e
    where trim(e.value #>> '{}') ~ '^[+-]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][+-]?[0-9]+)?$'
      and trim(e.value #>> '{}') !~ '^[+-]?0*[.]?0*([eE][+-]?[0-9]+)?$'
  ) tw;
$$;

revoke all on function public._deadline_regrade_group_member(bigint) from public, anon, authenticated;
revoke all on function public._deadline_regrade_submission_pushed_at(bigint) from public, anon, authenticated;
revoke all on function public._deadline_regrade_submission_score(bigint) from public, anon, authenticated;
revoke all on function public._deadline_regrade_active_state(bigint, uuid, bigint) from public, anon, authenticated;

-- The review page's live comparison for every candidate in a batch.
create or replace function public.deadline_regrade_comparisons(p_batch_id bigint)
returns table (
  candidate_id bigint,
  current_submission_id bigint,
  current_score numeric,
  current_autograder_score numeric,
  current_released boolean,
  current_completed boolean,
  current_hand_points numeric,
  current_comment_count integer,
  current_pushed_at timestamptz,
  current_student_tweak_count integer,
  current_state text,
  staged_submission_id bigint,
  staged_score numeric,
  needs_acknowledgement boolean,
  newer_than_candidate boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_class_id bigint;
begin
  select b.class_id into v_class_id from public.deadline_regrade_batches b where b.id = p_batch_id;
  if v_class_id is null then
    raise exception 'Regrade batch % not found', p_batch_id;
  end if;
  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can review late commits' using errcode = 'insufficient_privilege';
  end if;
  return query
  select
    c.id,
    a.submission_id,
    a.score,
    a.autograder_score,
    a.released,
    a.completed,
    a.hand_points,
    a.comment_count,
    a.pushed_at,
    a.student_tweak_count,
    a.state_token,
    c.staged_submission_id,
    -- A failed preview has no score. Its result row says 0 (the synthetic
    -- missing-result row, or a run that crashed before grading anything), and
    -- that is not a grade.
    case when c.staged_submission_id is not null and c.staged_status <> 'error'
      then public._deadline_regrade_submission_score(c.staged_submission_id) end,
    coalesce(a.hand_graded, false),
    coalesce(a.pushed_at > coalesce(c.pushed_at, c.commit_date), false)
  from public.deadline_regrade_candidates c
  left join lateral public._deadline_regrade_active_state(c.assignment_id, c.profile_id, c.assignment_group_id) a on true
  where c.batch_id = p_batch_id
  order by c.id;
end;
$$;

revoke all on function public.deadline_regrade_comparisons(bigint) from public, anon;
grant execute on function public.deadline_regrade_comparisons(bigint) to authenticated, service_role;

-- =====================================================================
-- 7. Apply (promote) a candidate's staged submission
-- =====================================================================
create or replace function public.apply_deadline_regrade(
  p_candidate_id bigint,
  -- Compare-and-swap: the comparison the instructor was looking at when they
  -- pressed Promote (and accepted or skipped the lower-score confirmation).
  -- Promotion goes ahead only if these still hold under lock.
  p_expected_current_submission_id bigint,
  p_expected_current_score numeric,
  -- The preview the page showed. A later run can replace the candidate's
  -- staged submission with one of the same score, so the score alone does not
  -- identify what the instructor reviewed.
  -- Both scores are what deadline_regrade_comparisons reports: the grading
  -- review's total (hand grading included), or the autograder score when the
  -- submission has no grading review.
  p_expected_staged_submission_id bigint,
  p_expected_staged_score numeric,
  -- The instructor confirmed that the active submission's hand grading,
  -- completion or release is replaced (the page names what is lost).
  -- Without it, Promote refuses with status 'needs_acknowledgement'.
  p_acknowledge_hand_grading boolean default false,
  -- deadline_regrade_comparisons.current_state as the page showed it. Any
  -- change to the active submission's review or grading comments since then
  -- (a release with the same total, say) returns 'active_changed', so an
  -- acknowledgement only covers the grading the instructor saw.
  p_expected_current_state text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch_id bigint;
  v_cand record;
  v_staged_id bigint;
  v_straggler_sub_id bigint;
  v_old_sub_id bigint;
  v_old_score numeric;
  v_creator uuid;
  v_creator_name text;
  v_counter_group bigint;
  v_counter_profile uuid;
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
begin
  -- Authorize before taking any lock, so a caller from another class cannot
  -- hold this class's rows. class_id, batch_id and assignment_id never change
  -- on a candidate row, so an unlocked read is enough.
  select c.batch_id, c.class_id, c.assignment_id into v_batch_id, v_class_id, v_assignment_id
  from public.deadline_regrade_candidates c where c.id = p_candidate_id;
  if v_batch_id is null then
    raise exception 'Regrade candidate % not found', p_candidate_id;
  end if;
  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can apply regrades' using errcode = 'insufficient_privilege';
  end if;

  -- Total lock order across regrade RPCs: the per-assignment settle lock
  -- (shared; see _deadline_regrade_settle_lock), then deadline_regrade_batches,
  -- then deadline_regrade_candidates.
  perform public._deadline_regrade_settle_lock(v_assignment_id);
  perform 1 from public.deadline_regrade_batches b
  where b.id = v_batch_id
  for update;

  -- Then the preview the page showed, and its result, BEFORE the candidate.
  -- autograder-submit-feedback writes a preview's grader_results row (taking
  -- a key-share lock on the submission, or the row lock on a rewrite) and the
  -- backfill trigger then updates the candidate. Taking the candidate first
  -- here would wait on those rows while that transaction waits on the
  -- candidate: a deadlock. The staged id is re-checked under the candidate
  -- lock below.
  if p_expected_staged_submission_id is not null then
    perform 1 from public.submissions s where s.id = p_expected_staged_submission_id for update of s;
    perform 1 from public.grader_results gr
    where gr.submission_id = p_expected_staged_submission_id and gr.rerun_for_submission_id is null
    for update of gr;
  end if;

  -- Lock the candidate so overlapping calls (double click, two instructors)
  -- serialize: the second one sees decision = 'applied' and returns early
  -- instead of promoting and notifying a second time.
  select * into v_cand from public.deadline_regrade_candidates where id = p_candidate_id for update;
  if v_cand.id is null then
    raise exception 'Regrade candidate % not found', p_candidate_id;
  end if;
  if v_cand.decision = 'applied' then
    return jsonb_build_object('status', 'already_applied');
  end if;
  if v_cand.decision <> 'pending' then
    raise exception 'Candidate % was %; only pending candidates can be promoted', p_candidate_id, v_cand.decision;
  end if;
  if not exists (
    select 1 from public.deadline_regrade_batches b
    where b.id = v_cand.batch_id and b.status = 'open'
  ) then
    raise exception 'Candidate % belongs to a regrade review that is no longer open', p_candidate_id;
  end if;
  if v_cand.staged_submission_id is null then
    raise exception 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  end if;
  v_staged_id := v_cand.staged_submission_id;
  -- A different preview is attached than the one the page showed (a retry
  -- finished in between). Its row was not locked above, so return before
  -- touching it and let the instructor look at the new one.
  if v_staged_id is distinct from p_expected_staged_submission_id then
    return jsonb_build_object(
      'status', 'active_changed',
      'old_submission_id', v_cand.current_submission_id,
      'old_score', v_cand.current_score,
      'new_submission_id', v_staged_id,
      'new_score', v_cand.staged_score
    );
  end if;
  -- Only a complete result is promotable: autograder-submit-feedback has
  -- written all of it (regrade_finalize_preview_result marked it graded), one
  -- exists (a re-ingested run deletes the earlier one first) and feedback was
  -- written without errors.
  if v_cand.staged_status <> 'graded' then
    raise exception 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  end if;
  select true, gr.errors into v_staged_has_result, v_staged_errors
  from public.grader_results gr
  where gr.submission_id = v_staged_id and gr.rerun_for_submission_id is null
  order by gr.id desc
  limit 1;
  if v_staged_has_result is null then
    raise exception 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  end if;
  if v_staged_errors is not null then
    raise exception 'The preview for candidate % failed to record its feedback; grade it again before promoting', p_candidate_id;
  end if;
  if exists (select 1 from public.submissions where id = v_staged_id and is_not_graded) then
    raise exception 'Candidate % is a #NOT-GRADED submission and cannot be promoted', p_candidate_id;
  end if;

  -- Take the same per-student (or per-group) submission_ordinal_counters row
  -- lock that submissions_insert_hook_optimized takes for every insert. That
  -- serializes this promotion with ordinary submissions: one committed before
  -- the lock is visible to the snapshot read below, and one arriving later
  -- waits until this transaction commits. The row is created if the student
  -- has never submitted (next_ordinal = 1 matches what the hook would assign).
  if v_cand.assignment_group_id is not null then
    v_counter_group := v_cand.assignment_group_id;
    v_counter_profile := '00000000-0000-0000-0000-000000000000'::uuid;
  else
    v_counter_group := 0;
    v_counter_profile := v_cand.profile_id;
  end if;
  insert into public.submission_ordinal_counters
    (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
  values (v_cand.assignment_id, v_counter_group, v_counter_profile, 1, now())
  on conflict (assignment_id, assignment_group_id, profile_id) do nothing;
  perform 1 from public.submission_ordinal_counters
  where assignment_id = v_cand.assignment_id
    and assignment_group_id = v_counter_group
    and profile_id = v_counter_profile
  for update;

  -- A group promotion also demotes members' individual submissions, and
  -- submission_set_active serializes an individual activation on the
  -- member's OWN counter. So lock every member's individual counter too
  -- (profile order, to keep a consistent lock order).
  if v_cand.assignment_group_id is not null then
    insert into public.submission_ordinal_counters
      (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    select v_cand.assignment_id, 0, agm.profile_id, 1, now()
    from public.assignment_groups_members agm
    where agm.assignment_group_id = v_cand.assignment_group_id
    on conflict (assignment_id, assignment_group_id, profile_id) do nothing;
    perform 1 from public.submission_ordinal_counters soc
    where soc.assignment_id = v_cand.assignment_id
      and soc.assignment_group_id = 0
      and soc.profile_id in (
        select agm.profile_id from public.assignment_groups_members agm
        where agm.assignment_group_id = v_cand.assignment_group_id
      )
    order by soc.profile_id
    for update;

    -- Refuse to promote a group preview while any member still has a straggler
    -- active individual submission: the review UI only compares against the
    -- group's active submission, so demoting an individual submission here
    -- could silently replace a higher individual grade without confirmation
    -- and report old_score = null in the student's notification.
    select s.id into v_straggler_sub_id
    from public.submissions s
    join public.assignment_groups_members agm
      on agm.assignment_id = v_cand.assignment_id
     and agm.assignment_group_id = v_cand.assignment_group_id
     and agm.profile_id = s.profile_id
    where s.assignment_id = v_cand.assignment_id
      and s.assignment_group_id is null
      and s.is_active
    order by s.id
    limit 1;
    if v_straggler_sub_id is not null then
      raise exception 'Cannot promote group commit while a group member still has an active individual submission (id %); resolve or deactivate individual submissions first',
        v_straggler_sub_id;
    end if;
  end if;

  -- Lock the grader results of the active submission and the preview, then
  -- their grading reviews, then the submissions, and only then read the
  -- comparison. In this order:
  --   * grader result before review: feedback ingestion holds the result (its
  --     own row, or the key-share lock of a test row's foreign key) when the
  --     review recompute asks for the review.
  --   * review before submissions: a grading comment's insert holds the review
  --     (lock_submission_review_for_comment) when its foreign-key check asks
  --     for a key-share lock on the submission, which FOR UPDATE below blocks.
  -- Holding the review keeps a release, completion, tweak or comment change
  -- from landing between the comparison and the promotion.
  -- FOR UPDATE on the submissions conflicts with the FOR KEY SHARE lock that a
  -- new grader_results row's foreign-key check takes on its submission, so
  -- autograder-submit-feedback cannot insert a FIRST result for either one
  -- between the comparison below and the promotion. (A first result arriving
  -- in the same instant can still deadlock with this; PostgreSQL then aborts
  -- one of the two and the instructor presses Promote again.)
  perform 1 from public.grader_results gr
  where gr.rerun_for_submission_id is null
    and gr.submission_id in (
      select s.id from public.submissions s
      where s.assignment_id = v_cand.assignment_id
        and (s.is_active or s.id = v_staged_id)
        and (
          (v_cand.assignment_group_id is not null and s.assignment_group_id = v_cand.assignment_group_id)
          or (v_cand.assignment_group_id is null and s.profile_id = v_cand.profile_id and s.assignment_group_id is null)
        )
    )
  order by gr.id
  for update of gr;

  -- The preview's review too: its total is the staged score compared below.
  perform 1 from public.submission_reviews sr
  where sr.id in (
    select s.grading_review_id from public.submissions s
    where s.assignment_id = v_cand.assignment_id
      and (s.is_active or s.id = v_staged_id)
      and (
        (v_cand.assignment_group_id is not null and s.assignment_group_id = v_cand.assignment_group_id)
        or (v_cand.assignment_group_id is null and s.profile_id = v_cand.profile_id and s.assignment_group_id is null)
      )
  )
  order by sr.id
  for update of sr;

  perform 1 from public.submissions s
  where s.assignment_id = v_cand.assignment_id
    and (s.is_active or s.id = v_staged_id)
    and (
      (v_cand.assignment_group_id is not null and s.assignment_group_id = v_cand.assignment_group_id)
      or (v_cand.assignment_group_id is null and s.profile_id = v_cand.profile_id and s.assignment_group_id is null)
    )
  order by s.id
  for update of s;

  -- The currently-active submission and its score (the "before"), and the
  -- preview's score, both as the page shows them (6c).
  select * into v_state
  from public._deadline_regrade_active_state(v_cand.assignment_id, v_cand.profile_id, v_cand.assignment_group_id);
  v_old_sub_id := v_state.submission_id;
  v_old_score := v_state.score;
  v_new_score := public._deadline_regrade_submission_score(v_staged_id);

  -- The student pushed again after the commit under review, and that push is
  -- the active submission now (an on-time push after the exception was
  -- saved). Replacing it with an older commit is never what the extension
  -- meant, whatever the scores, so refuse outright rather than ask again.
  if v_state.submission_id is not null
     and v_state.pushed_at > coalesce(v_cand.pushed_at, v_cand.commit_date) then
    update public.deadline_regrade_candidates
    set current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
    where id = p_candidate_id;
    return jsonb_build_object(
      'status', 'newer_submission',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'current_pushed_at', v_state.pushed_at,
      'candidate_pushed_at', coalesce(v_cand.pushed_at, v_cand.commit_date)
    );
  end if;

  -- Compare against what the instructor saw, not against the candidate row:
  -- the backfill trigger can refresh the row (a re-scored preview) after the
  -- page loaded, and the decision was made on the page's numbers. Either
  -- submission can also have been re-scored (a workflow retry rewrites its
  -- grader result), which changes the comparison just as much.
  -- Scores less than 0.000001 apart are the same score. A review total is the
  -- exact numeric sum of its tests' scores (three tests at 10/3 store
  -- 10.0000000000000005), but the page reads it as a JavaScript number and
  -- sends back the nearest double (10). Exact comparison would then refuse
  -- every retry. The rounding error is many orders of magnitude smaller than
  -- this tolerance, and any change to the active review's total also changes
  -- state_token, which is compared exactly.
  if v_old_sub_id is distinct from p_expected_current_submission_id
     or coalesce(abs(v_old_score - p_expected_current_score) > 0.000001,
                 (v_old_score is null) <> (p_expected_current_score is null))
     or v_state.state_token is distinct from p_expected_current_state
     or coalesce(abs(v_new_score - p_expected_staged_score) > 0.000001,
                 (v_new_score is null) <> (p_expected_staged_score is null)) then
    update public.deadline_regrade_candidates
    set current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
    where id = p_candidate_id;
    return jsonb_build_object(
      'status', 'active_changed',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'new_submission_id', v_staged_id,
      'new_score', v_new_score
    );
  end if;

  -- Promote drops the active submission's hand grading (its comments stay on
  -- that submission) and its release (the promoted row's review starts
  -- unreleased). Only with the instructor's explicit acknowledgement.
  if v_state.hand_graded and not coalesce(p_acknowledge_hand_grading, false) then
    return jsonb_build_object(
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
  end if;

  -- The deadline may have been shortened again after the review was opened
  -- (the editor also dismisses the open review then). Promote only a commit
  -- that is on time under the student's CURRENT deadline.
  select public.calculate_final_due_date(
    v_cand.assignment_id,
    coalesce(v_cand.profile_id, public._deadline_regrade_group_member(v_cand.assignment_group_id)),
    v_cand.assignment_group_id
  ) into v_deadline;
  if coalesce(v_cand.pushed_at, v_cand.commit_date) > v_deadline then
    raise exception 'Commit % was pushed after the current deadline (%); the extension it relied on is no longer in effect',
      left(v_cand.sha, 7), v_deadline;
  end if;

  -- Promote: deactivate prior active submission(s), activate + un-stage the candidate.
  -- Predicated on is_active so already-inactive history is not rewritten
  -- (same reasoning as 20260828120000).
  if v_cand.assignment_group_id is not null then
    update public.submissions
    set is_active = false
    where assignment_id = v_cand.assignment_id
      and assignment_group_id = v_cand.assignment_group_id
      and id <> v_staged_id
      and is_active;
    -- Like a normal group submission (submissions_insert_hook_optimized), also
    -- demote any straggler active INDIVIDUAL submission of a group member, so
    -- no student ends up with two active rows. Their gradebook rows are
    -- recalculated by the loop below, which covers every group member.
    update public.submissions s
    set is_active = false
    from public.assignment_groups_members agm
    where agm.assignment_id = v_cand.assignment_id
      and agm.assignment_group_id = v_cand.assignment_group_id
      and s.assignment_id = v_cand.assignment_id
      and s.profile_id = agm.profile_id
      and s.assignment_group_id is null
      and s.is_active;
  else
    update public.submissions
    set is_active = false
    where assignment_id = v_cand.assignment_id
      and profile_id = v_cand.profile_id
      and assignment_group_id is null
      and id <> v_staged_id
      and is_active;
  end if;

  -- Staged previews do not take an ordinal (see the insert hook), so the
  -- promoted row gets the next one now, as if it had just been submitted.
  update public.submission_ordinal_counters
  set next_ordinal = next_ordinal + 1, updated_at = now()
  where assignment_id = v_cand.assignment_id
    and assignment_group_id = v_counter_group
    and profile_id = v_counter_profile
  returning next_ordinal - 1 into v_ordinal;

  update public.submissions
  set is_active = true, is_staged = false, ordinal = v_ordinal
  where id = v_staged_id;

  update public.deadline_regrade_candidates
  set decision = 'applied', current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
  where id = p_candidate_id;

  -- Enqueue gradebook recalculation for affected student(s).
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

  -- Notify the affected student(s) with the score differential + links.
  select private_profile_id into v_creator
  from public.user_roles where user_id = auth.uid() and class_id = v_cand.class_id limit 1;
  select name into v_creator_name from public.profiles where id = v_creator;
  select title into v_assignment_title from public.assignments where id = v_cand.assignment_id;
  -- The student is told only what they could already see. The promoted
  -- submission's review is new and unreleased, so its score is the
  -- autograder score students see (grader_results.score, which leaves out
  -- tests hidden until release), never the review total. The old score is
  -- the recipient's own released line (a group member's total can differ
  -- from the group's) or, when the old review is unreleased, its autograder
  -- score. The instructor's result below keeps the review totals.
  select gr.score into v_new_visible_score
  from public.grader_results gr
  where gr.submission_id = v_staged_id and gr.rerun_for_submission_id is null
  order by gr.id desc
  limit 1;

  insert into public.notifications (class_id, subject, body, style, user_id)
  select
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
      -- For the email: a promotion can replace no earlier submission.
      'old_score_text', coalesce(o.score::text, 'no score'),
      'new_score_text', coalesce(v_new_visible_score::text, 'no score'),
      'regraded_by', v_creator,
      'regraded_by_name', coalesce(v_creator_name, 'An instructor')
    ),
    'info',
    ur.user_id
  from public.user_roles ur
  cross join lateral (
    select case
      when v_state.released then coalesce(
        (v_state.per_student_totals ->> ur.private_profile_id::text)::numeric, v_old_score)
      else v_state.autograder_score
    end as score
  ) o
  where ur.class_id = v_cand.class_id
    and ur.role = 'student'
    and not ur.disabled
    and ur.private_profile_id in (
      SELECT v_cand.profile_id WHERE v_cand.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id FROM public.assignment_groups_members agm
      WHERE v_cand.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_cand.assignment_group_id
    );
  get diagnostics v_notified = row_count;

  return jsonb_build_object(
    'status', 'applied',
    'old_submission_id', v_old_sub_id,
    'new_submission_id', v_staged_id,
    'old_score', v_old_score,
    'new_score', v_new_score,
    'notified', v_notified
  );
end;
$$;

-- =====================================================================
-- 8. Skip a candidate / dismiss a batch
-- =====================================================================
create or replace function public.skip_deadline_regrade(
  p_candidate_id bigint
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_class_id bigint;
begin
  select class_id into v_class_id
  from public.deadline_regrade_candidates where id = p_candidate_id;
  if v_class_id is null then
    raise exception 'Regrade candidate % not found', p_candidate_id;
  end if;
  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can skip regrades' using errcode = 'insufficient_privilege';
  end if;
  update public.deadline_regrade_candidates
  set decision = 'skipped',
      -- A skipped candidate will never receive a backfill; clear an in-flight
      -- 'grading' state so the batch is not treated as still grading.
      staged_status = case when staged_status = 'grading' then 'none' else staged_status end,
      preview_in_flight = false,
      updated_at = now()
  where id = p_candidate_id and decision <> 'applied';
end;
$$;

create or replace function public.dismiss_deadline_regrade_batch(
  p_batch_id bigint,
  p_status text default 'dismissed'
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_class_id bigint;
begin
  if p_status not in ('dismissed', 'applied') then
    raise exception 'Invalid batch status %', p_status;
  end if;
  -- Lock the batch row FIRST (same lock order as regrade_reserve_preview_run
  -- and apply_deadline_regrade) so a concurrent preview reservation cannot
  -- slip in while we verify whether any preview is still running.
  select class_id into v_class_id
  from public.deadline_regrade_batches
  where id = p_batch_id
  for update;
  if v_class_id is null then
    raise exception 'Regrade batch % not found', p_batch_id;
  end if;
  if not public.authorizeforclassinstructor(v_class_id) then
    raise exception 'Only instructors can close regrade batches' using errcode = 'insufficient_privilege';
  end if;
  -- Finishing a review ('applied') closes the backfill trigger; refuse while
  -- any pending candidate still has a live preview in flight (queued, or
  -- running for under 30 minutes). Explicit 'dismissed' remains allowed to
  -- abandon a batch.
  if p_status = 'applied' and exists (
    select 1 from public.deadline_regrade_candidates c
    where c.batch_id = p_batch_id
      and c.decision = 'pending'
      and public._deadline_regrade_preview_busy(c.preview_in_flight, c.staged_triggered_at, c.staged_started_at)
  ) then
    raise exception 'Cannot finish review while preview grading is still in progress';
  end if;
  -- Unpromoted staged submissions are left in place: they are is_active=false,
  -- hidden from students by the submissions SELECT policy above, and serve as
  -- an audit trail of what was previewed.
  update public.deadline_regrade_batches
  set status = p_status, updated_at = now()
  where id = p_batch_id;
end;
$$;

-- =====================================================================
-- 8b. Submission limits must not count staged previews
--     (verbatim copy of 20260115120000_add_submissions_remaining_to_limits.sql
--     with `AND NOT s.is_staged` added to the count).
-- =====================================================================
CREATE OR REPLACE FUNCTION public.get_submissions_limits(p_assignment_id int8)
RETURNS TABLE(
	id int8,
	created_at timestamptz,
	max_submissions_count int4,
	max_submissions_period_secs int4,
	submissions_used int4,
	submissions_remaining int4
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
	v_profile_id uuid;
	v_assignment_group_id int8;
	v_submissions_count int4;
	v_max_submissions_count int4;
	v_max_submissions_period_secs int4;
BEGIN
	-- Get the student's profile_id
	SELECT ur.private_profile_id INTO v_profile_id
	FROM public.user_privileges up
	JOIN public.user_roles ur ON ur.user_id = up.user_id AND ur.class_id = up.class_id
	WHERE up.role = 'student'
	  AND up.user_id = auth.uid()
	  AND EXISTS (
		SELECT 1
		FROM public.assignments a
		WHERE a.id = p_assignment_id
		  AND a.class_id = up.class_id
	  )
	LIMIT 1;

	-- If no profile found, return empty result
	IF v_profile_id IS NULL THEN
		RETURN;
	END IF;

	-- Check if student is in a group for this assignment
	SELECT agm.assignment_group_id INTO v_assignment_group_id
	FROM public.assignment_groups_members agm
	WHERE agm.assignment_id = p_assignment_id
	  AND agm.profile_id = v_profile_id
	LIMIT 1;

	-- Get autograder settings
	SELECT a.max_submissions_count, a.max_submissions_period_secs
	INTO v_max_submissions_count, v_max_submissions_period_secs
	FROM public.autograder a
	JOIN public.assignments asn ON asn.id = a.id
	WHERE a.id = p_assignment_id
	  AND EXISTS (
		SELECT 1
		FROM public.user_privileges up
		WHERE up.role = 'student'
		  AND up.user_id = auth.uid()
		  AND up.class_id = asn.class_id
	  )
	LIMIT 1;

	-- If no autograder settings found, return empty result
	IF v_max_submissions_count IS NULL OR v_max_submissions_period_secs IS NULL THEN
		RETURN;
	END IF;

	-- Count submissions within the time window
	-- Only count submissions where grader_results IS NULL OR grader_results.score > 0
	SELECT COUNT(*)::int4 INTO v_submissions_count
	FROM public.submissions s
	LEFT JOIN public.grader_results gr ON gr.submission_id = s.id
	WHERE s.assignment_id = p_assignment_id
	  AND s.created_at >= (NOW() - (v_max_submissions_period_secs || ' seconds')::interval)
	  AND (
		(v_assignment_group_id IS NOT NULL AND s.assignment_group_id = v_assignment_group_id)
		OR (v_assignment_group_id IS NULL AND s.profile_id = v_profile_id AND s.assignment_group_id IS NULL)
	  )
	  AND (gr.id IS NULL OR gr.score > 0)
	  -- An instructor's staged preview is not a student attempt.
	  AND NOT s.is_staged;

	-- Return the result
	RETURN QUERY
	SELECT 
		p_assignment_id as id,
		NOW() as created_at,
		v_max_submissions_count as max_submissions_count,
		v_max_submissions_period_secs as max_submissions_period_secs,
		v_submissions_count as submissions_used,
		GREATEST(0, v_max_submissions_count - v_submissions_count) as submissions_remaining;
END;
$$;

-- =====================================================================
-- 8c. submission_set_active must not activate a staged preview
--     (verbatim copy of the current body from
--     20250918192649_instructors-can-set-active-submissions.sql with the
--     is_staged check added after the NOT-GRADED one, the per-student
--     submission_ordinal_counters lock taken before any is_active change, and
--     the deactivation limited to active rows that are not staged previews).
-- =====================================================================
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
    
    -- Set this submission as active
    UPDATE submissions 
    SET is_active = true 
    WHERE id = _submission_id;
    
    RETURN TRUE;
END;
$$;

-- =====================================================================
-- 8d. submissions_agg must not count or surface staged previews
--     (verbatim from 20260122210846_add_review_graded_to_submissions_agg.sql,
--     with `NOT is_staged` added to the submissions join; same columns, so
--     CREATE OR REPLACE is enough and dependents are untouched).
-- =====================================================================
CREATE OR REPLACE VIEW "public"."submissions_agg" WITH ("security_invoker"='true') AS
 SELECT "c"."profile_id",
    "p"."name",
    "p"."sortable_name",
    "p"."avatar_url",
    "groups"."name" AS "groupname",
    "c"."submissioncount",
    "c"."latestsubmissionid",
    "s"."id",
    "s"."created_at",
    "s"."assignment_id",
    "s"."profile_id" AS "user_id",
    "s"."released",
    "s"."sha",
    "s"."repository",
    "s"."run_attempt",
    "s"."run_number",
    "g"."score",
    "g"."ret_code",
    "g"."execution_time",
    CASE 
      WHEN "sr"."completed_at" IS NOT NULL AND "sr"."completed_by" IS NOT NULL THEN true
      ELSE false
    END AS "is_review_graded"
   FROM (((((( SELECT "count"("submissions"."id") AS "submissioncount",
            "max"("submissions"."id") AS "latestsubmissionid",
            "r"."private_profile_id" AS "profile_id"
           FROM (("public"."user_roles" "r"
             LEFT JOIN "public"."assignment_groups_members" "m" ON (("m"."profile_id" = "r"."private_profile_id")))
             LEFT JOIN "public"."submissions" ON (((("submissions"."profile_id" = "r"."private_profile_id") OR ("submissions"."assignment_group_id" = "m"."assignment_group_id")) AND (NOT "submissions"."is_staged"))))
          WHERE ("r"."disabled" = false)
          GROUP BY "submissions"."assignment_id", "r"."private_profile_id") "c"
     LEFT JOIN "public"."submissions" "s" ON (("s"."id" = "c"."latestsubmissionid")))
     LEFT JOIN "public"."assignment_groups" "groups" ON (("groups"."id" = "s"."assignment_group_id")))
     LEFT JOIN "public"."grader_results" "g" ON (("g"."submission_id" = "s"."id")))
     LEFT JOIN "public"."submission_reviews" "sr" ON (("sr"."id" = "s"."grading_review_id")))
     JOIN "public"."profiles" "p" ON (("p"."id" = "c"."profile_id")));

ALTER VIEW "public"."submissions_agg" OWNER TO "postgres";

-- =====================================================================
-- 8e. Only the regrade review can stage, un-stage or activate a preview
--     The existing "Instructors and graders update" policy lets any grader
--     update every column of a submission, and staff can read staged rows, so
--     without this a grader could clear is_staged (or set is_active) on a
--     preview and bypass the instructor-only promotion and its notification,
--     or set is_staged on an active submission and hide it from the student
--     (the student policies skip staged rows), after which the first rule
--     would block undoing it. Both directions are refused through the API.
--     Deliberately not SECURITY DEFINER, so current_user is the caller:
--     PostgREST requests run as authenticated/anon, while
--     apply_deadline_regrade and the edge functions run as owner/service_role.
-- =====================================================================
create or replace function public.guard_staged_submission_update()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('authenticated', 'anon') and (
       NEW.is_staged is distinct from OLD.is_staged
       or NEW.staged_generation is distinct from OLD.staged_generation
       or (OLD.is_staged and NEW.is_active)
     ) then
    raise exception 'Only the regrade review can change whether a submission is a deadline-regrade preview'
      using errcode = 'insufficient_privilege';
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_guard_staged_submission_update on public.submissions;
create trigger trg_guard_staged_submission_update
  before update on public.submissions
  for each row
  when (OLD.is_staged or NEW.is_staged or NEW.staged_generation is distinct from OLD.staged_generation)
  execute function public.guard_staged_submission_update();

-- =====================================================================
-- 8f. Registered SQL delete paths for NO ACTION FKs into repositories and
--     submissions (see scripts/CheckDeletePaths.ts and AGENTS.md).
--     Verbatim copies of the latest definitions (20261031120000,
--     20261123170300, 20261123170200) with deadline_regrade_candidates /
--     deadline_regrade_batches cleanup added.
-- =====================================================================
create or replace function public.delete_repository_rows(p_repository_ids bigint[])
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
    v_deleted integer;
begin
    delete from public.repository_check_runs where repository_id = any (p_repository_ids);
    delete from public.workflow_events where repository_id = any (p_repository_ids);
    delete from public.deadline_regrade_candidates where repository_id = any (p_repository_ids);
    delete from public.repositories where id = any (p_repository_ids);
    get diagnostics v_deleted = row_count;
    return v_deleted;
end;
$$;

revoke all on function public.delete_repository_rows(bigint[]) from public, anon, authenticated;
grant execute on function public.delete_repository_rows(bigint[]) to service_role;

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

-- Body copied from 20261222130000_handout_sync_queue_and_routing.sql (#1185), with the two
-- deadline_regrade_* deletes added before the submissions delete.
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

-- =====================================================================
-- 9. Grants (aligned with 20261015120000_lock_down_security_definer_functions.sql)
-- =====================================================================
revoke all on function public.enumerate_deadline_regrade_candidates(bigint, timestamptz, integer) from public, anon;
grant execute on function public.enumerate_deadline_regrade_candidates(bigint, timestamptz, integer) to authenticated, service_role;

revoke all on function public.apply_deadline_regrade(bigint, bigint, numeric, bigint, numeric, boolean, text) from public, anon;
grant execute on function public.apply_deadline_regrade(bigint, bigint, numeric, bigint, numeric, boolean, text) to authenticated, service_role;

revoke all on function public.enumerate_exception_regrade_candidates(bigint[]) from public, anon;
grant execute on function public.enumerate_exception_regrade_candidates(bigint[]) to authenticated, service_role;

revoke all on function public.skip_deadline_regrade(bigint) from public, anon;
grant execute on function public.skip_deadline_regrade(bigint) to authenticated, service_role;

revoke all on function public.dismiss_deadline_regrade_batch(bigint, text) from public, anon;
grant execute on function public.dismiss_deadline_regrade_batch(bigint, text) to authenticated, service_role;

revoke all on function public.get_submissions_limits(bigint) from public, anon;
grant execute on function public.get_submissions_limits(bigint) to authenticated, service_role;

revoke all on function public.submission_set_active(bigint) from public, anon;
grant execute on function public.submission_set_active(bigint) to authenticated, service_role;

revoke all on function public.regrade_backfill_staged_result() from public, anon, authenticated;
revoke all on function public.guard_staged_submission_update() from public, anon, authenticated;
revoke all on function public.submissions_insert_hook_optimized() from public, anon, authenticated;
revoke all on function public.broadcast_submission_change() from public, anon, authenticated;
revoke all on function public.update_review_assignments_on_submission_deactivation() from public, anon, authenticated;
