-- Self-review due dates follow the coding deadline.
--
-- A self-review review_assignment is created by check_assignment_deadlines_passed() once a student's
-- coding deadline passes, due `calculate_final_due_date(...) + deadline_offset` (or
-- `release_at + deadline_offset` when the self-review has an explicit release time). Before this
-- migration, later changes to that deadline reached the self-review only partly:
--   - extend_review_assignments_on_due_date_exception (#1411) ran on INSERT only, so editing an
--     extension or deleting a finish-early (negative) exception left the self-review where it was;
--   - shift_self_review_assignments_on_assignment_due_date_change (#504) added the raw due_date delta,
--     which is wrong for lab-scheduled assignments (the deadline is the student's last lab meeting
--     before the due date, read in the lab's own time zone since #986), ignored a change to
--     minutes_due_after_lab, and also moved self-reviews anchored at an explicit release_at;
--   - check_assignment_deadlines_passed() wrote submission_reviews for every class in one statement,
--     which broadcast_submission_reviews_statement() refuses (single-class constraint); inserted one
--     submission_reviews row per group member for the same (submission, rubric), which the unique
--     constraint refuses; and only created the review assignments on the next minute's run, because
--     the final INSERT could not see the rows its own CTE had just written. It also never created a
--     self-review for a student whose extended deadline fell more than 30 days after the assignment's
--     due date.
--
-- What changes:
--   1. _self_review_readiness_baseline(submission, coding_due): for a submission made on time whose
--      files landed after the deadline (push-direct ingestion), the self-review window starts when
--      the files landed, not at the already-elapsed deadline. Otherwise it is the deadline.
--   2. _sync_individual_self_review_due_dates / _sync_group_self_review_due_dates: recompute each
--      incomplete self-review's due date and move it LATER only (an existing due date, including a
--      manual one that is later, is never shortened). The target is the one the cron creates the
--      review with: from calculate_final_due_date, so the self-review follows whatever
--      group-deadline rule that function implements, or, with an explicit release_at, release_at
--      + offset + the student's extensions (below).
--   3. extend_review_assignments_on_due_date_exception: #1411's INSERT path is unchanged for every
--      review assignment that is not a self-review (peer reviews etc. still move by the extension,
--      including ones with a release_date). Self-reviews are excluded from that interval add and
--      recomputed through the sync functions instead, on INSERT, UPDATE and on DELETE of a negative
--      exception.
--   4. shift_self_review_assignments_on_assignment_due_date_change: per self-review, the shift is the
--      change in the assignee's lab-adjusted deadline (#815's 4-argument _calculate_effective_due_date,
--      which reads lab times in the lab's time zone, computed once per lab section), passed through
--      the readiness baseline. It also runs when only minutes_due_after_lab changes, skips explicit
--      release_at self-reviews, and writes in one statement. A manual change to one student's due
--      date is kept (shifted, not reset). #1545 replaces the per-assignee lab shift with the change
--      in the final deadline (see the comment in the function).
--   5. _refresh_self_review_due_date_on_submission_move: when an incomplete self-review moves to a
--      replacement submission made on time whose files landed after the deadline, its due date is
--      pushed out to the readiness baseline + offset (never shortened).
--   6. check_assignment_deadlines_passed: one pass per class; one submission_reviews row per
--      (submission, rubric); review assignments created in the same run; no self-review on a
--      submission that is not ready for review (files still being ingested, an upload or PR with no
--      files yet, a refused push, an exam scan not finalized); the readiness baseline on the new due
--      date; a zero offset when deadline_offset is NULL (it made the due date NULL and failed the
--      run); release_at self-reviews created with the student's extensions; and a bounded lookback
--      for long extensions (see the function). Each class runs in its own exception block: an error
--      in one class undoes that class's writes for the run and is logged as a WARNING, and the other
--      classes go on. When every class fails, the run raises, so cron.job_run_details records it.
--   7. _enqueue_daily_repo_analytics_refresh: the daily 02:00 UTC repo analytics refresh that
--      20260522180000 dropped from the cron, restored as once per UTC day. The cron calls it after
--      the classes, in its own exception block, so it cannot undo the run's self-reviews.
--
-- Explicit release_at (owner decision: extensions push it later, as #1411 did). A self-review whose
-- settings have a release_at is due release_at + deadline_offset + the student's extensions: the
-- sum of the non-negative exceptions (hours >= 0 and minutes >= 0, the rows #1411 added) of the
-- student and of their group on the assignment. The cron creates it with that sum, and an extension
-- granted later moves it there (only later), so the order of the two does not matter. It is still
-- created at release_at. It does not move when the assignment's due date changes (an anchored
-- release time, not an extension) or when the student finishes early (a negative exception).
--
-- Not here: the group-deadline rule itself (calculate_final_due_date), early-finalization caps and
-- re-finalization, and readiness gating for PR ingestion leases. Those belong to the deadline and
-- ingestion PRs. Existing self-reviews do not move when a student's lab section, lab meetings, lab
-- time zone or group changes (owner decision); only the coding deadline's own changes move them.
--
-- Authorization: calculate_final_due_date raises 42501 when the JWT caller may not read the deadline
-- (_due_date_lookup_allowed). The triggers here run inside other users' writes, so every call is
-- guarded with _due_date_lookup_allowed and skipped instead of aborting that write. pg_cron and the
-- service role always pass.
--
-- Locks. CREATE OR REPLACE TRIGGER takes SHARE ROW EXCLUSIVE on its table, held until commit: on
-- assignment_due_date_exceptions (section 3), assignments (section 4) and review_assignments
-- (section 5). Writes to those tables wait for this migration; reads do not. The seed row at the end
-- takes ROW EXCLUSIVE on system_settings. CREATE OR REPLACE FUNCTION, COMMENT, GRANT and REVOKE
-- take no table lock. A lock wait longer than lock_timeout, or a deadlock with a transaction that
-- writes these tables in another order, fails the whole migration, which then changes nothing and
-- can be rerun.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Readiness baseline
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._self_review_readiness_baseline(
  p_submission_id bigint,
  p_coding_due timestamptz
)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_coding_due IS NULL THEN NULL
    WHEN p_submission_id IS NULL THEN p_coding_due
    ELSE COALESCE(
      (
        SELECT CASE
          WHEN s.created_at <= p_coding_due
            THEN GREATEST(
              p_coding_due,
              COALESCE(
                (SELECT MAX(sf.created_at) FROM public.submission_files sf WHERE sf.submission_id = s.id),
                s.created_at
              )
            )
          ELSE p_coding_due
        END
        FROM public.submissions s
        WHERE s.id = p_submission_id
      ),
      p_coding_due
    )
  END;
$$;

COMMENT ON FUNCTION public._self_review_readiness_baseline(bigint, timestamptz) IS
  'Start of a self-review window: the coding deadline, or, for a submission created by the deadline whose files landed after it, the time its last file landed. A submission created after the deadline keeps the deadline.';

REVOKE ALL ON FUNCTION public._self_review_readiness_baseline(bigint, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._self_review_readiness_baseline(bigint, timestamptz) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Sync helpers (only ever move a due date later)
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._sync_group_self_review_due_dates(
  p_assignment_id bigint,
  p_assignment_group_id bigint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_self_review_rubric_id bigint;
  v_deadline_offset bigint;
  v_release_at timestamptz;
BEGIN
  IF p_assignment_id IS NULL OR p_assignment_group_id IS NULL THEN
    RETURN;
  END IF;

  SELECT a.self_review_rubric_id, ars.deadline_offset, ars.release_at
  INTO v_self_review_rubric_id, v_deadline_offset, v_release_at
  FROM public.assignments a
  LEFT JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
  WHERE a.id = p_assignment_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Current members only, each with the due date check_assignment_deadlines_passed creates their
  -- self-review with: release_at + offset + the member's and the group's non-negative exceptions
  -- when the settings have a release_at, otherwise the readiness baseline on
  -- calculate_final_due_date(assignment, member, group) + offset. A NULL target moves nothing.
  UPDATE public.review_assignments ra
  SET due_date = t.target_due
  FROM (
    SELECT
      ra2.id,
      CASE
        WHEN NOT public._due_date_lookup_allowed(p_assignment_id, ra2.assignee_profile_id, p_assignment_group_id)
          THEN NULL
        WHEN v_release_at IS NOT NULL
          THEN v_release_at
            + (INTERVAL '1 hour' * COALESCE(v_deadline_offset, 0))
            + (
              SELECT COALESCE(SUM(make_interval(hours => e.hours, mins => e.minutes)), INTERVAL '0')
              FROM public.assignment_due_date_exceptions e
              WHERE e.assignment_id = p_assignment_id
                AND (e.student_id = ra2.assignee_profile_id OR e.assignment_group_id = p_assignment_group_id)
                AND e.hours >= 0
                AND e.minutes >= 0
            )
        ELSE public._self_review_readiness_baseline(
               ra2.submission_id,
               public.calculate_final_due_date(p_assignment_id, ra2.assignee_profile_id, p_assignment_group_id)
             ) + (INTERVAL '1 hour' * COALESCE(v_deadline_offset, 0))
      END AS target_due
    FROM public.review_assignments ra2
    JOIN public.rubrics r ON r.id = ra2.rubric_id
    WHERE ra2.assignment_id = p_assignment_id
      AND (ra2.rubric_id = v_self_review_rubric_id OR r.review_round = 'self-review')
      AND ra2.completed_at IS NULL
      AND ra2.release_date IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = p_assignment_group_id
          AND agm.assignment_id = p_assignment_id
          AND agm.profile_id = ra2.assignee_profile_id
      )
  ) t
  WHERE ra.id = t.id
    AND ra.due_date < t.target_due;
END;
$$;

COMMENT ON FUNCTION public._sync_group_self_review_due_dates(bigint, bigint) IS
  'Moves each current group member''s incomplete self-review (no release_date) to the due date the cron creates it with, when that is later: release_at + deadline_offset + the member''s and the group''s non-negative exceptions when the settings have a release_at, otherwise the readiness baseline on calculate_final_due_date(assignment, member, group) + deadline_offset. Never shortens a due date.';

REVOKE ALL ON FUNCTION public._sync_group_self_review_due_dates(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._sync_group_self_review_due_dates(bigint, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public._sync_individual_self_review_due_dates(
  p_assignment_id bigint,
  p_profile_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_group_id bigint;
  v_self_review_rubric_id bigint;
  v_deadline_offset bigint;
  v_release_at timestamptz;
  v_coding_due timestamptz;
  v_release_at_due timestamptz;
BEGIN
  IF p_assignment_id IS NULL OR p_profile_id IS NULL THEN
    RETURN;
  END IF;

  -- A student in a group has the group's deadline: an extension of their own can move the whole
  -- group's (calculate_final_due_date decides), so resync the group.
  SELECT agm.assignment_group_id
  INTO v_group_id
  FROM public.assignment_groups_members agm
  WHERE agm.assignment_id = p_assignment_id
    AND agm.profile_id = p_profile_id
  LIMIT 1;

  IF v_group_id IS NOT NULL THEN
    PERFORM public._sync_group_self_review_due_dates(p_assignment_id, v_group_id);
    RETURN;
  END IF;

  SELECT a.self_review_rubric_id, ars.deadline_offset, ars.release_at
  INTO v_self_review_rubric_id, v_deadline_offset, v_release_at
  FROM public.assignments a
  LEFT JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
  WHERE a.id = p_assignment_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT public._due_date_lookup_allowed(p_assignment_id, p_profile_id, NULL) THEN
    RETURN;
  END IF;

  IF v_release_at IS NOT NULL THEN
    -- release_at + offset + the student's non-negative exceptions (the student is in no group).
    SELECT v_release_at
           + (INTERVAL '1 hour' * COALESCE(v_deadline_offset, 0))
           + COALESCE(SUM(make_interval(hours => e.hours, mins => e.minutes)), INTERVAL '0')
    INTO v_release_at_due
    FROM public.assignment_due_date_exceptions e
    WHERE e.assignment_id = p_assignment_id
      AND e.student_id = p_profile_id
      AND e.hours >= 0
      AND e.minutes >= 0;
  ELSE
    v_coding_due := public.calculate_final_due_date(p_assignment_id, p_profile_id, NULL);
    IF v_coding_due IS NULL THEN
      RETURN;
    END IF;
  END IF;

  UPDATE public.review_assignments ra
  SET due_date = t.target_due
  FROM (
    SELECT
      ra2.id,
      COALESCE(
        v_release_at_due,
        public._self_review_readiness_baseline(ra2.submission_id, v_coding_due)
          + (INTERVAL '1 hour' * COALESCE(v_deadline_offset, 0))
      ) AS target_due
    FROM public.review_assignments ra2
    JOIN public.rubrics r ON r.id = ra2.rubric_id
    WHERE ra2.assignment_id = p_assignment_id
      AND ra2.assignee_profile_id = p_profile_id
      AND (ra2.rubric_id = v_self_review_rubric_id OR r.review_round = 'self-review')
      AND ra2.completed_at IS NULL
      AND ra2.release_date IS NULL
  ) t
  WHERE ra.id = t.id
    AND ra.due_date < t.target_due;
END;
$$;

COMMENT ON FUNCTION public._sync_individual_self_review_due_dates(bigint, uuid) IS
  'Moves a student''s incomplete self-review (no release_date) to the due date the cron creates it with, when that is later: release_at + deadline_offset + the student''s non-negative exceptions when the settings have a release_at, otherwise the readiness baseline on calculate_final_due_date(assignment, student) + deadline_offset. For a student in a group, resyncs the group instead. Never shortens a due date.';

REVOKE ALL ON FUNCTION public._sync_individual_self_review_due_dates(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._sync_individual_self_review_due_dates(bigint, uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Due-date exceptions. Body: 20261207120300 (#1411). Non-self-review assignments keep #1411's
--    INSERT-only interval add exactly; self-reviews are excluded from it and synced instead.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.extend_review_assignments_on_due_date_exception()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    extension_interval INTERVAL;
    affected_student_ids UUID[];
    v_self_review_rubric_id bigint;
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- Deleting a finish-early (negative) exception restores the deadline it shortened. Deleting
        -- an extension only shortens the deadline, and the sync never shortens, so skip it.
        IF COALESCE(OLD.hours, 0) < 0 OR COALESCE(OLD.minutes, 0) < 0 THEN
            IF OLD.assignment_group_id IS NOT NULL THEN
                PERFORM public._sync_group_self_review_due_dates(OLD.assignment_id, OLD.assignment_group_id);
            ELSIF OLD.student_id IS NOT NULL THEN
                PERFORM public._sync_individual_self_review_due_dates(OLD.assignment_id, OLD.student_id);
            END IF;
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        -- #1411 never moved review assignments on an edit, and still doesn't; only self-reviews
        -- are resynced. Moving a negative exception to another student, group or assignment
        -- restores the old owner's deadline.
        IF (OLD.assignment_id, OLD.student_id, OLD.assignment_group_id)
             IS DISTINCT FROM (NEW.assignment_id, NEW.student_id, NEW.assignment_group_id)
           AND (COALESCE(OLD.hours, 0) < 0 OR COALESCE(OLD.minutes, 0) < 0) THEN
            IF OLD.assignment_group_id IS NOT NULL THEN
                PERFORM public._sync_group_self_review_due_dates(OLD.assignment_id, OLD.assignment_group_id);
            ELSIF OLD.student_id IS NOT NULL THEN
                PERFORM public._sync_individual_self_review_due_dates(OLD.assignment_id, OLD.student_id);
            END IF;
        END IF;
        IF NEW.assignment_group_id IS NOT NULL THEN
            PERFORM public._sync_group_self_review_due_dates(NEW.assignment_id, NEW.assignment_group_id);
        ELSIF NEW.student_id IS NOT NULL THEN
            PERFORM public._sync_individual_self_review_due_dates(NEW.assignment_id, NEW.student_id);
        END IF;
        RETURN NEW;
    END IF;

    -- INSERT (#1411).
    IF COALESCE(NEW.hours, 0) < 0 OR COALESCE(NEW.minutes, 0) < 0 THEN
        RETURN NEW;
    END IF;

    IF COALESCE(NEW.hours, 0) = 0 AND COALESCE(NEW.minutes, 0) = 0 THEN
        RETURN NEW;
    END IF;

    extension_interval := make_interval(hours => COALESCE(NEW.hours, 0), mins => COALESCE(NEW.minutes, 0));

    IF NEW.student_id IS NOT NULL THEN
        affected_student_ids := ARRAY[NEW.student_id];
    ELSIF NEW.assignment_group_id IS NOT NULL THEN
        SELECT ARRAY_AGG(profile_id) INTO affected_student_ids
        FROM public.assignment_groups_members
        WHERE assignment_group_id = NEW.assignment_group_id;
    ELSE
        RETURN NEW;
    END IF;

    SELECT a.self_review_rubric_id
    INTO v_self_review_rubric_id
    FROM public.assignments a
    WHERE a.id = NEW.assignment_id;

    -- Every review assignment of the student(s) except self-reviews, which are synced below.
    UPDATE public.review_assignments ra
    SET due_date = ra.due_date + extension_interval
    WHERE ra.assignment_id = NEW.assignment_id
      AND ra.assignee_profile_id = ANY(affected_student_ids)
      AND ra.rubric_id IS DISTINCT FROM v_self_review_rubric_id
      AND NOT EXISTS (
          SELECT 1
          FROM public.rubrics r
          WHERE r.id = ra.rubric_id
            AND r.review_round = 'self-review'
      );

    IF NEW.assignment_group_id IS NOT NULL THEN
        PERFORM public._sync_group_self_review_due_dates(NEW.assignment_id, NEW.assignment_group_id);
    ELSE
        PERFORM public._sync_individual_self_review_due_dates(NEW.assignment_id, NEW.student_id);
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.extend_review_assignments_on_due_date_exception() IS
  'On a new extension, moves the student''s (or group members'') review assignments by the extension, as #1411 did, except self-reviews. Self-reviews are resynced to the due date the cron creates them with (from the new coding deadline, or release_at + offset + extensions) on insert, update, and deletion of a negative (finish-early) exception; they only move later.';

REVOKE ALL ON FUNCTION public.extend_review_assignments_on_due_date_exception() FROM PUBLIC, anon, authenticated;

-- SHARE ROW EXCLUSIVE on assignment_due_date_exceptions (DROP TRIGGER would take ACCESS EXCLUSIVE).
CREATE OR REPLACE TRIGGER trigger_extend_review_assignments_on_due_date_exception
  AFTER INSERT OR UPDATE OF hours, minutes, student_id, assignment_group_id, assignment_id OR DELETE
  ON public.assignment_due_date_exceptions
  FOR EACH ROW
  EXECUTE FUNCTION public.extend_review_assignments_on_due_date_exception();

-- ---------------------------------------------------------------------------------------------
-- 4. Assignment due date or lab offset changes. Body: 20260329120100 (#504), rewritten.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_release_at timestamptz;
BEGIN
    IF TG_OP <> 'UPDATE'
       OR (NEW.due_date IS NOT DISTINCT FROM OLD.due_date
           AND NEW.minutes_due_after_lab IS NOT DISTINCT FROM OLD.minutes_due_after_lab) THEN
        RETURN NEW;
    END IF;

    SELECT ars.release_at
    INTO v_release_at
    FROM public.assignment_self_review_settings ars
    WHERE ars.id = NEW.self_review_setting_id;

    -- Self-reviews with an explicit release time are due at release_at + offset + extensions. A
    -- change to the assignment's due date is not an extension, so they stay.
    IF v_release_at IS NOT NULL THEN
        RETURN NEW;
    END IF;

    -- For each incomplete self-review: base_shift is how far the assignee's lab-adjusted deadline
    -- moved (exceptions are unchanged, so they cancel). The review moves by the change in its
    -- readiness baseline, which equals base_shift unless the files landed after the deadline. A
    -- manual due date is shifted, not reset.
    --
    -- #1545 must replace base_shift. Under its group rule (a group's deadline is its latest
    -- member's) and its early-finalization cap, the change in one assignee's own lab deadline is not
    -- the change in their final deadline: a member whose lab is on another day can be moved before
    -- the group's deadline, and a student who finalized early is moved although their deadline is
    -- fixed. The owner chose the exact shift, which keeps hand-set offsets:
    --   delta = B(new final) - B(old final), B = _self_review_readiness_baseline(submission, .),
    --   new final = _final_due_date(NEW.id, assignee, group),
    --   old final = _final_due_date(NEW.id, assignee, group,
    --                 p_base_due_date => OLD.due_date,
    --                 p_base_minutes_due_after_lab => OLD.minutes_due_after_lab).
    -- It is 0 for a student who finalized early. section_shifts then goes. _final_due_date is
    -- unchecked (it never raises 42501), so the _due_date_lookup_allowed guard and the
    -- new_due IS NULL fallback to base_shift can go with it.
    -- The redefinition must be in a migration that sorts AFTER this one (20261226130000), or
    -- this file overwrites it on every fresh database and wherever it deploys later.
    WITH self_reviews AS MATERIALIZED (
        SELECT
            ra2.id,
            ra2.submission_id,
            ra2.assignee_profile_id,
            COALESCE(
                s.assignment_group_id,
                (
                    SELECT agm.assignment_group_id
                    FROM public.assignment_groups_members agm
                    WHERE agm.assignment_id = NEW.id
                      AND agm.profile_id = ra2.assignee_profile_id
                    LIMIT 1
                )
            ) AS group_id,
            -- The lab section _calculate_effective_due_date reads for the assignee.
            (
                SELECT ur.lab_section_id
                FROM public.user_roles ur
                WHERE ur.private_profile_id = ra2.assignee_profile_id
                  AND ur.class_id = NEW.class_id
                  AND ur.lab_section_id IS NOT NULL
                LIMIT 1
            ) AS lab_section_id
        FROM public.review_assignments ra2
        JOIN public.rubrics r ON r.id = ra2.rubric_id
        LEFT JOIN public.submissions s ON s.id = ra2.submission_id
        WHERE ra2.assignment_id = NEW.id
          AND (ra2.rubric_id = NEW.self_review_rubric_id OR r.review_round = 'self-review')
          AND ra2.completed_at IS NULL
          AND ra2.release_date IS NULL
    ),
    section_shifts AS MATERIALIZED (
        -- _calculate_effective_due_date depends on the student only through their lab section (no
        -- section: the base due date), so one assignee per section stands for all of them: one
        -- pair of calls per section instead of per self-review.
        SELECT
            g.lab_section_id,
            public._calculate_effective_due_date(NEW.id, g.profile_id, NEW.due_date, NEW.minutes_due_after_lab)
              - public._calculate_effective_due_date(NEW.id, g.profile_id, OLD.due_date, OLD.minutes_due_after_lab)
              AS base_shift
        FROM (
            SELECT sr.lab_section_id, (array_agg(sr.assignee_profile_id ORDER BY sr.assignee_profile_id))[1] AS profile_id
            FROM self_reviews sr
            GROUP BY sr.lab_section_id
        ) g
    ),
    -- MATERIALIZED so calculate_final_due_date and the baselines run once per self-review.
    shifted AS MATERIALIZED (
        SELECT
            sr.id,
            sr.submission_id,
            ss.base_shift,
            CASE
                WHEN public._due_date_lookup_allowed(NEW.id, sr.assignee_profile_id, sr.group_id)
                    THEN public.calculate_final_due_date(NEW.id, sr.assignee_profile_id, sr.group_id)
            END AS new_due
        FROM self_reviews sr
        JOIN section_shifts ss ON ss.lab_section_id IS NOT DISTINCT FROM sr.lab_section_id
    ),
    deltas AS MATERIALIZED (
        SELECT
            x.id,
            CASE
                WHEN x.new_due IS NULL THEN x.base_shift
                ELSE public._self_review_readiness_baseline(x.submission_id, x.new_due)
                   - public._self_review_readiness_baseline(x.submission_id, x.new_due - x.base_shift)
            END AS delta
        FROM shifted x
    )
    UPDATE public.review_assignments ra
    SET due_date = ra.due_date + d.delta
    FROM deltas d
    WHERE ra.id = d.id
      AND d.delta IS NOT NULL
      AND d.delta <> INTERVAL '0';

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change() IS
  'When assignments.due_date or minutes_due_after_lab changes, moves each incomplete self-review (no release_date, no release_at) by the change in its assignee''s lab-adjusted deadline (computed once per lab section), read through _self_review_readiness_baseline (issue #504).';

REVOKE ALL ON FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change() FROM PUBLIC, anon, authenticated;

-- SHARE ROW EXCLUSIVE on assignments.
CREATE OR REPLACE TRIGGER trigger_shift_self_review_on_assignment_due_date_change
  AFTER UPDATE OF due_date, minutes_due_after_lab ON public.assignments
  FOR EACH ROW
  WHEN (
    OLD.due_date IS DISTINCT FROM NEW.due_date
    OR OLD.minutes_due_after_lab IS DISTINCT FROM NEW.minutes_due_after_lab
  )
  EXECUTE FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change();

-- ---------------------------------------------------------------------------------------------
-- 5. A self-review that moves to a replacement submission
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._refresh_self_review_due_date_on_submission_move()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_self_review_rubric_id bigint;
  v_deadline_offset bigint;
  v_release_at timestamptz;
  v_group_id bigint;
  v_found boolean;
  v_coding_due timestamptz;
  v_ready timestamptz;
  v_min_due timestamptz;
BEGIN
  IF NEW.submission_id IS NOT DISTINCT FROM OLD.submission_id
     OR NEW.completed_at IS NOT NULL
     OR NEW.release_date IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT a.self_review_rubric_id, ars.deadline_offset, ars.release_at
  INTO v_self_review_rubric_id, v_deadline_offset, v_release_at
  FROM public.assignments a
  LEFT JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
  WHERE a.id = NEW.assignment_id;

  IF NOT FOUND OR v_release_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.rubric_id IS DISTINCT FROM v_self_review_rubric_id
     AND NOT EXISTS (
       SELECT 1 FROM public.rubrics r WHERE r.id = NEW.rubric_id AND r.review_round = 'self-review'
     ) THEN
    RETURN NEW;
  END IF;

  SELECT s.assignment_group_id
  INTO v_group_id
  FROM public.submissions s
  WHERE s.id = NEW.submission_id;
  v_found := FOUND;

  IF NOT v_found THEN
    RETURN NEW;
  END IF;

  IF v_group_id IS NULL THEN
    SELECT agm.assignment_group_id
    INTO v_group_id
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_id = NEW.assignment_id
      AND agm.profile_id = NEW.assignee_profile_id
    LIMIT 1;
  END IF;

  IF NOT public._due_date_lookup_allowed(NEW.assignment_id, NEW.assignee_profile_id, v_group_id) THEN
    RETURN NEW;
  END IF;

  v_coding_due := public.calculate_final_due_date(NEW.assignment_id, NEW.assignee_profile_id, v_group_id);
  v_ready := public._self_review_readiness_baseline(NEW.submission_id, v_coding_due);

  IF v_coding_due IS NOT NULL AND v_ready > v_coding_due THEN
    v_min_due := v_ready + (INTERVAL '1 hour' * COALESCE(v_deadline_offset, 0));
    IF NEW.due_date < v_min_due THEN
      NEW.due_date := v_min_due;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public._refresh_self_review_due_date_on_submission_move() IS
  'When an incomplete self-review (no release_date, no release_at) moves to a submission made by the deadline whose files landed after it, pushes its due date out to the files'' landing time + deadline_offset. Never shortens a due date.';

REVOKE ALL ON FUNCTION public._refresh_self_review_due_date_on_submission_move() FROM PUBLIC, anon, authenticated;

-- SHARE ROW EXCLUSIVE on review_assignments.
CREATE OR REPLACE TRIGGER trg_refresh_self_review_due_date_on_submission_move
  BEFORE UPDATE OF submission_id ON public.review_assignments
  FOR EACH ROW
  WHEN (NEW.submission_id IS DISTINCT FROM OLD.submission_id)
  EXECUTE FUNCTION public._refresh_self_review_due_date_on_submission_move();

-- ---------------------------------------------------------------------------------------------
-- 6. The every-minute self-review cron. Body: 20260522180000 (grants: 20261015120000). The daily
--    repo analytics refresh that 20260522180000 dropped is restored through section 7's helper.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_assignment_deadlines_passed()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_class record;
    v_attempted integer := 0;
    v_failed integer := 0;
    v_last_class bigint;
    v_last_state text;
    v_last_error text;
    v_refreshed integer;
BEGIN
    -- One statement per class: broadcast_submission_reviews_statement() refuses a statement that
    -- writes submission_reviews in more than one class.
    --
    -- Window: due_date or release_at in [now - 30 days, now + 7 days], as before. Lookback: an
    -- assignment due 30 to 180 days ago, without release_at, whose latest possible deadline still
    -- falls inside the window. That bound is due_date + minutes_due_after_lab (the lab deadline is
    -- the last lab meeting before due_date plus that offset) + the largest individual extension +
    -- the largest group extension on the assignment. It reads only assignment_due_date_exceptions
    -- (indexed by assignment_id), so a student with a long extension still gets a self-review
    -- without scanning submissions for every recent assignment each minute.
    FOR v_class IN
        SELECT a.class_id, ARRAY_AGG(a.id ORDER BY a.id) AS assignment_ids
        FROM public.assignments a
        INNER JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
        WHERE a.archived_at IS NULL
            AND ars.enabled = true
            AND a.self_review_rubric_id IS NOT NULL
            AND (
                a.due_date BETWEEN (NOW() - INTERVAL '30 days') AND (NOW() + INTERVAL '7 days')
                OR (
                    ars.release_at IS NOT NULL
                    AND ars.release_at BETWEEN (NOW() - INTERVAL '30 days') AND (NOW() + INTERVAL '7 days')
                )
                OR (
                    ars.release_at IS NULL
                    AND a.due_date >= NOW() - INTERVAL '180 days'
                    AND a.due_date < NOW() - INTERVAL '30 days'
                    AND a.due_date
                        + (GREATEST(COALESCE(a.minutes_due_after_lab, 0), 0) * INTERVAL '1 minute')
                        + COALESCE((
                            SELECT (COALESCE(MAX(x.total) FILTER (WHERE x.is_group), 0)
                                    + COALESCE(MAX(x.total) FILTER (WHERE NOT x.is_group), 0))
                                   * INTERVAL '1 minute'
                            FROM (
                                SELECT
                                    e.assignment_group_id IS NOT NULL AS is_group,
                                    SUM(GREATEST(COALESCE(e.hours, 0) * 60 + COALESCE(e.minutes, 0), 0)) AS total
                                FROM public.assignment_due_date_exceptions e
                                WHERE e.assignment_id = a.id
                                GROUP BY e.assignment_group_id, CASE WHEN e.assignment_group_id IS NULL THEN e.student_id END
                            ) x
                        ), INTERVAL '0')
                        >= NOW() - INTERVAL '30 days'
                )
            )
        GROUP BY a.class_id
        ORDER BY a.class_id
    LOOP
        -- Each class in its own block, i.e. a subtransaction. An error undoes only this class's
        -- writes in this run (the submission reviews and review assignments of its one statement),
        -- is logged as a WARNING to the Postgres log, as run_grading_automation_cron_proc does, and
        -- the loop goes on; the class is tried again next minute. Nothing in the run relies on an
        -- error aborting it: the cron sets no lock_timeout and takes no advisory lock, a lock
        -- timeout or deadlock in one class says nothing about the others, and locks taken in a
        -- block that fails are released with it. OTHERS does not match query_canceled, so a
        -- statement_timeout or a cancel still stops the whole run. When every class fails, the run
        -- raises after the loop (below).
        v_attempted := v_attempted + 1;
        BEGIN
            WITH eligible_assignments AS MATERIALIZED (
                SELECT
                    a.id AS assignment_id,
                    a.class_id,
                    a.self_review_rubric_id,
                    ars.deadline_offset,
                    ars.release_at
                FROM public.assignments a
                INNER JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
                WHERE a.id = ANY (v_class.assignment_ids)
            ),
            students_without_review_assignments AS MATERIALIZED (
                -- Pre-filter (student, assignment) pairs without a review assignment.
                SELECT DISTINCT
                    ur.private_profile_id AS student_profile_id,
                    ur.class_id,
                    ea.assignment_id,
                    ea.self_review_rubric_id,
                    ea.deadline_offset,
                    ea.release_at
                FROM public.user_roles ur
                CROSS JOIN eligible_assignments ea
                WHERE ur.role = 'student'
                    AND ur.disabled = false
                    AND ur.class_id = ea.class_id
                    AND NOT EXISTS (
                        SELECT 1 FROM public.review_assignments ra
                        WHERE ra.assignment_id = ea.assignment_id
                            AND ra.assignee_profile_id = ur.private_profile_id
                    )
            ),
            students_past_deadline AS MATERIALIZED (
                -- Individual submissions. A student in a group has no active individual submission
                -- (20260424200000's join trigger and guard), so the group branch covers them.
                --
                -- Skipped until ready for review, by the checks of #1544's
                -- _submission_review_unready_reason that staging's columns support: files still being
                -- ingested; an upload or PR submission with no files yet; a refused push (git,
                -- run_number 0, with a workflow_run_error); an exam scan not finalized. Once #1544 and
                -- this migration are both merged, replace this filter and the group branch's copy with
                -- public._submission_review_unready_reason(s.id) IS NULL, in a migration that sorts
                -- after this one.
                SELECT DISTINCT
                    sw.assignment_id,
                    sw.class_id,
                    sw.self_review_rubric_id,
                    sw.deadline_offset,
                    sw.release_at,
                    sw.student_profile_id,
                    s.id AS submission_id,
                    NULL::bigint AS assignment_group_id
                FROM students_without_review_assignments sw
                INNER JOIN public.submissions s ON (
                    s.assignment_id = sw.assignment_id
                    AND s.profile_id = sw.student_profile_id
                    AND s.is_active = true
                    AND s.assignment_group_id IS NULL
                    AND NOT s.ingestion_pending
                )
                WHERE CASE
                        WHEN s.submitted_via IN ('upload', 'pr')
                            THEN EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
                        WHEN s.submitted_via = 'git' AND COALESCE(s.run_number, 0) = 0
                            THEN NOT EXISTS (SELECT 1 FROM public.workflow_run_error w WHERE w.submission_id = s.id)
                        WHEN s.submitted_via = 'manual'
                            THEN NOT EXISTS (
                                SELECT 1 FROM public.exam_scanned_submissions e
                                WHERE e.submission_id = s.id AND e.finalized_at IS NULL
                            )
                        ELSE true
                    END
                AND (
                    (sw.release_at IS NOT NULL AND sw.release_at <= NOW())
                    OR (
                        sw.release_at IS NULL
                        AND public.calculate_final_due_date(sw.assignment_id, sw.student_profile_id, NULL) <= NOW()
                    )
                )

                UNION ALL

                -- Group submissions (the same readiness filter).
                SELECT DISTINCT
                    sw.assignment_id,
                    sw.class_id,
                    sw.self_review_rubric_id,
                    sw.deadline_offset,
                    sw.release_at,
                    agm.profile_id AS student_profile_id,
                    s.id AS submission_id,
                    s.assignment_group_id
                FROM students_without_review_assignments sw
                INNER JOIN public.assignment_groups_members agm ON (
                    agm.profile_id = sw.student_profile_id
                    AND agm.assignment_id = sw.assignment_id
                )
                INNER JOIN public.submissions s ON (
                    s.assignment_group_id = agm.assignment_group_id
                    AND s.assignment_id = agm.assignment_id
                    AND s.is_active = true
                    AND NOT s.ingestion_pending
                )
                WHERE CASE
                        WHEN s.submitted_via IN ('upload', 'pr')
                            THEN EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
                        WHEN s.submitted_via = 'git' AND COALESCE(s.run_number, 0) = 0
                            THEN NOT EXISTS (SELECT 1 FROM public.workflow_run_error w WHERE w.submission_id = s.id)
                        WHEN s.submitted_via = 'manual'
                            THEN NOT EXISTS (
                                SELECT 1 FROM public.exam_scanned_submissions e
                                WHERE e.submission_id = s.id AND e.finalized_at IS NULL
                            )
                        ELSE true
                    END
                AND (
                    (sw.release_at IS NOT NULL AND sw.release_at <= NOW())
                    OR (
                        sw.release_at IS NULL
                        AND public.calculate_final_due_date(sw.assignment_id, agm.profile_id, s.assignment_group_id) <= NOW()
                    )
                )
            ),
            missing_submission_reviews AS (
                -- One row per (submission, rubric): group members who pass the deadline in the same run
                -- share it. ON CONFLICT covers a row finalize_submission_early wrote concurrently.
                INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
                SELECT DISTINCT ON (spd.submission_id, spd.self_review_rubric_id)
                    0, false, 0,
                    spd.class_id,
                    spd.submission_id,
                    'Self Review',
                    spd.self_review_rubric_id
                FROM students_past_deadline spd
                WHERE NOT EXISTS (
                    SELECT 1 FROM public.submission_reviews sr
                    WHERE sr.submission_id = spd.submission_id
                        AND sr.rubric_id = spd.self_review_rubric_id
                )
                ORDER BY spd.submission_id, spd.self_review_rubric_id
                ON CONFLICT (submission_id, rubric_id) DO NOTHING
                RETURNING id, submission_id, rubric_id
            ),
            all_submission_reviews AS (
                -- The final INSERT cannot see rows the CTE above wrote, so take them from RETURNING.
                SELECT msr.id, msr.submission_id, msr.rubric_id FROM missing_submission_reviews msr
                UNION ALL
                SELECT sr.id, sr.submission_id, sr.rubric_id
                FROM public.submission_reviews sr
                WHERE EXISTS (
                    SELECT 1 FROM students_past_deadline spd
                    WHERE spd.submission_id = sr.submission_id
                        AND spd.self_review_rubric_id = sr.rubric_id
                )
            )
            -- Create review assignments for every student past their deadline.
            INSERT INTO public.review_assignments (
                due_date,
                assignee_profile_id,
                submission_id,
                submission_review_id,
                assignment_id,
                rubric_id,
                class_id
            )
            SELECT
                CASE
                    -- release_at + offset + the student's extensions: the non-negative exceptions
                    -- of the student and of their group, the rows #1411 added to review assignments.
                    -- The syncs give the same target, so an extension moves the self-review to the
                    -- same place whether it was granted before or after this run.
                    WHEN spd.release_at IS NOT NULL
                        THEN spd.release_at
                            + (INTERVAL '1 hour' * COALESCE(spd.deadline_offset, 0))
                            + (
                                SELECT COALESCE(SUM(make_interval(hours => e.hours, mins => e.minutes)), INTERVAL '0')
                                FROM public.assignment_due_date_exceptions e
                                WHERE e.assignment_id = spd.assignment_id
                                    AND (e.student_id = spd.student_profile_id
                                         OR e.assignment_group_id = spd.assignment_group_id)
                                    AND e.hours >= 0
                                    AND e.minutes >= 0
                            )
                    ELSE public._self_review_readiness_baseline(
                            spd.submission_id,
                            public.calculate_final_due_date(spd.assignment_id, spd.student_profile_id, spd.assignment_group_id)
                        ) + (INTERVAL '1 hour' * COALESCE(spd.deadline_offset, 0))
                END,
                spd.student_profile_id,
                spd.submission_id,
                sr.id,
                spd.assignment_id,
                spd.self_review_rubric_id,
                spd.class_id
            FROM students_past_deadline spd
            INNER JOIN all_submission_reviews sr ON (
                sr.submission_id = spd.submission_id
                AND sr.rubric_id = spd.self_review_rubric_id
            )
            ON CONFLICT (assignee_profile_id, submission_review_id) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            v_failed := v_failed + 1;
            v_last_class := v_class.class_id;
            v_last_state := SQLSTATE;
            v_last_error := SQLERRM;
            RAISE WARNING 'check_assignment_deadlines_passed: class % failed: % (SQLSTATE %)',
                v_class.class_id, SQLERRM, SQLSTATE;
        END;
    END LOOP;

    -- After the classes, and in its own block: an error in the daily repo analytics refresh is
    -- logged and never undoes the self-reviews above. Before 02:00 UTC, or once the day's refresh
    -- is done, it only reads one system_settings row.
    BEGIN
        v_refreshed := public._enqueue_daily_repo_analytics_refresh(now());
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'check_assignment_deadlines_passed: daily repo analytics refresh failed: % (SQLSTATE %)',
            SQLERRM, SQLSTATE;
    END;

    -- Every class failed: nothing was written, so fail the run, and cron.job_run_details records
    -- it as failed with this message (a WARNING alone is only in the Postgres log, and nothing
    -- alerts on it). An error that hits every class, such as a column a later migration renamed,
    -- shows there every minute. The raise rolls back the whole run, so the one run a day in which
    -- the daily refresh did its work (it returned a count) does not raise: otherwise a failure
    -- of every class would also stop the refresh until it was fixed.
    IF v_attempted > 0 AND v_failed = v_attempted AND v_refreshed IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = v_last_state,
            MESSAGE = format(
                'check_assignment_deadlines_passed: all %s classes failed; the last, class %s: %s',
                v_attempted, v_last_class, v_last_error
            );
    END IF;
END;
$$;

COMMENT ON FUNCTION public.check_assignment_deadlines_passed() IS
    'Every minute: creates self-review assignments for students past their deadline, one class per statement, each class in its own exception block (a failing class is logged as a WARNING and retried next run; the others go on). Window: due_date or release_at within [now-30d, now+7d], plus assignments due 30-180 days ago whose longest extension reaches into that window. Skips submissions not ready for review (files still being ingested, an upload or PR with no files, a refused push, an exam scan not finalized). Due date: release_at + deadline_offset + the student''s and group''s non-negative exceptions when release_at is set, otherwise _self_review_readiness_baseline(submission, calculate_final_due_date) + deadline_offset. Then, in its own block, _enqueue_daily_repo_analytics_refresh(now()). Raises when every class failed, unless that refresh did its work in the run.';

REVOKE ALL ON FUNCTION public.check_assignment_deadlines_passed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_assignment_deadlines_passed() TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. The daily repo analytics refresh, restored
-- ---------------------------------------------------------------------------------------------
-- History. 20260315200001 made check_assignment_deadlines_passed enqueue a repo analytics refresh
-- at 02:00 UTC (hour 2, minute 0) through enqueue_repo_analytics_fetch(class, assignment, org, NULL)
-- for every released, unarchived assignment due that UTC day or later in a class with a GitHub org.
-- 20260317000001 spread it over the 02:00 UTC hour, one assignment a minute (minute mod count).
-- 20260322000001, the last body with the block, kept the hour, picked one assignment a minute by
-- epoch seconds mod count, and limited it to assignments with enable_repo_analytics; it also made
-- the bulk call send one async_calls_low_priority message per 20 GitHub-ready repositories.
-- 20260522180000 rebuilt the cron from the older 20251006232741 body and dropped the block, so
-- nothing has enqueued the refresh since May.
--
-- Restored as once per UTC day, with 20260322000001's eligibility. The first run at or after 02:00
-- UTC claims the day and enqueues every eligible assignment in that run:
--   * Not skipped by a late or missing run: the gate is "02:00 UTC or later and not yet claimed
--     today", not "minute 0", so whichever run comes first after 02:00 does it.
--   * Not run twice: the claim (system_settings 'repo_analytics_daily_refresh', the UTC date in
--     last_run_on) and the queue messages (pgmq rows) commit or roll back together, and a run that
--     finds another run holding the row skips it (SKIP LOCKED) instead of waiting or repeating it.
--   * No stagger. 20260322000001's pick did not reach each assignment once a day: pg_cron starts on
--     the minute, so epoch seconds mod the count depend on start-up jitter (with none, only
--     positions that are multiples of gcd(60, count) are ever picked: with 2 to 6 assignments,
--     only the first), and past 60 assignments some were never picked. The stagger came when the
--     bulk call sent one async_calls message per assignment, whose job fetched every repository;
--     since 20260322000001 it sends batches of 20 repositories to async_calls_low_priority, which
--     github-async-worker reads only when async_calls is empty.
-- An assignment whose enqueue fails is logged as a WARNING and skipped for the day, as before;
-- the others go on. A failure outside that loop rolls back the claim, so the next run retries.
-- lock_timeout bounds any lock wait to 5 seconds, so the cron's commit (and its self-reviews)
-- is never held behind a lock this refresh waits for.
--
-- p_now is the run's time; the cron passes now(). Returns the number of assignments for which at
-- least one message was queued (0 when it claimed the day but none had GitHub-ready repositories),
-- or NULL when it did nothing (before 02:00 UTC, already done that day, or another run holds it).
CREATE OR REPLACE FUNCTION public._enqueue_daily_repo_analytics_refresh(p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  c_key constant text := 'repo_analytics_daily_refresh';
  v_utc timestamp;
  v_day date;
  v_last text;
  v_enqueued integer := 0;
  v_failed integer := 0;
  r record;
BEGIN
  IF p_now IS NULL THEN
    RETURN NULL;
  END IF;

  v_utc := p_now AT TIME ZONE 'UTC';
  v_day := v_utc::date;
  IF v_utc::time < TIME '02:00' THEN
    RETURN NULL;
  END IF;

  -- Done today? A plain read, so the rest of the day's runs lock nothing.
  SELECT s.value ->> 'last_run_on'
  INTO v_last
  FROM public.system_settings s
  WHERE s.key = c_key;

  IF FOUND THEN
    IF (CASE WHEN v_last ~ '^\d{4}-\d{2}-\d{2}$' THEN v_last::date END) >= v_day THEN
      RETURN NULL;
    END IF;

    -- Claim the day. A run that holds the row is doing (or checking) it: skip, never wait. Under
    -- READ COMMITTED the locked row is the latest version, so a claim committed since the read
    -- above is seen here.
    SELECT s.value ->> 'last_run_on'
    INTO v_last
    FROM public.system_settings s
    WHERE s.key = c_key
    FOR UPDATE SKIP LOCKED;

    IF NOT FOUND
       OR (CASE WHEN v_last ~ '^\d{4}-\d{2}-\d{2}$' THEN v_last::date END) >= v_day THEN
      RETURN NULL;
    END IF;
  ELSE
    -- The row is seeded below; recreate it if it was deleted.
    INSERT INTO public.system_settings (key, value)
    VALUES (c_key, pg_catalog.jsonb_build_object('last_run_on', v_day))
    ON CONFLICT (key) DO NOTHING;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
  END IF;

  FOR r IN
    SELECT a.id AS assignment_id, a.class_id, c.github_org
    FROM public.assignments a
    JOIN public.classes c ON c.id = a.class_id
    WHERE (a.release_date IS NULL OR a.release_date <= p_now)
      AND (a.due_date AT TIME ZONE 'UTC')::date >= v_day
      AND a.archived_at IS NULL
      AND a.enable_repo_analytics = true
      AND NULLIF(pg_catalog.btrim(c.github_org), '') IS NOT NULL
    ORDER BY a.id
  LOOP
    BEGIN
      -- It returns the number of messages sent: 0 for a non-GitHub assignment or one with no
      -- GitHub-ready repositories, which is not counted.
      IF public.enqueue_repo_analytics_fetch(r.class_id, r.assignment_id, r.github_org, NULL) > 0 THEN
        v_enqueued := v_enqueued + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      RAISE WARNING 'check_assignment_deadlines_passed: enqueue_repo_analytics_fetch failed for assignment_id=% class_id=%: % (SQLSTATE %)',
        r.assignment_id, r.class_id, SQLERRM, SQLSTATE;
    END;
  END LOOP;

  UPDATE public.system_settings
  SET value = pg_catalog.jsonb_build_object(
        'last_run_on', v_day,
        'ran_at', p_now,
        'assignments_enqueued', v_enqueued,
        'assignments_failed', v_failed
      ),
      updated_at = pg_catalog.now()
  WHERE key = c_key;

  RETURN v_enqueued;
END;
$$;

COMMENT ON FUNCTION public._enqueue_daily_repo_analytics_refresh(timestamptz) IS
  'Daily repo analytics refresh, called by check_assignment_deadlines_passed with now(). From 02:00 UTC, once per UTC day (claimed in system_settings repo_analytics_daily_refresh), calls enqueue_repo_analytics_fetch(class, assignment, org, NULL) for every released, unarchived assignment with enable_repo_analytics, due that UTC day or later, in a class with a GitHub org. Returns the number of assignments for which a message was queued (0 when none was), or NULL when it did nothing. Delete the row''s last_run_on to run it again the same day.';

REVOKE ALL ON FUNCTION public._enqueue_daily_repo_analytics_refresh(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._enqueue_daily_repo_analytics_refresh(timestamptz) TO service_role;

-- The claim row. Empty, so the first run from 02:00 UTC after this deploy enqueues that day's refresh.
INSERT INTO public.system_settings (key, value)
VALUES ('repo_analytics_daily_refresh', '{}'::jsonb)
ON CONFLICT (key) DO NOTHING;
