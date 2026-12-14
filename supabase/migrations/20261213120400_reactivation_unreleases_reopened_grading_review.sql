-- Reactivating an older submission (deactivating the current one) moves its review
-- assignments over and reopens the matching submission_reviews by clearing completed_at.
-- It left `released` alone, so a reopened grading review stayed visible to the student and
-- counted in the gradebook while staff were regrading it. Student lists now show any released
-- grading total (PR #1494), which made that visible in more places. Unrelease the reopened
-- grading review in the same transaction; staff release it again when the regrade is done.
--
-- Body is 20260303120000_issue_618_keep_grading_comments_on_old_submission.sql plus the unrelease
-- step and its log counter.
--
-- The unrelease applies only when the replacement is ACTIVE when the trigger fires. The trigger is
-- deferred to commit, so a single-transaction activation (submission_set_active, the submissions
-- insert hook, promote_push_direct_submission, submission_promote_to_active below) always finds the
-- real successor active. When nothing is active at commit, the trigger falls back to the newest
-- other submission, which is a guess: a demote committed on its own (a rejected push-direct
-- submission being retired) would otherwise withdraw the released grade of whichever submission
-- happened to be newest, not the one that ends up active. The fallback keeps its pre-existing
-- behaviour (move and reopen) and leaves release alone.
--
-- submission_promote_to_active gives PushDirectSubmission.ts one transaction for demote + promote
-- when restoring the previous submission after a rejected push (conditional: it never demotes a
-- newer submission that another delivery made active in the meantime). Force-push reverts continue
-- to use promote_push_direct_submission (20261124120000), which already demotes and promotes in one
-- transaction with the id fence and promotion version CAS. The restore runs BEFORE the rejected row
-- is retired, so the RPC demotes that row itself; retiring first commits the demote with nothing
-- active, and a later promotion has nothing left to demote, so no deactivation trigger runs.
--
-- Promotion alone does not unrelease. A grading review that is released but not completed is also
-- what a manual early release looks like, and nothing records that a fallback reopened it. A
-- fallback left by a retire that committed without its restore (a failed restore, repaired by a
-- redelivery) therefore keeps its release when it is later promoted.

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
        -- Prefer currently-active successors, but fall back to the most recent submission
        -- to support out-of-order activation/deactivation flows.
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
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        END IF;

        IF new_active_submission_id IS NOT NULL THEN
            -- Capture the rubrics used by assignments that are being moved.
            SELECT COALESCE(array_agg(DISTINCT ra.rubric_id), '{}'::bigint[])
            INTO moved_rubric_ids
            FROM public.review_assignments ra
            WHERE ra.submission_id = OLD.id;

            -- Ensure a submission_reviews row exists for the new submission/rubric pairs.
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

            -- Detect conflicting target assignments with existing progress to avoid data loss.
            -- "Progress" includes completion or authored rubric comments on the target submission_review.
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

            -- Delete only unstarted conflicting target assignments to avoid unique violations
            -- when moving old assignments over.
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

            -- Move review assignments to the new active submission and reopen them.
            UPDATE public.review_assignments
            SET submission_id = new_active_submission_id,
                completed_at = NULL,
                completed_by = NULL
            WHERE submission_id = OLD.id;
            GET DIAGNOSTICS updated_assignments_count = ROW_COUNT;

            -- Point moved review assignments at the corresponding new submission_review rows.
            UPDATE public.review_assignments AS ra
            SET submission_review_id = sr.id
            FROM public.submission_reviews AS sr
            WHERE ra.submission_id = new_active_submission_id
              AND ra.rubric_id = ANY(moved_rubric_ids)
              AND sr.submission_id = new_active_submission_id
              AND sr.rubric_id = ra.rubric_id;
            GET DIAGNOSTICS updated_links_count = ROW_COUNT;

            -- Reopen the new submission_reviews for moved rubrics as well.
            IF array_length(moved_rubric_ids, 1) > 0 THEN
                UPDATE public.submission_reviews
                SET completed_at = NULL,
                    completed_by = NULL
                WHERE submission_id = new_active_submission_id
                  AND rubric_id = ANY(moved_rubric_ids);
                GET DIAGNOSTICS reset_submission_reviews_count = ROW_COUNT;

                -- A reopened grading review is a regrade in progress: take it back from the
                -- student until staff release it again. Otherwise the student keeps seeing (and
                -- the gradebook keeps counting) the total of a review that is being redone.
                -- Only the grading review: self-review and other rounds keep their release state.
                -- Only an active successor: the inactive fallback is inferred, not chosen, so it
                -- may not be the submission that ends up active (see the header).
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

            -- Keep comments pinned to the old submission/submission_review.
            -- No comment tables are updated here by design.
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

COMMENT ON FUNCTION public.update_review_assignments_on_submission_deactivation() IS
'Updates review_assignments to follow the newly active submission when a submission is deactivated.
Always reopens moved review assignments and related submission_reviews by clearing completion fields,
and, when the replacement is active, unreleases its reopened grading review so the student does not see
a total that is being regraded. An inferred inactive fallback keeps its release state.
Does not move grading comments, file comments, or artifact comments; comments remain on the old submission.';

-- Demote the submitter's active row and promote the requested one in ONE transaction. Done as two
-- PostgREST requests, the demote committed with nothing active, so the deferred deactivation trigger
-- fell back to the newest other submission and moved the graders' assignments there instead of onto
-- the promoted one.
--
-- Two modes, chosen by p_expected_active_submission_id:
--   * NULL: unconditional. Whatever is active is demoted.
--   * set: conditional. Promote only if nothing is active other than that row (or the target
--     itself). Rejection recovery (reactivatePreviousSubmission) passes the rejected row it expects
--     to replace, or the target's own id to require an empty slot. It scans for a candidate before
--     calling, so a newer submission inserted by another delivery in between must win; demoting it
--     would restore an older submission over the student's latest push and move its review
--     assignments away.
--
-- Lock order (total order across all writers, preventing deadlocks):
--   1. promote_push_direct_submission's per-submitter advisory lock (serializes with force-push
--      promotions, which acquire this lock before locking submissions rows).
--   2. submission_ordinal_counters row lock (serializes with submissions_insert_hook_optimized,
--      which acquires this row lock before updating submissions).
--   3. target submissions row FOR UPDATE.
-- In conditional mode, the demotion UPDATE is also restricted strictly to
-- p_expected_active_submission_id (never demoting any other active row) and wrapped in a
-- subtransaction catching unique_violation (23505) to return 'superseded' — protecting against
-- concurrent staff activations via submission_set_active, which takes no submitter lock.
--
-- Returns a status rather than a boolean so recovery can tell "lost the race" (do nothing) from
-- "candidate vanished" (retry):
--   'promoted'       the target is now active.
--   'already_active' the target was already active; nothing changed.
--   'superseded'     conditional mode only: another submission is active; nothing changed.
--   'not_promotable' the target is missing, NOT-GRADED, or ingestion_pending; nothing changed.
--
-- Service role only. Callers decide WHETHER to promote (head check, due date, retained rejections);
-- this only refuses rows that must never be active. Scoped exactly like the unique indexes
-- submissions_one_active_group_per_group / submissions_one_active_individual_per_student.
DROP FUNCTION IF EXISTS public.submission_promote_to_active(bigint);
DROP FUNCTION IF EXISTS public.submission_promote_to_active(bigint, bigint);

CREATE FUNCTION public.submission_promote_to_active(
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
    -- Unlocked read for the submitter key only; those columns do not change. The row is locked
    -- and re-read after the submitter locks, in the same order promote_push_direct_submission and
    -- submissions_insert_hook_optimized take them.
    SELECT * INTO target FROM public.submissions WHERE id = p_submission_id;
    IF NOT FOUND THEN
        RETURN 'not_promotable';
    END IF;

    -- Same advisory lock key as promote_push_direct_submission (20261124120000), acquired first
    -- so force-push promotion and rejection restoration serialize without deadlocking.
    v_submitter := coalesce('g' || target.assignment_group_id::text, 'p' || target.profile_id::text);
    PERFORM pg_advisory_xact_lock(
        hashtextextended('promote_push_direct_submission:' || target.assignment_id::text || ':' || v_submitter, 0)
    );

    -- Same key as submissions_insert_hook_optimized.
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

    -- ingestion_pending = true is the push-direct incomplete marker (ingestion still in progress,
    -- or cleanup started and did not finish; see 20261124120000_push_direct_submission_integrity.sql).
    -- grading_review_id IS NULL is NOT checked: an assignment without a grading rubric has complete
    -- submissions with NULL grading_review_id, and pre-existing incomplete rows were backfilled to
    -- ingestion_pending = true.
    IF NOT FOUND OR target.is_not_graded OR target.ingestion_pending THEN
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

        -- Conditional mode: demote ONLY p_expected_active_submission_id (never any other active
        -- row), and catch unique_violation (23505) from the one-active unique indexes in case a
        -- lockless writer (e.g. submission_set_active) activated another submission concurrently.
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

COMMENT ON FUNCTION public.submission_promote_to_active(bigint, bigint) IS
'Service-role only. Makes the given submission the submitter''s active one, demoting the current active row in the
same transaction so the deferred deactivation trigger moves review assignments onto this submission. With
p_expected_active_submission_id set, promotes only when no submission other than that one (or the target) is active,
and otherwise returns ''superseded'' without changing anything. Returns ''promoted'', ''already_active'', ''superseded''
or ''not_promotable'' (missing, NOT-GRADED or incomplete target, i.e. ingestion_pending = true).';

REVOKE ALL ON FUNCTION public.submission_promote_to_active(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submission_promote_to_active(bigint, bigint) TO service_role;

-- Allow an authorized caller (record_rejected_push_submission below) to insert a submission row
-- that starts INACTIVE without overloading is_not_graded = true.
--
-- Deadline rejections need a submission row so the student can read the attached workflow_run_error,
-- and must never displace the active submission (which would run the deactivation trigger and reopen
-- or unrelease the active submission's grading review). Setting is_not_graded = true avoided demotion
-- but told the UI the commit carried #NOT-GRADED and could never become active — wrong for deadline
-- rejections, which can be reprocessed once an extension is granted.
--
-- Body is 20260828120000_submissions_insert_hook_skip_already_inactive.sql verbatim plus the
-- transaction-local GUC `pawtograder.insert_inactive_submission` check in both branches.
CREATE OR REPLACE FUNCTION public.submissions_insert_hook_optimized()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  assigned_ordinal integer;
  v_in_group boolean;
  r RECORD;
BEGIN
  CASE TG_OP
  WHEN 'INSERT' THEN
    IF NEW.assignment_group_id IS NOT NULL THEN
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
        -- `AND is_active` added 20260828: this is the hot one. Without it every
        -- insert rewrote the student's entire submission history for the
        -- assignment (1,483 rows for a single insert at the worst measured).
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
  'Assigns ordinals, manages is_active, rejects individual INSERT when the student is in a group, demotes straggler individual rows on new group submission and enqueues gradebook row recalc for demoted students. Deactivation UPDATEs are predicated on is_active so an insert does not rewrite already-inactive history (20260828). When transaction-local GUC pawtograder.insert_inactive_submission is ''on'', leaves NEW.is_active = false and demotes nothing (20261213).';

-- Record a push-direct rejection (e.g. after_due_date) atomically without displacing the submitter's
-- active submission or overloading is_not_graded:
--   1. Sets transaction-local GUC pawtograder.insert_inactive_submission = 'on' so
--      submissions_insert_hook_optimized leaves the new row inactive and demotes nothing.
--   2. Inserts the public.submissions row with the true p_is_not_graded flag (false for normal
--      pushes, true only when the commit message actually carried #NOT-GRADED), is_active = false,
--      and ingestion_pending = false (complete immediately upon commit with its workflow_run_error).
--      Duplicate-SHA (23505) and in-group check violations (23514) roll back the subtransaction and
--      return { status: 'skipped', code: SQLSTATE, submission_id: null }.
--   3. Upserts the public.workflow_run_error row in the SAME transaction, outside the exception
--      handler, so any failure writing the error rolls back the submission insert too (no orphan row).
--
-- SET search_path = public, pg_temp (rather than '') because AFTER INSERT triggers on
-- public.submissions and public.submission_reviews (e.g. create_submission_channels) have no
-- per-function search_path and resolve unqualified table names against the caller's search_path.
-- All references inside this function are still explicitly schema-qualified.
DROP FUNCTION IF EXISTS public.record_rejected_push_submission(
    bigint, bigint, bigint, text, text, text, jsonb, uuid, bigint, boolean
);

CREATE FUNCTION public.record_rejected_push_submission(
    p_assignment_id bigint,
    p_class_id bigint,
    p_repository_id bigint,
    p_repository text,
    p_sha text,
    p_error_name text,
    p_error_data jsonb,
    p_profile_id uuid DEFAULT NULL,
    p_assignment_group_id bigint DEFAULT NULL,
    p_is_not_graded boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_submission_id bigint;
BEGIN
    BEGIN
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
            submitted_via,
            is_not_graded,
            is_active,
            ingestion_pending
        ) VALUES (
            p_profile_id,
            p_assignment_group_id,
            p_assignment_id,
            p_repository,
            p_repository_id,
            p_sha,
            0,
            0,
            p_class_id,
            'git',
            COALESCE(p_is_not_graded, false),
            false,
            false
        )
        RETURNING id INTO v_submission_id;

        PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', '', true);
    EXCEPTION
        WHEN unique_violation THEN
            RETURN pg_catalog.jsonb_build_object(
                'status', 'skipped',
                'code', SQLSTATE,
                'submission_id', NULL
            );
        WHEN check_violation THEN
            RETURN pg_catalog.jsonb_build_object(
                'status', 'skipped',
                'code', SQLSTATE,
                'submission_id', NULL
            );
    END;

    INSERT INTO public.workflow_run_error (
        repository_id,
        class_id,
        submission_id,
        run_number,
        run_attempt,
        name,
        is_private,
        data
    ) VALUES (
        p_repository_id,
        p_class_id,
        v_submission_id,
        0,
        0,
        p_error_name,
        false,
        p_error_data
    )
    ON CONFLICT (repository_id, run_number, run_attempt, name) DO UPDATE SET
        class_id = EXCLUDED.class_id,
        submission_id = EXCLUDED.submission_id,
        is_private = EXCLUDED.is_private,
        data = EXCLUDED.data;

    RETURN pg_catalog.jsonb_build_object(
        'status', 'recorded',
        'code', NULL,
        'submission_id', v_submission_id
    );
END;
$$;

COMMENT ON FUNCTION public.record_rejected_push_submission(
    bigint, bigint, bigint, text, text, text, jsonb, uuid, bigint, boolean
) IS
'Service-role only. Atomically records a rejected push-direct submission (is_active = false, ingestion_pending = false, true p_is_not_graded) and its workflow_run_error without displacing the active submission or moving review assignments. Returns { status: ''recorded'', submission_id, code: null } or { status: ''skipped'', submission_id: null, code: ''23505'' | ''23514'' }.';

REVOKE ALL ON FUNCTION public.record_rejected_push_submission(
    bigint, bigint, bigint, text, text, text, jsonb, uuid, bigint, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_rejected_push_submission(
    bigint, bigint, bigint, text, text, text, jsonb, uuid, bigint, boolean
) TO service_role;
