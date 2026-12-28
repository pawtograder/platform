-- Group deadlines, late tokens and early finalization.
--
-- Split from 46dbee8f ("Address final Codex review findings on grading automation and ingestion",
-- never merged). Every function below starts from its newest body on staging, named above it, and
-- adds only this PR's changes.
--
-- What changes for students and staff:
--   1. A group's deadline is the latest of its members' deadlines (owner decision). For each member
--      who is not disabled in the class: their lab-adjusted due date plus their own individual
--      exceptions, with a negative total counted as zero. The group deadline is the latest of
--      those, plus the group's own exceptions. Before, it was one member's (whichever profile the
--      caller passed) deadline plus that member's and the group's exceptions, so the answer
--      depended on the caller. One helper, _final_due_date, computes it for every caller:
--      calculate_final_due_date (and through it push enforcement in autograder-create-submission
--      and PushDirectSubmission, the student dashboard from #1532, submission_set_active and
--      apply_deadline_regrade), the late-token functions, the bulk exception RPC, and the regrade
--      candidate search from #815/#1537.
--   2. Early finalization stays in force, and is marked explicitly. finalize_submission_early
--      records a negative exception flagged is_early_finalization; nothing else may set the flag,
--      and it never changes (section 1), so a staff member shortening a deadline no longer
--      finalizes the student. Existing finalize rows are backfilled. While it is in force the
--      deadline is the moment of the finalization, until staff reopen it with a later positive
--      exception (one a student cannot write: its creator is not the student or a group member),
--      so moving the assignment's due date or lab schedule, earlier or later, neither reopens nor
--      moves a finalized submission. Clients cannot date an exception themselves. Every
--      way in refuses a finalized submitter: Actions runs (even for a push made before finalizing),
--      push-direct, pull-request versions, uploads, submission_set_active and late tokens; a run
--      already ingesting when the student finalized completes without becoming active (sections
--      9 and 13). finalize_submission_early enforces the self-review setting's allow_early, can
--      finalize again after a reopen (reusing an incomplete self-review assignment), and refuses
--      while the active submission is not ready for review (#1544's rule).
--   3. Group late tokens: a group may spend a token when at least one active member has
--      assignment and course balance left, and a group's tokens count against every member's
--      course allowance. Students can no longer write a non-positive extension for themselves
--      through RLS (finalize_submission_early is the way to finish early), and their own
--      extensions are whole hours (the INSERT policy never priced `minutes`).
--   4. Staff bulk extensions go through insert_assignment_due_date_exceptions_batch, which takes
--      every advisory lock for the batch in ascending key order before writing, can set a target
--      due date instead of hours, and can skip students or groups that finalized early.
--   5. Self-reviews (#1546 hand-offs, section 15): when the assignment's due date or lab offset
--      changes, each self-review moves by the change in its assignee's final deadline (so a group
--      moves together and a finalized student stays put); the self-review cron uses #1544's
--      readiness rule; and a release_at self-review created by finalize includes the student's
--      extensions and follows later ones.
--
-- Lock order. Writers that change which submission is active or what a deadline is take, in this
-- order and skipping what they do not need:
--   1. the per-submitter promote_push_direct_submission advisory lock,
--   2. the submission_ordinal_counters row,
--   3. the due-date-exception advisory keys: for a group, the group's key and every member's key in
--      ascending key order (acquire_assignment_due_date_exception_lock); for a student, their key,
--   4. the class_late_tokens advisory keys, in profile order,
--   5. rows.
-- apply_deadline_regrade (#815) locks the staged preview row before the counter, so nothing here
-- touches a staged preview after taking the counter: submission_set_active returns on a staged
-- preview before taking any lock, as #815 did.
--
-- Deploy: ALTER TABLE (the new column and its CHECK) and ALTER POLICY take ACCESS EXCLUSIVE on
-- assignment_due_date_exceptions until commit; the CHECK and the backfill read the whole table
-- once. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on lab_sections and lab_section_meetings (writes
-- wait, reads do not) until commit, and DROP FUNCTION on
-- promote_push_direct_submission(bigint, bigint, bigint) waits for running calls. The migrations
-- job runs this file with psql --single-transaction, so SET LOCAL lasts until then; give up after
-- 10 seconds rather than queue writes behind a long transaction.
SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- 1. Early finalization: the flag, and when a finalization is in force (new)
-- ---------------------------------------------------------------------------------------------
-- finalize_submission_early records a finalization as a negative exception, and until now every
-- reader took "a negative exception" to mean "finalized", so a staff member who shortened a
-- student's deadline also finalized them. is_early_finalization marks the rows finalize wrote;
-- nothing else sets it, and nothing changes it after the insert.
--
-- ADD COLUMN with a constant default rewrites nothing. The CHECK scans the table once under the
-- ACCESS EXCLUSIVE lock the ALTER takes (the ALTER POLICY in section 12 takes the same lock).
ALTER TABLE public.assignment_due_date_exceptions
  ADD COLUMN is_early_finalization boolean NOT NULL DEFAULT false;

ALTER TABLE public.assignment_due_date_exceptions
  ADD CONSTRAINT assignment_due_date_exceptions_early_finalization_negative
  CHECK (NOT is_early_finalization OR hours < 0 OR minutes < 0);

COMMENT ON COLUMN public.assignment_due_date_exceptions.is_early_finalization IS
  'True only on the negative exception finalize_submission_early writes when a student (or their group) finalizes early. Set by that function alone and never changed afterwards (trigger assignment_due_date_exceptions_guard_early_finalization). A staff-entered negative exception shortens the deadline without finalizing.';

-- Backfill: the rows finalize_submission_early wrote. Every version of it (20250703014545,
-- 20250712150000, 20250811200000, 20260413234500, 20260522180000, 20260530120000) inserted, for the
-- calling student's own private profile:
--   * a negative hours/minutes pair (it refused when nothing was left to subtract),
--   * tokens_consumed 0 and no note,
--   * creator_id = that student profile,
--   * for a group, assignment_group_id set and student_id NULL; otherwise student_id = creator_id
--     and assignment_group_id NULL.
-- Staff rows have a staff creator (the dialogs and the bulk RPC write the staff member's profile;
-- class-wide extensions write the instructor's), and a student's own late-token row is positive
-- with tokens. Before 20250703014545 the app wrote the same shape directly, so those rows match
-- too. A negative row a student wrote through the old INSERT policy (section 12 closes it) has the
-- same shape and cannot be told apart; it counted as a finalization before this migration as well.
-- Runs before the guard and lock triggers below exist. The row-level realtime broadcast and audit
-- triggers fire once per matched row; the self-review and auto-assign triggers listen only to
-- other columns.
UPDATE public.assignment_due_date_exceptions e
SET is_early_finalization = true
WHERE (e.hours < 0 OR e.minutes < 0)
  AND e.tokens_consumed = 0
  AND e.note IS NULL
  AND (
    (e.assignment_group_id IS NULL AND e.student_id = e.creator_id)
    OR (e.assignment_group_id IS NOT NULL AND e.student_id IS NULL)
  )
  AND EXISTS (
    SELECT 1
    FROM public.user_roles ur
    WHERE ur.private_profile_id = e.creator_id
      AND ur.class_id = e.class_id
      AND ur.role = 'student'
  );

-- Nobody writes the flag directly: not a student, not staff, not the service role, whether through
-- PostgREST or a SECURITY INVOKER function. An insert may set it only inside
-- finalize_submission_early, which sets the transaction-local pawtograder.finalizing_submission_early
-- around its insert and runs as the function owner. An update may never change it. Column grants
-- cannot do this: migrate.sh Phase 3.5 grants table-level DML on every RLS-enabled table, and a
-- column-level grant would make it grant SELECT only. SECURITY INVOKER, so current_user is the
-- writer (inside a SECURITY DEFINER function, its owner). Named to fire before
-- trg_assignment_due_date_exceptions_acquire_lock (BEFORE triggers fire in name order), so a
-- refused write takes no lock.
CREATE OR REPLACE FUNCTION public.assignment_due_date_exceptions_guard_early_finalization()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_early_finalization
       AND (
         current_user IN ('authenticated', 'anon', 'service_role')
         OR COALESCE(current_setting('pawtograder.finalizing_submission_early', true), '') <> 'on'
       ) THEN
      RAISE EXCEPTION 'Only finalize_submission_early can record an early finalization'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.is_early_finalization IS DISTINCT FROM OLD.is_early_finalization THEN
    RAISE EXCEPTION 'is_early_finalization cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.assignment_due_date_exceptions_guard_early_finalization() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER assignment_due_date_exceptions_guard_early_finalization
BEFORE INSERT OR UPDATE ON public.assignment_due_date_exceptions
FOR EACH ROW
EXECUTE FUNCTION public.assignment_due_date_exceptions_guard_early_finalization();

-- created_at orders a submitter's exceptions, and the latest finalization stays in force unless a
-- reopen is dated after it (_active_early_finalization_at below). The column only defaults to
-- now(), so a client writing through PostgREST could date its own row (say in 2099), after every
-- finalization still to come. For a client's write (current_user authenticated or anon) the server
-- sets created_at on INSERT, and no client may change created_at or id afterwards. It sets now(),
-- the default, so trg_assignment_due_date_exceptions_acquire_lock, which fires after this trigger
-- (BEFORE triggers fire in name order), still dates the row after any write it waited behind.
-- SECURITY INVOKER, so current_user is the writer; the SECURITY DEFINER writers
-- (finalize_submission_early, apply_late_token_extension) run as their owner and leave the default.
CREATE OR REPLACE FUNCTION public.assignment_due_date_exceptions_server_created_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
  ELSIF NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'The created_at and id of a due date exception cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.assignment_due_date_exceptions_server_created_at() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER assignment_due_date_exceptions_server_created_at
BEFORE INSERT OR UPDATE ON public.assignment_due_date_exceptions
FOR EACH ROW
EXECUTE FUNCTION public.assignment_due_date_exceptions_server_created_at();

-- When the submitter's latest early finalization happened, or NULL when there is none in force:
-- the latest flagged exception in (created_at, id) order, unless it was reopened by a positive
-- exception after it that a student cannot write (deleting the flagged row also reopens). Students
-- write only rows whose creator is themselves: the INSERT policy's student branch
-- (authorize_to_create_own_due_date_extension) requires the caller's own profile as creator, and
-- for a group membership, and the automatic late token (apply_late_token_extension) records the
-- pushing student. Staff rows carry the staff member's profile (the policy's staff branch requires
-- one of the caller's own). So a reopen is a later positive row whose creator is not the student
-- (individual) or not a member of the group, whether or not it charged tokens. A student's own late
-- token never reopens, even one dated after the finalization (a row from before this migration,
-- when tokens were not refused after finalizing). The UI mirror, activeEarlyFinalizationAt in
-- hooks/useCourseController.tsx, applies the same rule.
-- A group is finalized only by a group-scoped exception: a member's own finalization from before
-- they joined does not finalize the group. A student's scope is their individual rows
-- (assignment_group_id NULL), as the lock trigger and finalize use. p_excluded_exception_ids leaves
-- exceptions out, for "what was the state before these were granted" (the regrade window).
--
-- SECURITY INVOKER with no SET clause: calculate_final_due_date calls it (through _final_due_date)
-- once per row of the security_invoker views, so it must stay cheap. Every name is
-- schema-qualified. authenticated may execute it because it reads only what RLS lets the caller
-- read; insert_assignment_due_date_exceptions_batch (also SECURITY INVOKER) calls it.
CREATE OR REPLACE FUNCTION public._active_early_finalization_at(
  p_assignment_id bigint,
  p_profile_id uuid,
  p_assignment_group_id bigint,
  p_excluded_exception_ids bigint[] DEFAULT NULL
)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  WITH scoped AS (
    SELECT e.id, e.created_at, e.hours, e.minutes, e.is_early_finalization, e.creator_id
    FROM public.assignment_due_date_exceptions e
    WHERE e.assignment_id = p_assignment_id
      AND (
        (p_assignment_group_id IS NOT NULL AND e.assignment_group_id = p_assignment_group_id)
        OR (p_assignment_group_id IS NULL AND e.student_id = p_profile_id AND e.assignment_group_id IS NULL)
      )
      AND NOT (e.id = ANY (COALESCE(p_excluded_exception_ids, '{}'::bigint[])))
  ),
  latest_finalization AS (
    SELECT s.id, s.created_at
    FROM scoped s
    WHERE s.is_early_finalization
    ORDER BY s.created_at DESC, s.id DESC
    LIMIT 1
  )
  SELECT f.created_at
  FROM latest_finalization f
  WHERE NOT EXISTS (
    SELECT 1
    FROM scoped r
    WHERE r.hours::bigint * 60 + r.minutes > 0
      AND (r.created_at, r.id) > (f.created_at, f.id)
      AND CASE
            WHEN p_assignment_group_id IS NULL THEN r.creator_id IS DISTINCT FROM p_profile_id
            ELSE NOT EXISTS (
              SELECT 1
              FROM public.assignment_groups_members agm
              WHERE agm.assignment_group_id = p_assignment_group_id
                AND agm.profile_id = r.creator_id
            )
          END
  );
$$;

REVOKE ALL ON FUNCTION public._active_early_finalization_at(bigint, uuid, bigint, bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._active_early_finalization_at(bigint, uuid, bigint, bigint[]) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. The one deadline formula (new)
-- ---------------------------------------------------------------------------------------------
-- The final deadline of a student (p_assignment_group_id NULL) or a group, unchecked. Callers that
-- answer end users check _due_date_lookup_allowed first (calculate_final_due_date,
-- calculate_uncapped_final_due_date).
--   * Student: lab-adjusted due date + the student's exceptions. Same as staging's
--     calculate_final_due_date, except while an early finalization is in force (below).
--   * Group: the latest, over members not disabled in the class, of (lab-adjusted due date + the
--     member's own exceptions, a negative total counted as zero), plus the group's exceptions.
--     With no such member, p_profile_id's deadline stands in for the latest.
-- While an early finalization is in force (the student's own, or for a group the group's), the
-- deadline is the moment of that finalization, whatever the schedule says: a finalized student
-- does not move when the due date or lab schedule moves, earlier or later. (It used to be the
-- earlier of the two, so moving the due date before the finalization moved the finalized
-- student's deadline and self-review with it.) p_cap_at_early_finalization false ignores the
-- finalization: the deadline a reopening positive exception is added to.
-- p_base_due_date / p_base_minutes_due_after_lab give a whole schedule other than the assignment's
-- current one (the regrade window's old schedule); with p_base_due_date NULL the current schedule
-- is used. Lab dates come from the 4-argument _calculate_effective_due_date (#815), which reads lab
-- meetings in the lab section's own time zone (#1529, #986).
--
-- SECURITY INVOKER with no SET clause, for the per-row cost reason above. Only SECURITY DEFINER
-- functions and service_role run it.
CREATE OR REPLACE FUNCTION public._final_due_date(
  p_assignment_id bigint,
  p_profile_id uuid,
  p_assignment_group_id bigint,
  p_base_due_date timestamptz DEFAULT NULL,
  p_base_minutes_due_after_lab integer DEFAULT NULL,
  p_excluded_exception_ids bigint[] DEFAULT NULL,
  p_cap_at_early_finalization boolean DEFAULT true
)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_due_date timestamptz;
  v_minutes_due_after_lab integer;
  v_excluded bigint[] := COALESCE(p_excluded_exception_ids, '{}'::bigint[]);
  v_group_minutes bigint;
  v_due timestamptz;
  v_finalized_at timestamptz;
BEGIN
  IF p_base_due_date IS NULL THEN
    SELECT a.due_date, a.minutes_due_after_lab
    INTO v_due_date, v_minutes_due_after_lab
    FROM public.assignments a
    WHERE a.id = p_assignment_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Assignment with id % not found', p_assignment_id;
    END IF;
  ELSE
    v_due_date := p_base_due_date;
    v_minutes_due_after_lab := p_base_minutes_due_after_lab;
  END IF;

  IF p_assignment_group_id IS NOT NULL THEN
    SELECT COALESCE(SUM(e.hours::bigint * 60 + e.minutes), 0)
    INTO v_group_minutes
    FROM public.assignment_due_date_exceptions e
    WHERE e.assignment_id = p_assignment_id
      AND e.assignment_group_id = p_assignment_group_id
      AND NOT (e.id = ANY (v_excluded));

    -- Without a lab offset every member has the same base, so the lab lookup is skipped.
    SELECT MAX(
      CASE WHEN v_minutes_due_after_lab IS NULL THEN v_due_date
           ELSE public._calculate_effective_due_date(p_assignment_id, m.profile_id, v_due_date, v_minutes_due_after_lab)
      END
      + GREATEST(0, COALESCE((
          SELECT SUM(e.hours::bigint * 60 + e.minutes)
          FROM public.assignment_due_date_exceptions e
          WHERE e.assignment_id = p_assignment_id
            AND e.student_id = m.profile_id
            AND e.assignment_group_id IS DISTINCT FROM p_assignment_group_id
            AND NOT (e.id = ANY (v_excluded))
        ), 0)) * interval '1 minute'
    )
    INTO v_due
    FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = p_assignment_group_id
      AND m.assignment_id = p_assignment_id
      AND NOT EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.class_id = m.class_id
          AND ur.private_profile_id = m.profile_id
          AND ur.disabled
      );

    IF v_due IS NULL THEN
      v_due :=
        CASE WHEN v_minutes_due_after_lab IS NULL OR p_profile_id IS NULL THEN v_due_date
             ELSE public._calculate_effective_due_date(p_assignment_id, p_profile_id, v_due_date, v_minutes_due_after_lab)
        END
        + GREATEST(0, COALESCE((
            SELECT SUM(e.hours::bigint * 60 + e.minutes)
            FROM public.assignment_due_date_exceptions e
            WHERE p_profile_id IS NOT NULL
              AND e.assignment_id = p_assignment_id
              AND e.student_id = p_profile_id
              AND e.assignment_group_id IS DISTINCT FROM p_assignment_group_id
              AND NOT (e.id = ANY (v_excluded))
          ), 0)) * interval '1 minute';
    END IF;

    v_due := v_due + v_group_minutes * interval '1 minute';

    IF p_cap_at_early_finalization THEN
      v_finalized_at := public._active_early_finalization_at(p_assignment_id, NULL, p_assignment_group_id, v_excluded);
    END IF;
  ELSE
    v_due :=
      CASE WHEN v_minutes_due_after_lab IS NULL OR p_profile_id IS NULL THEN v_due_date
           ELSE public._calculate_effective_due_date(p_assignment_id, p_profile_id, v_due_date, v_minutes_due_after_lab)
      END
      + COALESCE((
          SELECT SUM(e.hours::bigint * 60 + e.minutes)
          FROM public.assignment_due_date_exceptions e
          WHERE p_profile_id IS NOT NULL
            AND e.assignment_id = p_assignment_id
            AND e.student_id = p_profile_id
            AND NOT (e.id = ANY (v_excluded))
        ), 0) * interval '1 minute';

    IF p_cap_at_early_finalization AND p_profile_id IS NOT NULL THEN
      v_finalized_at := public._active_early_finalization_at(p_assignment_id, p_profile_id, NULL, v_excluded);
    END IF;
  END IF;

  IF v_finalized_at IS NOT NULL THEN
    RETURN v_finalized_at;
  END IF;
  RETURN v_due;
END;
$$;

REVOKE ALL ON FUNCTION public._final_due_date(bigint, uuid, bigint, timestamptz, integer, bigint[], boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._final_due_date(bigint, uuid, bigint, timestamptz, integer, bigint[], boolean) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. calculate_final_due_date
--    Newest body: 20261015120000_lock_down_security_definer_functions.sql §4j. Same signature,
--    grants and authorization check, and still no SET clause (the views call it per row). The
--    computation is _final_due_date's.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.calculate_final_due_date(assignment_id_param bigint, student_profile_id_param uuid, assignment_group_id_param bigint DEFAULT NULL::bigint)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
AS $function$
BEGIN
    IF NOT public._due_date_lookup_allowed(assignment_id_param, student_profile_id_param, assignment_group_id_param) THEN
        RAISE EXCEPTION 'Access denied: not your due date' USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN public._final_due_date(assignment_id_param, student_profile_id_param, assignment_group_id_param);
END;
$function$;

REVOKE ALL ON FUNCTION public.calculate_final_due_date(bigint, uuid, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calculate_final_due_date(bigint, uuid, bigint) TO authenticated, service_role;

-- The deadline ignoring an early finalization: what a new positive exception (which reopens a
-- finalized submission) is added to. insert_assignment_due_date_exceptions_batch's target-date
-- mode uses it. Same check as calculate_final_due_date. No view calls it per row, so unlike
-- calculate_final_due_date it pins search_path (every name in it and in _final_due_date is
-- schema-qualified).
CREATE OR REPLACE FUNCTION public.calculate_uncapped_final_due_date(assignment_id_param bigint, student_profile_id_param uuid, assignment_group_id_param bigint DEFAULT NULL::bigint)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    IF NOT public._due_date_lookup_allowed(assignment_id_param, student_profile_id_param, assignment_group_id_param) THEN
        RAISE EXCEPTION 'Access denied: not your due date' USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN public._final_due_date(
        assignment_id_param, student_profile_id_param, assignment_group_id_param,
        p_cap_at_early_finalization => false);
END;
$function$;

REVOKE ALL ON FUNCTION public.calculate_uncapped_final_due_date(bigint, uuid, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calculate_uncapped_final_due_date(bigint, uuid, bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Due-date-exception advisory locks
--    acquire_assignment_due_date_exception_lock: newest body 20260413234500. A group's deadline
--    now depends on each member's own exceptions, so locking a group also locks every member's
--    key, all in ascending key order. Every caller is SECURITY DEFINER, so it is service_role only.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.acquire_assignment_due_date_exception_lock(
  _assignment_id bigint,
  _student_id uuid,
  _assignment_group_id bigint
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lock_key bigint;
BEGIN
  IF _assignment_group_id IS NOT NULL THEN
    FOR v_lock_key IN
      SELECT DISTINCT lk.lock_key
      FROM (
        SELECT public.assignment_due_date_exception_lock_key(_assignment_id, NULL, _assignment_group_id) AS lock_key
        UNION ALL
        SELECT public.assignment_due_date_exception_lock_key(_assignment_id, agm.profile_id, NULL)
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_id = _assignment_id
          AND agm.assignment_group_id = _assignment_group_id
      ) lk
      ORDER BY lk.lock_key ASC
    LOOP
      PERFORM pg_advisory_xact_lock(v_lock_key);
    END LOOP;
  ELSE
    PERFORM pg_advisory_xact_lock(
      public.assignment_due_date_exception_lock_key(_assignment_id, _student_id, NULL)
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_assignment_due_date_exception_lock(bigint, uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_assignment_due_date_exception_lock(bigint, uuid, bigint) TO service_role;

-- insert_assignment_due_date_exceptions_batch (SECURITY INVOKER) computes keys itself.
GRANT EXECUTE ON FUNCTION public.assignment_due_date_exception_lock_key(bigint, uuid, bigint) TO authenticated, service_role;

-- Every direct write (staff dialogs, token grants, the student late-token insert) takes the same
-- locks as the RPCs, so a write cannot slip between an RPC's check and its insert. An insert left
-- with the default created_at that waited behind a newer write for the same target gets a
-- created_at after that write, so "latest exception" (_active_early_finalization_at) follows the
-- order the writes were serialized in, not the order their transactions started.
-- New. Rows of one multi-row statement lock in row order; staff bulk grants go through
-- insert_assignment_due_date_exceptions_batch, which sorts every key first.
CREATE OR REPLACE FUNCTION public._assignment_due_date_exceptions_acquire_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lock_key bigint;
  v_now_clock timestamptz;
  v_prev_max_at timestamptz;
  v_prev_max_id bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.acquire_assignment_due_date_exception_lock(NEW.assignment_id, NEW.student_id, NEW.assignment_group_id);

    IF NEW.created_at = now() THEN
      v_now_clock := clock_timestamp();
      SELECT e.created_at, e.id
      INTO v_prev_max_at, v_prev_max_id
      FROM public.assignment_due_date_exceptions e
      WHERE e.assignment_id = NEW.assignment_id
        AND (
          (NEW.assignment_group_id IS NOT NULL AND e.assignment_group_id = NEW.assignment_group_id)
          OR (NEW.assignment_group_id IS NULL AND e.student_id = NEW.student_id AND e.assignment_group_id IS NULL)
        )
        AND e.created_at <= v_now_clock + interval '1 second'
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT 1;

      IF v_prev_max_at IS NOT NULL
         AND (v_prev_max_at > NEW.created_at OR (v_prev_max_at = NEW.created_at AND v_prev_max_id >= NEW.id)) THEN
        NEW.created_at := GREATEST(v_now_clock, v_prev_max_at + interval '1 microsecond');
      END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.acquire_assignment_due_date_exception_lock(OLD.assignment_id, OLD.student_id, OLD.assignment_group_id);
    RETURN OLD;
  ELSE
    -- Both the old and the new target, in one ascending pass.
    FOR v_lock_key IN
      SELECT DISTINCT lk.lock_key
      FROM (
        SELECT public.assignment_due_date_exception_lock_key(OLD.assignment_id, OLD.student_id, OLD.assignment_group_id) AS lock_key
        UNION ALL
        SELECT public.assignment_due_date_exception_lock_key(OLD.assignment_id, agm.profile_id, NULL)
        FROM public.assignment_groups_members agm
        WHERE OLD.assignment_group_id IS NOT NULL
          AND agm.assignment_id = OLD.assignment_id
          AND agm.assignment_group_id = OLD.assignment_group_id
        UNION ALL
        SELECT public.assignment_due_date_exception_lock_key(NEW.assignment_id, NEW.student_id, NEW.assignment_group_id)
        UNION ALL
        SELECT public.assignment_due_date_exception_lock_key(NEW.assignment_id, agm.profile_id, NULL)
        FROM public.assignment_groups_members agm
        WHERE NEW.assignment_group_id IS NOT NULL
          AND agm.assignment_id = NEW.assignment_id
          AND agm.assignment_group_id = NEW.assignment_group_id
      ) lk
      ORDER BY lk.lock_key ASC
    LOOP
      PERFORM pg_advisory_xact_lock(v_lock_key);
    END LOOP;
    RETURN NEW;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._assignment_due_date_exceptions_acquire_lock() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_assignment_due_date_exceptions_acquire_lock
BEFORE INSERT OR UPDATE OR DELETE ON public.assignment_due_date_exceptions
FOR EACH ROW
EXECUTE FUNCTION public._assignment_due_date_exceptions_acquire_lock();

-- ---------------------------------------------------------------------------------------------
-- 5. Staff bulk extensions (new)
-- ---------------------------------------------------------------------------------------------
-- Inserts p_rows (a JSON array of assignment_due_date_exceptions rows) after taking every advisory
-- key the batch needs, in ascending order, so concurrent bulk grants cannot deadlock. A row may
-- give target_due_date instead of hours/minutes: the row then adds the whole minutes from the
-- target's uncapped deadline to target_due_date, and is skipped if that is not later. With
-- p_include_finalized false, a student or group with an early finalization in force (rechecked
-- under the locks) is skipped, so a finalization that landed after the page loaded is not undone.
-- Returns the inserted ids. SECURITY INVOKER: the INSERT policy decides who may write each row.
CREATE OR REPLACE FUNCTION public.insert_assignment_due_date_exceptions_batch(
  p_rows jsonb,
  p_include_finalized boolean DEFAULT true
)
RETURNS bigint[]
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lock_key bigint;
  v_inserted_ids bigint[];
  v_granter_class_ids bigint[];
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'p_rows must be a JSON array';
  END IF;

  -- Authorize before taking any lock, so a caller who may not grant extensions cannot hold
  -- other students' keys even briefly: every row's class must be one where the caller holds
  -- grant_extensions (the staff branch of the INSERT policy), and its assignment must belong to
  -- that class. The INSERT policy still checks each row in full. service_role is not checked.
  IF current_user IN ('authenticated', 'anon') THEN
    v_granter_class_ids := ARRAY(SELECT public.user_class_ids_with_capability('grant_extensions'));
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_rows) AS elem
      WHERE NOT COALESCE((elem->>'class_id')::bigint = ANY (v_granter_class_ids), false)
         OR NOT EXISTS (
           SELECT 1
           FROM public.assignments a
           WHERE a.id = (elem->>'assignment_id')::bigint
             AND a.class_id = (elem->>'class_id')::bigint
         )
    ) THEN
      RAISE EXCEPTION 'Only staff who may grant extensions in the class can add exceptions in bulk'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  FOR v_lock_key IN
    WITH parsed AS (
      SELECT
        (elem->>'assignment_id')::bigint AS assignment_id,
        NULLIF(elem->>'student_id', '')::uuid AS student_id,
        NULLIF(elem->>'assignment_group_id', '')::bigint AS assignment_group_id
      FROM jsonb_array_elements(p_rows) AS elem
    ),
    keys AS (
      SELECT public.assignment_due_date_exception_lock_key(p.assignment_id, p.student_id, p.assignment_group_id) AS lock_key
      FROM parsed p
      WHERE p.assignment_id IS NOT NULL
      UNION ALL
      SELECT public.assignment_due_date_exception_lock_key(p.assignment_id, agm.profile_id, NULL)
      FROM parsed p
      JOIN public.assignment_groups_members agm
        ON agm.assignment_id = p.assignment_id
       AND agm.assignment_group_id = p.assignment_group_id
      WHERE p.assignment_id IS NOT NULL
    )
    SELECT DISTINCT k.lock_key
    FROM keys k
    ORDER BY k.lock_key ASC
  LOOP
    PERFORM pg_advisory_xact_lock(v_lock_key);
  END LOOP;

  WITH parsed_rows AS (
    SELECT
      (elem->>'class_id')::bigint AS class_id,
      (elem->>'assignment_id')::bigint AS assignment_id,
      NULLIF(elem->>'student_id', '')::uuid AS student_id,
      NULLIF(elem->>'assignment_group_id', '')::bigint AS assignment_group_id,
      NULLIF(elem->>'creator_id', '')::uuid AS creator_id,
      COALESCE((elem->>'hours')::integer, 0) AS hours,
      COALESCE((elem->>'minutes')::integer, 0) AS minutes,
      NULLIF(elem->>'target_due_date', '')::timestamptz AS target_due_date,
      COALESCE((elem->>'tokens_consumed')::integer, 0) AS tokens_consumed,
      elem->>'note' AS note
    FROM jsonb_array_elements(p_rows) AS elem
  ),
  resolved_rows AS (
    SELECT
      pr.*,
      CASE
        WHEN pr.target_due_date IS NOT NULL THEN
          CEIL(EXTRACT(EPOCH FROM (
            pr.target_due_date
            - public.calculate_uncapped_final_due_date(pr.assignment_id, pr.student_id, pr.assignment_group_id)
          )) / 60.0)::integer
        ELSE pr.hours * 60 + pr.minutes
      END AS resolved_total_minutes
    FROM parsed_rows pr
  ),
  inserted AS (
    INSERT INTO public.assignment_due_date_exceptions (
      class_id, assignment_id, student_id, assignment_group_id, creator_id, hours, minutes, tokens_consumed, note
    )
    SELECT
      rr.class_id,
      rr.assignment_id,
      rr.student_id,
      rr.assignment_group_id,
      rr.creator_id,
      CASE WHEN rr.target_due_date IS NOT NULL THEN rr.resolved_total_minutes / 60 ELSE rr.hours END,
      CASE WHEN rr.target_due_date IS NOT NULL THEN rr.resolved_total_minutes % 60 ELSE rr.minutes END,
      rr.tokens_consumed,
      rr.note
    FROM resolved_rows rr
    WHERE (rr.target_due_date IS NULL OR rr.resolved_total_minutes > 0)
      AND (
        COALESCE(p_include_finalized, true)
        OR public._active_early_finalization_at(
             rr.assignment_id,
             CASE WHEN rr.assignment_group_id IS NULL THEN rr.student_id END,
             rr.assignment_group_id
           ) IS NULL
      )
    RETURNING id
  )
  SELECT COALESCE(array_agg(id ORDER BY id), '{}'::bigint[])
  INTO v_inserted_ids
  FROM inserted;

  RETURN v_inserted_ids;
END;
$$;

REVOKE ALL ON FUNCTION public.insert_assignment_due_date_exceptions_batch(jsonb, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.insert_assignment_due_date_exceptions_batch(jsonb, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 6. Late tokens
-- ---------------------------------------------------------------------------------------------
-- Tokens a group has used on an assignment, as seen by one member (new; was inlined three times in
-- 46dbee8f): the group's tokens, plus the most any active member spent on their own extensions
-- (that member's extension already moves the group's deadline). A member's own gifted tokens
-- (negative tokens_consumed) give that member room back. p_profile_id NULL: no member's own usage.
CREATE OR REPLACE FUNCTION public._group_assignment_late_tokens_used(
  p_assignment_id bigint,
  p_assignment_group_id bigint,
  p_profile_id uuid
)
RETURNS integer
LANGUAGE sql
STABLE
AS $$
  SELECT (
    COALESCE((
      SELECT SUM(e.tokens_consumed)
      FROM public.assignment_due_date_exceptions e
      WHERE e.assignment_id = p_assignment_id
        AND e.assignment_group_id = p_assignment_group_id
    ), 0)
    + CASE
        WHEN own.used < 0 THEN own.used + top.used
        ELSE GREATEST(own.used, top.used)
      END
  )::integer
  FROM (
    SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer AS used
    FROM public.assignment_due_date_exceptions e
    WHERE p_profile_id IS NOT NULL
      AND e.assignment_id = p_assignment_id
      AND e.student_id = p_profile_id
      AND e.assignment_group_id IS NULL
  ) own,
  (
    SELECT COALESCE(MAX(GREATEST(0, member_used.used)), 0)::integer AS used
    FROM (
      SELECT COALESCE(SUM(e.tokens_consumed), 0) AS used
      FROM public.assignment_groups_members agm
      LEFT JOIN public.assignment_due_date_exceptions e
        ON e.assignment_id = p_assignment_id
       AND e.student_id = agm.profile_id
       AND e.assignment_group_id IS NULL
      WHERE agm.assignment_group_id = p_assignment_group_id
        AND agm.assignment_id = p_assignment_id
        AND NOT EXISTS (
          SELECT 1
          FROM public.user_roles ur
          WHERE ur.class_id = agm.class_id
            AND ur.private_profile_id = agm.profile_id
            AND ur.disabled
        )
      GROUP BY agm.profile_id
    ) member_used
  ) top;
$$;

REVOKE ALL ON FUNCTION public._group_assignment_late_tokens_used(bigint, bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._group_assignment_late_tokens_used(bigint, bigint, uuid) TO service_role;

-- apply_late_token_extension: newest body 20260413234501 (grants 20261015120000). Adds the class
-- token locks, the early-finalization refusal (reason 'finalized_early') and the group policy.
-- The finalization check comes before the deadline check: finalize_submission_early rounds up to
-- the next minute, so a push in that minute would otherwise count as on time. A student in a group
-- for the assignment gets no individual token there (reason 'in_group', before any lock or
-- charge), as authorize_to_create_own_due_date_extension refuses one: the group's shared tokens
-- apply, and an individual row would move the group's deadline (a member's own exceptions count
-- toward it) while charging one member and skipping the group's per-assignment cap.
CREATE OR REPLACE FUNCTION public.apply_late_token_extension(
  p_assignment_id bigint,
  p_student_id uuid,
  p_assignment_group_id bigint,
  p_class_id bigint,
  p_creator_id uuid,
  p_hours_late integer,
  p_tokens_needed integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_max_tokens_assignment integer;
  v_max_tokens_class integer;
  v_tokens_used_assignment integer;
  v_tokens_used_class integer;
  v_tokens_remaining integer;
  v_lock_profile_id uuid;
BEGIN
  IF p_assignment_group_id IS NULL
     AND EXISTS (
       SELECT 1
       FROM public.assignment_groups_members agm
       WHERE agm.assignment_id = p_assignment_id
         AND agm.profile_id = COALESCE(p_student_id, p_creator_id)
     ) THEN
    RETURN jsonb_build_object(
      'success', false,
      'tokens_needed', p_tokens_needed,
      'tokens_remaining', 0,
      'reason', 'in_group'
    );
  END IF;

  -- Prevent concurrent RPC calls from same student or group on this assignment.
  PERFORM public.acquire_assignment_due_date_exception_lock(p_assignment_id, COALESCE(p_student_id, p_creator_id), p_assignment_group_id);

  -- Course-wide balances, in profile order: one member's token can be spent from any assignment.
  IF p_assignment_group_id IS NOT NULL THEN
    FOR v_lock_profile_id IN
      SELECT agm.profile_id
      FROM public.assignment_groups_members agm
      WHERE agm.assignment_group_id = p_assignment_group_id
        AND agm.assignment_id = p_assignment_id
      ORDER BY agm.profile_id
    LOOP
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('class_late_tokens:' || p_class_id::text || ':p' || v_lock_profile_id::text, 0)
      );
    END LOOP;
  ELSIF p_student_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('class_late_tokens:' || p_class_id::text || ':p' || p_student_id::text, 0)
    );
  END IF;

  IF public._active_early_finalization_at(
       p_assignment_id,
       CASE WHEN p_assignment_group_id IS NULL THEN p_student_id END,
       p_assignment_group_id
     ) IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'tokens_needed', p_tokens_needed,
      'tokens_remaining', 0,
      'reason', 'finalized_early'
    );
  END IF;

  -- If the student is no longer late just return success they already have extension
  IF NOW() <= public.calculate_final_due_date(p_assignment_id, COALESCE(p_student_id, p_creator_id), p_assignment_group_id) THEN
    RETURN jsonb_build_object('success', true);
  END IF;

  IF p_tokens_needed <= 0 OR p_hours_late <= 0 THEN
    RAISE EXCEPTION 'p_tokens_needed and p_hours_late must be positive, got % and %', p_tokens_needed, p_hours_late;
  END IF;

  -- Load limits from the same assignment/class pair so the RPC cannot mix contexts
  SELECT
    a.max_late_tokens,
    c.late_tokens_per_student
  INTO v_max_tokens_assignment, v_max_tokens_class
  FROM public.assignments a
  JOIN public.classes c
    ON c.id = a.class_id
  WHERE a.id = p_assignment_id
    AND a.class_id = p_class_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment % does not belong to class %', p_assignment_id, p_class_id;
  END IF;

  IF p_assignment_group_id IS NOT NULL THEN
    -- Group policy: enough if one active member has both assignment and course balance left. The
    -- group's extension then counts against every member's course allowance. With no active
    -- member, the group's own usage decides.
    SELECT COALESCE(
      MAX(LEAST(
        v_max_tokens_assignment - public._group_assignment_late_tokens_used(p_assignment_id, p_assignment_group_id, m.profile_id),
        v_max_tokens_class - (
          SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer
          FROM public.assignment_due_date_exceptions e
          WHERE e.class_id = p_class_id
            AND (
              e.student_id = m.profile_id
              OR EXISTS (
                SELECT 1
                FROM public.assignment_groups_members agm2
                WHERE agm2.assignment_group_id = e.assignment_group_id
                  AND agm2.profile_id = m.profile_id
              )
            )
        )
      )),
      LEAST(
        v_max_tokens_assignment - public._group_assignment_late_tokens_used(p_assignment_id, p_assignment_group_id, NULL),
        v_max_tokens_class - (
          SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer
          FROM public.assignment_due_date_exceptions e
          WHERE e.class_id = p_class_id
            AND e.assignment_group_id = p_assignment_group_id
        )
      )
    )::integer
    INTO v_tokens_remaining
    FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = p_assignment_group_id
      AND m.assignment_id = p_assignment_id
      AND NOT EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.class_id = m.class_id
          AND ur.private_profile_id = m.profile_id
          AND ur.disabled
      );
  ELSE
    SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer INTO v_tokens_used_assignment
    FROM public.assignment_due_date_exceptions e
    WHERE e.assignment_id = p_assignment_id
      AND e.student_id = p_student_id;

    -- The course allowance counts the student's groups' tokens too.
    SELECT COALESCE(SUM(e.tokens_consumed), 0)::integer INTO v_tokens_used_class
    FROM public.assignment_due_date_exceptions e
    WHERE e.class_id = p_class_id
      AND (
        e.student_id = p_student_id
        OR EXISTS (
          SELECT 1
          FROM public.assignment_groups_members agm2
          WHERE agm2.assignment_group_id = e.assignment_group_id
            AND agm2.profile_id = p_student_id
        )
      );

    v_tokens_remaining := LEAST(v_max_tokens_assignment - v_tokens_used_assignment, v_max_tokens_class - v_tokens_used_class);
  END IF;

  IF p_tokens_needed > v_tokens_remaining THEN
    RETURN jsonb_build_object(
      'success', false,
      'tokens_needed', p_tokens_needed,
      'tokens_remaining', GREATEST(0, v_tokens_remaining)
    );
  END IF;

  INSERT INTO public.assignment_due_date_exceptions
    (assignment_id, student_id, assignment_group_id, class_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES
    (p_assignment_id, p_student_id, p_assignment_group_id, p_class_id, p_creator_id, p_hours_late, 0, p_tokens_needed, 'Auto-applied on late submission');

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_late_token_extension(bigint, uuid, bigint, bigint, uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_late_token_extension(bigint, uuid, bigint, bigint, uuid, integer, integer) TO service_role;

-- authorize_to_create_own_due_date_extension: the student branch of the INSERT policy on
-- assignment_due_date_exceptions (20261207120300, #1411, unchanged). Newest body 20260413234500
-- (grants 20261015120000). Changes:
--   * a non-positive extension is refused (finalize_submission_early finishes early; a negative
--     row with negative tokens_consumed also handed the student tokens back);
--   * the creator must be the caller's enabled profile, and membership is checked before any lock;
--   * once in a group for the assignment, a student cannot take an individual token there;
--   * only an early finalization in force blocks a token (an instructor's reopen lifts it);
--   * group policy and course allowance as in apply_late_token_extension;
--   * require_tokens_before_due_date is enforced against the current deadline.
CREATE OR REPLACE FUNCTION public.authorize_to_create_own_due_date_extension(_student_id uuid, _assignment_group_id bigint, _assignment_id bigint, _class_id bigint, _creator_id uuid, _hours_to_extend integer, _tokens_consumed integer)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  tokens_used_this_assignment int;
  tokens_used_all_assignments int;
  tokens_remaining int;
  tokens_needed int;
  max_tokens_for_assignment int;
  v_require_tokens_before_due_date boolean;
  private_profile_id uuid;
  v_lock_profile_id uuid;
begin
  if _hours_to_extend is null or _hours_to_extend <= 0 then
    return false;
  end if;

  -- Validate that the declared number of tokens consumed is correct
  -- Use numeric division to avoid integer division truncation before ceil()
  tokens_needed := ceil(_hours_to_extend::numeric / 24);
  if tokens_needed != _tokens_consumed then
    return false;
  end if;

  -- The caller's enabled profile in the class that is the creator (a user can hold a student and
  -- a staff profile in one class).
  select ur.private_profile_id
  from public.user_roles ur
  where ur.user_id = auth.uid()
    and ur.class_id = _class_id
    and ur.disabled = false
    and ur.private_profile_id = _creator_id
  limit 1
  into private_profile_id;
  if private_profile_id is null then
    return false;
  end if;

  -- Membership before any lock, so a stranger cannot contend on another student's locks.
  if _assignment_group_id is not null then
    if not exists (
      select 1
      from public.assignment_groups_members
      where assignment_group_id = _assignment_group_id
        and assignment_id = _assignment_id
        and profile_id = private_profile_id
    ) then
      return false;
    end if;
  else
    if private_profile_id is distinct from _student_id then
      return false;
    end if;
    -- In a group, the group's shared max_late_tokens applies: no individual tokens.
    if exists (
      select 1
      from public.assignment_groups_members
      where assignment_id = _assignment_id
        and profile_id = private_profile_id
    ) then
      return false;
    end if;
  end if;

  -- Serialize checks for this assignment + group/profile tuple against concurrent inserts.
  perform public.acquire_assignment_due_date_exception_lock(_assignment_id, _student_id, _assignment_group_id);

  -- Course-wide balances, in profile order (same order as apply_late_token_extension).
  if _assignment_group_id is not null then
    for v_lock_profile_id in
      select agm.profile_id
      from public.assignment_groups_members agm
      where agm.assignment_group_id = _assignment_group_id
        and agm.assignment_id = _assignment_id
      order by agm.profile_id
    loop
      perform pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('class_late_tokens:' || _class_id::text || ':p' || v_lock_profile_id::text, 0)
      );
    end loop;
  else
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('class_late_tokens:' || _class_id::text || ':p' || _student_id::text, 0)
    );
  end if;

  if public._active_early_finalization_at(
       _assignment_id,
       case when _assignment_group_id is null then _student_id end,
       _assignment_group_id
     ) is not null then
    return false;
  end if;

  select late_tokens_per_student from public.classes where id = _class_id into tokens_remaining;

  if _assignment_group_id is not null then
    tokens_used_this_assignment := public._group_assignment_late_tokens_used(_assignment_id, _assignment_group_id, private_profile_id);
  else
    select coalesce(sum(tokens_consumed), 0)
    from public.assignment_due_date_exceptions
    where student_id = _student_id and assignment_id = _assignment_id
    into tokens_used_this_assignment;
  end if;

  -- The requesting student's course allowance: their own tokens and their groups' tokens.
  select coalesce(sum(adde.tokens_consumed), 0)::integer
  from public.assignment_due_date_exceptions adde
  where adde.class_id = _class_id
    and (
      adde.student_id = private_profile_id
      or exists (
        select 1
        from public.assignment_groups_members agm
        where agm.assignment_group_id = adde.assignment_group_id
          and agm.profile_id = private_profile_id
      )
    )
  into tokens_used_all_assignments;

  if tokens_used_all_assignments + tokens_needed > tokens_remaining then
    return false;
  end if;

  -- Verify assignment exists and belongs to the specified class before checking max_late_tokens
  select max_late_tokens, require_tokens_before_due_date
  from public.assignments
  where id = _assignment_id and class_id = _class_id
  into max_tokens_for_assignment, v_require_tokens_before_due_date;

  -- If assignment doesn't exist or class_id doesn't match, reject the request
  if max_tokens_for_assignment is null then
    return false;
  end if;

  if coalesce(v_require_tokens_before_due_date, false)
     and now() > public._final_due_date(_assignment_id, private_profile_id, _assignment_group_id) then
    return false;
  end if;

  if tokens_used_this_assignment + tokens_needed > max_tokens_for_assignment then
    return false;
  end if;

  return true;
end;
$function$;

REVOKE ALL ON FUNCTION public.authorize_to_create_own_due_date_extension(uuid, bigint, bigint, bigint, uuid, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_to_create_own_due_date_extension(uuid, bigint, bigint, bigint, uuid, integer, integer) TO authenticated, service_role;

-- Tokens the group has used on the assignment, as the student UI must show it: students cannot
-- read teammates' individual exceptions, which count (new). For the caller's own membership
-- profile when they are in the group, otherwise for staff of the class (or an admin), with no
-- member's own usage.
CREATE OR REPLACE FUNCTION public.get_group_assignment_late_tokens_used(
  p_assignment_id bigint,
  p_assignment_group_id bigint
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_class_id bigint;
  v_caller_profile_id uuid;
BEGIN
  SELECT ag.class_id INTO v_class_id
  FROM public.assignment_groups ag
  WHERE ag.id = p_assignment_group_id
    AND ag.assignment_id = p_assignment_id;

  IF v_class_id IS NULL THEN
    RETURN 0;
  END IF;

  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    SELECT ur.private_profile_id
    INTO v_caller_profile_id
    FROM public.user_roles ur
    JOIN public.assignment_groups_members agm
      ON agm.assignment_group_id = p_assignment_group_id
     AND agm.assignment_id = p_assignment_id
     AND agm.profile_id = ur.private_profile_id
    WHERE ur.user_id = auth.uid()
      AND ur.class_id = v_class_id
      AND ur.disabled = false
    ORDER BY (ur.role = 'student') DESC, ur.id ASC
    LIMIT 1;

    IF v_caller_profile_id IS NULL AND NOT EXISTS (
      SELECT 1
      FROM public.user_roles ur
      WHERE ur.user_id = auth.uid()
        AND ur.disabled = false
        AND ((ur.class_id = v_class_id AND ur.role IN ('instructor', 'grader')) OR ur.role = 'admin')
    ) THEN
      RAISE EXCEPTION 'Access denied: must be a member of this assignment group'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  RETURN COALESCE(public._group_assignment_late_tokens_used(p_assignment_id, p_assignment_group_id, v_caller_profile_id), 0);
END;
$$;

REVOKE ALL ON FUNCTION public.get_group_assignment_late_tokens_used(bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_group_assignment_late_tokens_used(bigint, bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. finalize_submission_early
--    Newest body: 20260530120000 (grants 20261015120000). Changes:
--      * a disabled (dropped) student is not authorized;
--      * locks promote lock -> counter -> exception keys, so it serializes with pushes,
--        submission_set_active and new submissions;
--      * enforces assignment_self_review_settings.allow_early;
--      * "already finalized" means a finalization in force (_active_early_finalization_at), so a
--        reopened student or group can finalize again; a member's own finalization from before
--        they joined the group does not block the group;
--      * the offset is computed in whole minutes once (hours and minutes rounded separately could
--        land an hour early);
--      * a group member finalizes the group's active submission, never an individual one left from
--        before the group;
--      * refuses while the active submission is not ready for review, by #1544's
--        _submission_review_unready_reason (still syncing, an upload or PR without files, a
--        refused push, or a newer submission still syncing that will replace it), the rule the
--        self-review cron and review assignment use;
--      * marks its exception is_early_finalization (section 1), the only writer that may;
--      * locks the self-review submission_reviews row, then review_assignments (the completion
--        trigger's order), refuses if the self-review is complete, and reuses an incomplete self-
--        review assignment (left by a reopen) instead of refusing "Self review already assigned";
--      * with release_at, the self-review is due release_at + offset + the student's and the
--        group's non-negative exceptions, as check_assignment_deadlines_passed creates it, so the
--        two agree and a later extension moves it (section 15 lets the syncs match a row whose
--        release_date is release_at). A reused row gets release_date only when it has none and
--        release_at is still ahead, and then exactly release_at, so it stays in the syncs.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finalize_submission_early(this_assignment_id bigint, this_profile_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    this_assignment public.assignments;
    this_group_id bigint;
    this_self_review_setting public.assignment_self_review_settings;
    this_active_submission_id bigint;
    this_active_submitted_via text;
    this_unready_reason text;
    existing_submission_review_id bigint;
    existing_ra_submission_review_id bigint;
    existing_review_assignment_id bigint;
    existing_ra_completed_at timestamp with time zone;
    existing_sr_completed_at timestamp with time zone;
    new_self_review_due timestamp with time zone;
    v_submitter text;
    v_counter_group_id bigint;
    v_counter_profile_id uuid;
    total_minutes_to_subtract integer;
    hours_to_subtract integer;
    minutes_to_subtract integer;
    utc_now TIMESTAMP WITH TIME ZONE := date_trunc('minute', now() + interval '59 second');
    effective_due_date timestamp with time zone;
BEGIN
    -- Get the assignment first
    SELECT * INTO this_assignment FROM public.assignments WHERE id = this_assignment_id;

    -- Check if assignment exists
    IF this_assignment.id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'Assignment not found');
    END IF;

    -- Confirm this is a private profile for a student in this class, else abort
    -- A dropped (disabled) student cannot finalize, as they cannot submit.
    IF NOT EXISTS (
        SELECT 1 FROM public.user_roles
        WHERE private_profile_id = this_profile_id
        AND role = 'student'
        AND class_id = this_assignment.class_id
        AND user_id = auth.uid()
        AND disabled IS NOT TRUE
    ) THEN
        RETURN json_build_object('success', false, 'error', 'Not authorized');
    END IF;

    -- Get the group of the student for this assignment
    SELECT assignment_group_id INTO this_group_id
    FROM public.assignment_groups_members
    WHERE profile_id = this_profile_id
    AND class_id = this_assignment.class_id
    AND assignment_id = this_assignment.id
    LIMIT 1;

    -- Lock order: promote lock, counter, exception keys (header of this migration).
    v_submitter := coalesce('g' || this_group_id::text, 'p' || this_profile_id::text);
    PERFORM pg_advisory_xact_lock(
        hashtextextended('promote_push_direct_submission:' || this_assignment_id::text || ':' || v_submitter, 0)
    );

    IF this_group_id IS NOT NULL THEN
        v_counter_group_id := this_group_id;
        v_counter_profile_id := '00000000-0000-0000-0000-000000000000'::uuid;
    ELSE
        v_counter_group_id := 0;
        v_counter_profile_id := this_profile_id;
    END IF;
    INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (this_assignment_id, v_counter_group_id, v_counter_profile_id, 1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1
    FROM public.submission_ordinal_counters
    WHERE assignment_id = this_assignment_id
      AND assignment_group_id = v_counter_group_id
      AND profile_id = v_counter_profile_id
    FOR UPDATE;

    -- Serialize all finalize attempts for this assignment + group/profile tuple.
    PERFORM public.acquire_assignment_due_date_exception_lock(this_assignment_id, this_profile_id, this_group_id);

    -- Get the self review setting
    SELECT * INTO this_self_review_setting
    FROM public.assignment_self_review_settings
    WHERE id = this_assignment.self_review_setting_id;

    -- If self reviews are not enabled for this assignment, abort
    IF this_self_review_setting.enabled IS NOT TRUE THEN
        RETURN json_build_object('success', false, 'error', 'Self reviews not enabled for this assignment');
    END IF;

    IF this_self_review_setting.allow_early IS NOT TRUE THEN
        RETURN json_build_object('success', false, 'error', 'Early self-review finalization is not enabled for this assignment');
    END IF;

    IF public._active_early_finalization_at(
        this_assignment_id,
        CASE WHEN this_group_id IS NULL THEN this_profile_id END,
        this_group_id
    ) IS NOT NULL THEN
        RETURN json_build_object('success', false, 'error', 'Submission already finalized');
    END IF;

    -- Get the FINAL due date including all existing extensions (late tokens, instructor grants, etc.)
    effective_due_date := public.calculate_final_due_date(this_assignment_id, this_profile_id, this_group_id);

    -- Reject if the student is at or past their actual deadline
    IF utc_now >= effective_due_date THEN
        RETURN json_build_object('success', false, 'error', 'Cannot finalize early after the due date has passed');
    END IF;

    total_minutes_to_subtract := CEIL(EXTRACT(EPOCH FROM (effective_due_date - utc_now)) / 60.0)::integer;
    IF total_minutes_to_subtract <= 0 THEN
        RETURN json_build_object('success', false, 'error', 'Cannot finalize early after the due date has passed');
    END IF;
    hours_to_subtract := -(total_minutes_to_subtract / 60);
    minutes_to_subtract := -(total_minutes_to_subtract % 60);

    -- The active submission: the group's for a group member, else the student's individual one.
    SELECT id, submitted_via
    INTO this_active_submission_id, this_active_submitted_via
    FROM public.submissions
    WHERE assignment_id = this_assignment_id
      AND is_active = true
      AND (
          (this_group_id IS NOT NULL AND assignment_group_id = this_group_id)
          OR (this_group_id IS NULL AND profile_id = this_profile_id AND assignment_group_id IS NULL)
      )
    LIMIT 1;

    -- If active submission does not exist, abort
    IF this_active_submission_id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'No active submission found');
    END IF;

    -- The self-review is about the active submission, so it must be ready for review by the rule
    -- the self-review cron and review assignments use (#1544). A two-phase upload
    -- (create_no_repo_submission, then attach_no_repo_submission_files) is active before its files
    -- are registered.
    this_unready_reason := public._submission_review_unready_reason(this_active_submission_id);
    IF this_unready_reason IN ('ingestion_pending', 'replacement_syncing') THEN
        RETURN json_build_object(
            'success', false,
            'error', 'A submission is still syncing. Please wait for synchronization to finish before finalizing early.'
        );
    ELSIF this_unready_reason = 'no_files' AND this_active_submitted_via = 'upload' THEN
        RETURN json_build_object(
            'success', false,
            'error', 'Your upload submission has no files attached yet. Please finish uploading before finalizing early.'
        );
    ELSIF this_unready_reason IS NOT NULL THEN
        RETURN json_build_object(
            'success', false,
            'error', 'Your active submission is not ready for review yet, so it cannot be finalized early.'
        );
    END IF;

    -- The shared self-review is checked whatever this member's own review assignment says: a
    -- teammate may have completed it before an instructor reopened the group.
    SELECT sr.id, sr.completed_at
    INTO existing_submission_review_id, existing_sr_completed_at
    FROM public.submission_reviews sr
    WHERE sr.submission_id = this_active_submission_id
      AND sr.rubric_id = this_assignment.self_review_rubric_id
    ORDER BY sr.id ASC
    LIMIT 1
    FOR UPDATE;

    IF existing_sr_completed_at IS NOT NULL THEN
        RETURN json_build_object('success', false, 'error', 'Self review already completed');
    END IF;

    -- Scoped to the active submission and the self-review rubric, so an unrelated review task
    -- (a peer review, say) does not count. Into variables of its own: SELECT ... INTO with no row
    -- sets every target to NULL, which would forget the submission review found above and make
    -- the insert below collide with it on (submission_id, rubric_id).
    SELECT ra.id, ra.submission_review_id
    INTO existing_review_assignment_id, existing_ra_submission_review_id
    FROM public.review_assignments ra
    WHERE ra.assignment_id = this_assignment.id
      AND ra.assignee_profile_id = this_profile_id
      AND ra.submission_id = this_active_submission_id
      AND ra.rubric_id = this_assignment.self_review_rubric_id
    LIMIT 1;
    existing_submission_review_id := COALESCE(existing_submission_review_id, existing_ra_submission_review_id);

    IF existing_review_assignment_id IS NOT NULL THEN
        SELECT ra.completed_at
        INTO existing_ra_completed_at
        FROM public.review_assignments ra
        WHERE ra.id = existing_review_assignment_id
        FOR UPDATE;

        IF NOT FOUND THEN
            existing_review_assignment_id := NULL;
        ELSIF existing_ra_completed_at IS NOT NULL THEN
            RETURN json_build_object('success', false, 'error', 'Self review already completed');
        END IF;
        -- An incomplete self-review assignment here was left by a reopen (or by a later due date):
        -- it is reused below.
    END IF;

    -- Insert the negative due date exception only after validation checks pass. It is the only
    -- insert allowed to set is_early_finalization (section 1's guard reads this setting); the
    -- setting is cleared again right after, and an error rolls it back with the insert.
    PERFORM set_config('pawtograder.finalizing_submission_early', 'on', true);
    IF this_group_id IS NOT NULL THEN
        INSERT INTO public.assignment_due_date_exceptions (
            class_id, assignment_id, assignment_group_id, creator_id, hours, minutes, tokens_consumed,
            is_early_finalization
        ) VALUES (
            this_assignment.class_id, this_assignment_id, this_group_id, this_profile_id,
            hours_to_subtract, minutes_to_subtract, 0, true
        );
    ELSE
        INSERT INTO public.assignment_due_date_exceptions (
            class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed,
            is_early_finalization
        ) VALUES (
            this_assignment.class_id, this_assignment_id, this_profile_id, this_profile_id,
            hours_to_subtract, minutes_to_subtract, 0, true
        );
    END IF;
    PERFORM set_config('pawtograder.finalizing_submission_early', '', true);

    -- When release_at is set, keep the rubric hidden until release_at by setting release_date, and
    -- make the review due when check_assignment_deadlines_passed would: release_at + offset + the
    -- student's and the group's non-negative exceptions (the finalization just written is
    -- negative, so it is not among them). Otherwise it is due offset hours from now.
    IF this_self_review_setting.release_at IS NOT NULL THEN
        new_self_review_due := this_self_review_setting.release_at
            + (INTERVAL '1 hour' * COALESCE(this_self_review_setting.deadline_offset, 0))
            + (
                SELECT COALESCE(SUM(make_interval(hours => e.hours, mins => e.minutes)), INTERVAL '0')
                FROM public.assignment_due_date_exceptions e
                WHERE e.assignment_id = this_assignment_id
                  AND (e.student_id = this_profile_id OR e.assignment_group_id = this_group_id)
                  AND e.hours >= 0
                  AND e.minutes >= 0
            );
    ELSE
        new_self_review_due := utc_now + (INTERVAL '1 hour' * COALESCE(this_self_review_setting.deadline_offset, 0));
    END IF;

    IF existing_review_assignment_id IS NOT NULL THEN
        -- Never shortened. release_date only when the row has none and release_at is still ahead
        -- (the cron creates release_at rows without one, once release_at has passed), and then
        -- exactly release_at: the syncs match release_date NULL or release_at (section 15).
        UPDATE public.review_assignments
        SET due_date = GREATEST(due_date, new_self_review_due),
            release_date = CASE
                WHEN release_date IS NULL AND this_self_review_setting.release_at > now()
                    THEN this_self_review_setting.release_at
                ELSE release_date
            END
        WHERE id = existing_review_assignment_id
          AND completed_at IS NULL;

        RETURN json_build_object('success', true, 'message', 'Submission finalized and self review updated');
    END IF;

    -- Create or get existing submission review
    IF existing_submission_review_id IS NULL THEN
        INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
        VALUES (0, false, 0, this_assignment.class_id, this_active_submission_id, 'Self Review', this_assignment.self_review_rubric_id)
        RETURNING id INTO existing_submission_review_id;
    END IF;

    INSERT INTO public.review_assignments (
        due_date,
        release_date,
        assignee_profile_id,
        submission_id,
        submission_review_id,
        assignment_id,
        rubric_id,
        class_id
    ) VALUES (
        new_self_review_due,
        this_self_review_setting.release_at,
        this_profile_id,
        this_active_submission_id,
        existing_submission_review_id,
        this_assignment.id,
        this_assignment.self_review_rubric_id,
        this_assignment.class_id
    );

    RETURN json_build_object('success', true, 'message', 'Submission finalized and self review assigned');
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_submission_early(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalize_submission_early(bigint, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 8. submission_set_active
--    Newest body: 20261226110000 §6 (#1544, from #815's 20261223200000 §8c). #1544's refusals are
--    kept as it wrote them: a row still ingesting, an upload without files, a refused push, and an
--    individual row of a student now in a group; and a manual choice still cancels every sibling's
--    deferred activation. Changes:
--      * NOT-GRADED and staged-preview rows return before any lock (review M2: a staged preview
--        must never be locked after the counter, because apply_deadline_regrade locks it first),
--        and so do #1544's refusals, which read the same unlocked row;
--      * the promote lock is taken before the counter (lock order in the header);
--      * a non-staff caller also takes the exception keys and is refused while an early
--        finalization is in force, and the deadline check runs under those locks (#1544 ran it
--        unlocked, before the NOT-GRADED check).
--    The staff check, the deactivation statements and the grants are #815's.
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
-- 9. Push-direct submissions refuse a finalized submitter
-- ---------------------------------------------------------------------------------------------
-- Inserts a push-direct submission row (what PushDirectSubmission inserted directly before), under
-- the promote lock, the counter and the exception keys, so it cannot land between a
-- finalize_submission_early check and its insert. Returns NULL, inserting nothing, when the
-- submitter has an early finalization in force, unless the row is NOT-GRADED or a staff push
-- (p_bypass_early_finalization). New.
CREATE OR REPLACE FUNCTION public.create_push_direct_submission_row(
  p_assignment_id bigint,
  p_class_id bigint,
  p_repository text,
  p_repository_id bigint,
  p_sha text,
  p_profile_id uuid DEFAULT NULL,
  p_assignment_group_id bigint DEFAULT NULL,
  p_is_not_graded boolean DEFAULT false,
  p_bypass_early_finalization boolean DEFAULT false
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
BEGIN
  v_submitter := COALESCE('g' || p_assignment_group_id::text, 'p' || p_profile_id::text);
  IF v_submitter IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('promote_push_direct_submission:' || p_assignment_id::text || ':' || v_submitter, 0)
    );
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
  INSERT INTO public.submissions (
    profile_id, assignment_group_id, assignment_id, repository, repository_id, sha,
    run_number, run_attempt, class_id, submitted_via, is_not_graded, ingestion_pending
  ) VALUES (
    p_profile_id, p_assignment_group_id, p_assignment_id, p_repository, p_repository_id, p_sha,
    0, 0, p_class_id, 'git', COALESCE(p_is_not_graded, false), true
  )
  RETURNING id INTO v_submission_id;

  RETURN v_submission_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_push_direct_submission_row(bigint, bigint, text, bigint, text, uuid, bigint, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_push_direct_submission_row(bigint, bigint, text, bigint, text, uuid, bigint, boolean, boolean) TO service_role;

-- promote_push_direct_submission: newest body 20261223200000 (#815), which refuses a staged
-- preview and does not count one as a newer delivery. New parameter p_bypass_early_finalization;
-- without it a submitter with an early finalization in force gets 'finalized_early', checked under
-- the exception keys (taken after the promote lock, before the row lock). The only caller,
-- PushDirectSubmission.ts, passes named arguments; the 3-argument overload is dropped so no call
-- can resolve to an unguarded one.
DROP FUNCTION IF EXISTS public.promote_push_direct_submission(bigint, bigint, bigint);
CREATE FUNCTION public.promote_push_direct_submission(
  p_submission_id bigint,
  p_newer_than_submission_id bigint,
  p_expected_promotion_version bigint,
  p_bypass_early_finalization boolean DEFAULT false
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

REVOKE ALL ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint, boolean) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 10. Regrade candidate search uses the same deadline
--     _deadline_regrade_enumerate: newest body 20261224170000 §5 (#1537, which kept #815's
--     window logic and added the groups-only filters). Only the per-repository window changes.
--     #815 summed "the profile's own plus the group's" exceptions for one member, so a teammate's
--     individual extension moved the group's deadline (under the group rule) without opening a
--     window. Now the window is (old, new] with
--       new = the deadline under the current schedule with every exception,
--       old = the deadline under the old schedule without this save's exceptions,
--     both from _final_due_date, and widened to a superseded review's window as before. This one
--     formula covers a class-wide move, a newly granted exception for the student, the group, or a
--     group member, and lab-scheduled assignments. A submitter with an early finalization in force
--     before and after the save gets an empty window.
-- ---------------------------------------------------------------------------------------------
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
  v_group_config public.assignment_group_mode;
  v_earliest record;
  v_old_due_date timestamptz;
  v_old_minutes integer;
  v_creator uuid;
  v_batch_id bigint;
  v_superseded bigint[];
  v_count integer;
begin
  select due_date, group_config into v_new_due_date, v_group_config
  from public.assignments where id = p_assignment_id;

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
  -- A group's deadline is its members' latest; the profile only stands in when
  -- no member is active. apply_deadline_regrade re-checks the deadline with the
  -- same member (6c).
  cross join lateral (
    select case when r.assignment_group_id is not null
      then public._deadline_regrade_group_member(r.assignment_group_id) end as profile_id
  ) member
  cross join lateral (
    select public._final_due_date(
      p_assignment_id, coalesce(r.profile_id, member.profile_id), r.assignment_group_id
    ) as new_eff,
    public._final_due_date(
      p_assignment_id, coalesce(r.profile_id, member.profile_id), r.assignment_group_id,
      v_old_due_date, v_old_minutes, coalesce(p_exception_ids, '{}'::bigint[])
    ) as old_eff
  ) eff
  cross join lateral (
    select min(p.window_start) as window_start
    from public.deadline_regrade_candidates p
    where p.batch_id = any(coalesce(v_superseded, '{}'::bigint[]))
      and p.repository_id = r.id
  ) prev
  cross join lateral (
    -- least() skips NULLs, so a superseded review's window only widens it.
    select eff.new_eff as new_eff,
           least(eff.old_eff, prev.window_start) as old_eff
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
    -- #1195: a groups-only assignment grades only group repositories. Every entry
    -- point rejects a student's submission from a personal one, grouped or not, so
    -- Promote must not make one active either. Staff test repositories are already
    -- out: the enrollment check above wants a student.
    and not (r.assignment_group_id is null and v_group_config = 'groups')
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
$$
;

revoke all on function public._deadline_regrade_enumerate(bigint, bigint, timestamptz, integer, bigint[])
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 11. A lab schedule change wakes deferred auto-assignment (review M1)
-- ---------------------------------------------------------------------------------------------
-- A lab section's end time or time zone (#1529), or its meetings, move the deadlines of
-- lab-scheduled assignments in the class, so a deferred next_check_at computed from the old
-- deadline is cleared and the next sweep recomputes it, as #1530 does when an exception changes.
-- Policy rows are locked in assignment_id order (review L12), and only rows with something to
-- clear are touched, so a schedule rebuild that rewrites every meeting updates each policy once.
-- New; 46dbee8f's version also moved review due dates and self-reviews, which belong to the
-- self-review due-date sync work.
CREATE OR REPLACE FUNCTION public._invalidate_auto_assign_next_check_on_lab_schedule()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_class_id bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_class_id := OLD.class_id;
  ELSE
    v_class_id := NEW.class_id;
  END IF;

  PERFORM 1
  FROM public.assignment_grading_policies gp
  JOIN public.assignments a ON a.id = gp.assignment_id
  WHERE gp.class_id = v_class_id
    AND gp.enabled
    AND gp.next_check_at IS NOT NULL
    AND a.minutes_due_after_lab IS NOT NULL
  ORDER BY gp.assignment_id
  FOR UPDATE OF gp;

  UPDATE public.assignment_grading_policies gp
  SET next_check_at = NULL,
      updated_at = now()
  FROM public.assignments a
  WHERE a.id = gp.assignment_id
    AND gp.class_id = v_class_id
    AND gp.enabled
    AND gp.next_check_at IS NOT NULL
    AND a.minutes_due_after_lab IS NOT NULL;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public._invalidate_auto_assign_next_check_on_lab_schedule() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_invalidate_auto_assign_next_check_on_lab_section
AFTER UPDATE OF end_time, time_zone ON public.lab_sections
FOR EACH ROW
WHEN (NEW.end_time IS DISTINCT FROM OLD.end_time OR NEW.time_zone IS DISTINCT FROM OLD.time_zone)
EXECUTE FUNCTION public._invalidate_auto_assign_next_check_on_lab_schedule();

CREATE TRIGGER trg_invalidate_auto_assign_next_check_on_lab_meeting
AFTER INSERT OR UPDATE OF meeting_date, cancelled, lab_section_id OR DELETE ON public.lab_section_meetings
FOR EACH ROW
EXECUTE FUNCTION public._invalidate_auto_assign_next_check_on_lab_schedule();

-- ---------------------------------------------------------------------------------------------
-- 12. A student's own extension is whole hours
-- ---------------------------------------------------------------------------------------------
-- The INSERT policy from 20261207120300 (#1411) passes only `hours` to
-- authorize_to_create_own_due_date_extension, which prices the extension in tokens. `minutes` was
-- never checked, so a student could add any number of minutes for one token, or write a negative
-- `minutes` (which, before is_early_finalization, read as an early finalization that bypassed
-- allow_early). The app's late-token
-- button writes whole hours with minutes left at 0. Same policy otherwise; ALTER POLICY keeps its
-- name and roles.
ALTER POLICY "Extension granters and students using late tokens can add" ON public.assignment_due_date_exceptions
  WITH CHECK (
    (
      assignment_group_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.assignment_groups ag
        WHERE ag.id = assignment_due_date_exceptions.assignment_group_id
          AND ag.class_id = assignment_due_date_exceptions.class_id
          AND ag.assignment_id = assignment_due_date_exceptions.assignment_id
      )
    )
    AND (
      (
        class_id IN (SELECT public.user_class_ids_with_capability('grant_extensions'))
        AND EXISTS (
          SELECT 1 FROM public.user_privileges up
          WHERE up.user_id = auth.uid()
            AND up.class_id = assignment_due_date_exceptions.class_id
            AND (up.public_profile_id = assignment_due_date_exceptions.creator_id
                 OR up.private_profile_id = assignment_due_date_exceptions.creator_id)
        )
        AND EXISTS (
          SELECT 1 FROM public.assignments a
          WHERE a.id = assignment_due_date_exceptions.assignment_id
            AND a.class_id = assignment_due_date_exceptions.class_id
        )
        AND (
          student_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.profiles p
            WHERE p.id = assignment_due_date_exceptions.student_id
              AND p.class_id = assignment_due_date_exceptions.class_id
          )
        )
      )
      OR (
        (assignment_group_id IS NULL OR student_id IS NULL)
        AND minutes = 0
        AND public.authorize_to_create_own_due_date_extension(
          student_id, assignment_group_id, assignment_id, class_id, creator_id, hours, tokens_consumed
        )
      )
    )
  );

-- ---------------------------------------------------------------------------------------------
-- 13. Every submission path refuses a finalized submitter
-- ---------------------------------------------------------------------------------------------
-- Owner decisions: a GitHub Actions run, an upload and a pull-request version that arrive after the
-- student (or group) finalized early are refused, as push-direct already is (section 9), even when
-- the push was made before they finalized; the submission they finalized stays theirs. Who is
-- exempt follows push-direct, where staff pushing to their own repository and NOT-GRADED pushes
-- are: each path keeps the exemptions it already makes on staff grounds, plus NOT-GRADED rows and
-- staged regrade previews, which never become active on their own. Students are never exempt.
--   * Actions runs (create_submission_with_ingestion_lease): staff-triggered runs, NOT-GRADED runs
--     and staged regrade previews are exempt.
--   * An ingestion that completes after the finalization (complete_submission_ingestion_lease,
--     also reached through clear_stale_ingestion_pending) finishes, but its row is not activated
--     unless staff triggered it.
--   * Pull requests (ingest_pr_submission, called by the webhook and by pr-link-confirm): no
--     exemption. Only a student's own profile or their group can hold a finalization
--     (finalize_submission_early requires the student role), so staff-owned links never match.
--   * Uploads: create_no_repo_submission (students only) is refused; attach_no_repo_submission_files
--     is refused for the owner and group members, and staff attaching on a student's behalf are
--     exempt. create_submission_for_student (staff) is unchanged.
-- Each check runs under a lock finalize_submission_early holds while it writes the finalization
-- (the submitter's promote_push_direct_submission lock, or the counter row after it), so a
-- submission and a finalization cannot cross. A refusal raises with DETAIL 'finalized_early', which
-- the edge functions map to the student-facing message.

-- create_submission_with_ingestion_lease: newest body 20261226110000 §4 (#1544). Checked after
-- the insert, so the insert hook has already taken the submitter's counter row and decided
-- whether the run is a staged regrade preview; the raise rolls the row back.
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

REVOKE ALL ON FUNCTION public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_submission_with_ingestion_lease(bigint, bigint, text, bigint, text, bigint, bigint, uuid, uuid, bigint, bigint, boolean, boolean, boolean, integer) TO service_role;

-- complete_submission_ingestion_lease: newest body 20261226110000 §4 (#1544). A row that may
-- activate is checked under the promote lock and counter it already takes; with an early
-- finalization in force it completes without becoming active (unless staff triggered it), and
-- its deferred activation is cleared as usual.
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
  SELECT s.assignment_id, s.profile_id, s.assignment_group_id, s.is_not_graded, s.is_staged,
         s.staff_triggered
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

-- ingest_pr_submission: newest body 20261226110000 §5 (#1544, from #1537). A new version for a
-- submitter with an early finalization in force is refused under the counter row lock, which
-- finalize_submission_early holds while it writes the finalization. A redelivery of a version that
-- already exists still returns it.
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

  -- The submitter finalized early: the submission they finalized stays theirs.
  if public._active_early_finalization_at(
       p_assignment_id,
       case when p_assignment_group_id is null then p_profile_id end,
       p_assignment_group_id
     ) is not null then
    raise exception 'Submission already finalized'
      using errcode = 'P0001',
            detail = 'finalized_early',
            hint = 'The student or group finalized early; an instructor reopens them with an extension.';
  end if;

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

-- create_no_repo_submission: newest body 20261224170000 §3 (#1537; grants 20261015120000). A
-- student with an early finalization in force (for a group member, the group's) is refused, under
-- the submitter's promote lock, which finalize_submission_early holds while it writes the
-- finalization. The lock comes before create_no_repo_submission_internal's own advisory lock and
-- the counter its insert takes, the order the header gives.
create or replace function public.create_no_repo_submission(
  p_assignment_id bigint,
  p_files jsonb  -- array of { name, storage_key, file_size, mime_type }
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_repo_mode public.assignment_repo_mode;
  v_assignment_type public.assignment_type;
  v_group_config public.assignment_group_mode;
  v_release timestamptz;
  v_profile_id uuid;
  v_assignment_group_id bigint;
  v_submission_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  select a.class_id, a.repo_mode, a.assignment_type, a.group_config, a.release_date
    into v_class_id, v_repo_mode, v_assignment_type, v_group_config, v_release
    from public.assignments a
   where a.id = p_assignment_id;

  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  if v_repo_mode <> 'none' then
    -- 'no_submission' deliberately falls through to this branch: students
    -- cannot upload anything for that mode, instructors call
    -- create_manual_submission instead.
    raise exception 'Assignment % does not accept student uploads (repo_mode=%)', p_assignment_id, v_repo_mode;
  end if;
  -- #1459: exams, quizzes and surveys are repo_mode 'none' too, but their submission comes from
  -- somewhere else (the staff-created scan, quiz_submit, survey completion). An upload here would
  -- become the active submission and push the graded one aside.
  if v_assignment_type <> 'code' then
    raise exception 'Assignment % is a % and does not accept student uploads', p_assignment_id, v_assignment_type
      using errcode = '42501';
  end if;

  -- Must be an active student in this class.
  if not exists (
    select 1 from public.user_roles ur
    where ur.user_id = v_user_id
      and ur.class_id = v_class_id
      and ur.role = 'student'
      and ur.disabled = false
  ) then
    raise exception 'User is not an active student in class %', v_class_id;
  end if;

  if v_release is null or v_release > now() then
    raise exception 'Assignment % is not yet released', p_assignment_id;
  end if;

  -- Resolve profile / group.
  select ur.private_profile_id into v_profile_id
    from public.user_roles ur
   where ur.user_id = v_user_id and ur.class_id = v_class_id and ur.role = 'student' and ur.disabled = false
   limit 1;

  select agm.assignment_group_id into v_assignment_group_id
    from public.assignment_groups_members agm
    join public.assignment_groups ag on ag.id = agm.assignment_group_id
   where ag.assignment_id = p_assignment_id and agm.profile_id = v_profile_id
   limit 1;

  -- #1195: Groups-only assignments require the student to belong to a group to submit.
  if v_group_config = 'groups' and v_assignment_group_id is null then
    raise exception 'This assignment requires group submissions. You must be in a group to submit.'
      using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(
      'promote_push_direct_submission:' || p_assignment_id::text || ':'
        || coalesce('g' || v_assignment_group_id::text, 'p' || v_profile_id::text),
      0
    )
  );
  if public._active_early_finalization_at(
       p_assignment_id,
       case when v_assignment_group_id is null then v_profile_id end,
       v_assignment_group_id
     ) is not null then
    raise exception 'Submission already finalized'
      using errcode = 'P0001',
            detail = 'finalized_early',
            hint = 'You finalized early; an instructor reopens your submission with an extension.';
  end if;

  -- Files are registered in a second phase (attach_no_repo_submission_files)
  -- once the submission id exists, so their storage keys can be scoped to the
  -- submission and satisfy the submission-files read RLS. Reject inline files
  -- here so a caller can't persist keys that would never be readable.
  if p_files is not null and jsonb_array_length(p_files) > 0 then
    raise exception 'Pass files to attach_no_repo_submission_files after creating the submission, not to create_no_repo_submission'
      using errcode = '22023';
  end if;

  -- Create the empty active 'upload' submission (deactivating any prior active
  -- one for this scope) via the shared internal helper, so the staff
  -- "create on behalf of a student" RPC produces identical rows.
  v_submission_id := public.create_no_repo_submission_internal(p_assignment_id, v_profile_id, v_assignment_group_id);

  return v_submission_id;
end;
$$;

revoke all on function public.create_no_repo_submission(bigint, jsonb) from public, anon;
grant execute on function public.create_no_repo_submission(bigint, jsonb) to authenticated, service_role;

-- attach_no_repo_submission_files: newest body 20260530120200 (B1); grants 20261015120000. The
-- owner or a group member cannot add files once the submitter finalized early: the files are the
-- finalized submission's. Staff attaching on a student's behalf are exempt. Checked under the
-- submitter's promote lock, as create_no_repo_submission does.
create or replace function public.attach_no_repo_submission_files(
  p_submission_id bigint,
  p_files jsonb  -- array of { name, storage_key, file_size, mime_type }
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_profile_id uuid;
  v_assignment_group_id bigint;
  v_submitted_via text;
  v_is_active boolean;
  v_expected_prefix text;
  v_file jsonb;
  v_storage_key text;
  v_is_binary boolean;
  v_assignment_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  select s.class_id, s.profile_id, s.assignment_group_id, s.submitted_via, s.is_active, s.assignment_id
    into v_class_id, v_profile_id, v_assignment_group_id, v_submitted_via, v_is_active, v_assignment_id
    from public.submissions s
   where s.id = p_submission_id;

  if v_class_id is null then
    raise exception 'Submission % not found', p_submission_id;
  end if;
  -- The submission owner / group members can attach their own uploads;
  -- instructors and graders can attach when submitting on behalf of a student.
  -- Inline user_privileges check (was authorize_for_submission OR
  -- authorizeforclassgrader): admin anywhere, staff in the class, the direct
  -- profile owner, or a member of the owning assignment group. Uses the
  -- submission columns already loaded above (v_profile_id, v_assignment_group_id).
  if not exists (
    select 1 from public.user_privileges up
    where up.user_id = v_user_id
      and (
        up.role = 'admin'
        or (up.class_id = v_class_id and up.role in ('instructor', 'grader'))
        or up.private_profile_id = v_profile_id
        or (
          v_assignment_group_id is not null
          and exists (
            select 1 from public.assignment_groups_members mem
            where mem.assignment_group_id = v_assignment_group_id
              and mem.profile_id = up.private_profile_id
          )
        )
      )
  ) then
    raise exception 'Access denied for submission %', p_submission_id using errcode = '42501';
  end if;
  if v_submitted_via is distinct from 'upload' then
    raise exception 'Submission % is not an upload submission', p_submission_id;
  end if;
  if not v_is_active then
    raise exception 'Submission % is not active', p_submission_id;
  end if;

  if (v_assignment_group_id is not null or v_profile_id is not null)
     and not exists (
       select 1 from public.user_privileges up
       where up.user_id = v_user_id
         and (up.role = 'admin' or (up.class_id = v_class_id and up.role in ('instructor', 'grader')))
     ) then
    perform pg_advisory_xact_lock(
      hashtextextended(
        'promote_push_direct_submission:' || v_assignment_id::text || ':'
          || coalesce('g' || v_assignment_group_id::text, 'p' || v_profile_id::text),
        0
      )
    );
    if public._active_early_finalization_at(
         v_assignment_id,
         case when v_assignment_group_id is null then v_profile_id end,
         v_assignment_group_id
       ) is not null then
      raise exception 'Submission already finalized'
        using errcode = 'P0001',
              detail = 'finalized_early',
              hint = 'You finalized early; an instructor reopens your submission with an extension.';
    end if;
  end if;

  v_expected_prefix := format(
    'classes/%s/profiles/%s/submissions/%s/files/',
    v_class_id,
    coalesce(v_assignment_group_id::text, v_profile_id::text),
    p_submission_id
  );

  if p_files is not null and jsonb_array_length(p_files) > 0 then
    for v_file in select * from jsonb_array_elements(p_files) loop
      v_storage_key := v_file->>'storage_key';
      -- Text files (e.g. markdown, source) are stored inline in `contents` with
      -- is_binary=false, exactly like git-pushed text files, so the existing
      -- file viewer renders them (markdown source + preview). Binary files keep
      -- their bytes in storage and must reference a key under this submission.
      -- A binary file always carries a storage_key and an inline file never
      -- does, so infer from that when the explicit is_binary flag is absent.
      v_is_binary := coalesce((v_file->>'is_binary')::boolean, v_storage_key is not null);
      if v_is_binary then
        if v_storage_key is null
           or left(v_storage_key, length(v_expected_prefix)) <> v_expected_prefix then
          raise exception 'storage_key % is outside this submission''s scope (expected prefix %)',
            coalesce(v_storage_key, '(null)'), v_expected_prefix
            using errcode = '42501';
        end if;
      else
        v_storage_key := null;  -- inline text has no storage object
        -- Cap inline text so a direct RPC caller can't bloat the row store
        -- (the browser already only inlines files under ~1 MB).
        if char_length(coalesce(v_file->>'contents', '')) > 5 * 1024 * 1024 then
          raise exception 'Inline file % is too large (max 5 MB); upload larger files as binary', v_file->>'name'
            using errcode = '22001';
        end if;
      end if;
      insert into public.submission_files(
        class_id, submission_id, profile_id, assignment_group_id,
        name, contents, is_binary, file_size, mime_type, storage_key
      ) values (
        v_class_id,
        p_submission_id,
        v_profile_id,
        v_assignment_group_id,
        v_file->>'name',
        case when v_is_binary then null else v_file->>'contents' end,
        v_is_binary,
        coalesce((v_file->>'file_size')::bigint, 0),
        v_file->>'mime_type',
        v_storage_key
      );
    end loop;
  end if;
end;
$$;

revoke all on function public.attach_no_repo_submission_files(bigint, jsonb) from public, anon;
grant execute on function public.attach_no_repo_submission_files(bigint, jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 14. Auto-assignment reads the early-finalization flag
--     _auto_assign_reviews_for_assignment: newest body 20261226110000 §7 (#1544, from #1530's
--     20261225110000). Only the "finalized early" test changes: it was "any negative exception of
--     the submitter (for a group, of the group or any member)", so a staff-shortened deadline or a
--     finalization an instructor had since reopened skipped the late-token wait. It is now an early
--     finalization in force (_active_early_finalization_at; for a group, the group's own).
--     The inline effective due date above it is #1530's and unchanged (see the PR's Open list).
--     _select_grading_automation_cron_assignments is not redefined: its "any negative exception"
--     test asks whether a deadline can fall before the assignment's due date, which a
--     staff-shortened deadline does too, and every flagged row is negative, so it stays right.
-- ---------------------------------------------------------------------------------------------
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
    -- an early finalization is in force: their pushes are refused) so a late push does
    -- not move an in-progress review and wipe completed grader work.
    v_auto_assign_ready_at := v_effective_due;
    IF COALESCE(v_assignment.require_tokens_before_due_date, true) = false
       AND COALESCE(v_assignment.max_late_tokens, 0) > 0
       AND v_class_late_tokens > 0 THEN
      IF v_sub.assignment_group_id IS NOT NULL THEN
        v_finalized_early :=
          public._active_early_finalization_at(v_assignment.id, NULL, v_sub.assignment_group_id) IS NOT NULL;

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
        v_finalized_early :=
          public._active_early_finalization_at(v_assignment.id, v_sub.profile_id, NULL) IS NOT NULL;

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

-- ---------------------------------------------------------------------------------------------
-- 15. Self-review due dates (#1546 hand-offs)
-- ---------------------------------------------------------------------------------------------
-- The bodies are 20261226130000's (#1546), which this migration sorts after.
--   * _sync_group_self_review_due_dates, _sync_individual_self_review_due_dates: with an explicit
--     release_at, a self-review whose release_date is release_at is synced too, not only one
--     without a release_date. finalize_submission_early creates its self-review with
--     release_date = release_at (to keep the rubric hidden until then), so an extension granted
--     after it never moved it (#1546 review D-L3). The target is unchanged: release_at + offset +
--     the student's and group's non-negative exceptions, which finalize now uses too (section 7).
--     Without release_at only rows without a release_date are synced, as before.
--   * shift_self_review_assignments_on_assignment_due_date_change: the exact shift the owner
--     chose, replacing #1546's per-lab-section base_shift (see the comment there).
--   * check_assignment_deadlines_passed: the readiness filter is #1544's
--     _submission_review_unready_reason, the rule bulk assignment, the review-assignment trigger
--     and finalize_submission_early use, so the cron also waits while a newer submission is still
--     syncing to replace the active one. _self_review_readiness_baseline stays: it is not a filter
--     but the start of the self-review window (when the files of an on-time push landed late).
-- extend_review_assignments_on_due_date_exception (#1546) is not redefined. Its tests on a negative
-- exception are deadline arithmetic, not "finalized": inserting any negative exception only
-- shortens a deadline and the syncs never shorten, and deleting one (a finalization or a staff
-- shortening) can only lengthen it, so both cases are right as written. is_early_finalization never
-- changes after insert (section 1), so no sync is needed on it.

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
      -- finalize_submission_early stamps release_at as release_date (section 7).
      AND (ra2.release_date IS NULL OR (v_release_at IS NOT NULL AND ra2.release_date = v_release_at))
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
  'Moves each current group member''s incomplete self-review (no release_date, or with release_at set a release_date equal to it) to the due date the cron creates it with, when that is later: release_at + deadline_offset + the member''s and the group''s non-negative exceptions when the settings have a release_at, otherwise the readiness baseline on calculate_final_due_date(assignment, member, group) + deadline_offset. Never shortens a due date.';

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
      -- finalize_submission_early stamps release_at as release_date (section 7).
      AND (ra2.release_date IS NULL OR (v_release_at IS NOT NULL AND ra2.release_date = v_release_at))
  ) t
  WHERE ra.id = t.id
    AND ra.due_date < t.target_due;
END;
$$;

COMMENT ON FUNCTION public._sync_individual_self_review_due_dates(bigint, uuid) IS
  'Moves a student''s incomplete self-review (no release_date, or with release_at set a release_date equal to it) to the due date the cron creates it with, when that is later: release_at + deadline_offset + the student''s non-negative exceptions when the settings have a release_at, otherwise the readiness baseline on calculate_final_due_date(assignment, student) + deadline_offset. For a student in a group, resyncs the group instead. Never shortens a due date.';

REVOKE ALL ON FUNCTION public._sync_individual_self_review_due_dates(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._sync_individual_self_review_due_dates(bigint, uuid) TO service_role;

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

    -- For each incomplete self-review, the exact shift (owner decision):
    --   delta = B(new final) - B(old final), B = _self_review_readiness_baseline(submission, .),
    --   new final = _final_due_date(NEW.id, assignee, group),
    --   old final = the same under the old schedule (OLD.due_date, OLD.minutes_due_after_lab).
    -- The final deadline is the group's for a group member (the latest of its members' lab
    -- deadlines, so members in different lab sections move together). While an early
    -- finalization is in force it is the finalization's moment under both schedules, so a student
    -- who finalized early does not move, whether the due date moves later or earlier. Exceptions
    -- are the same on both sides. A manual due date is shifted, not reset, so a hand-set offset is kept.
    -- _final_due_date is unchecked (it never raises 42501), so no _due_date_lookup_allowed guard.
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
            ) AS group_id
        FROM public.review_assignments ra2
        JOIN public.rubrics r ON r.id = ra2.rubric_id
        LEFT JOIN public.submissions s ON s.id = ra2.submission_id
        WHERE ra2.assignment_id = NEW.id
          AND (ra2.rubric_id = NEW.self_review_rubric_id OR r.review_round = 'self-review')
          AND ra2.completed_at IS NULL
          AND ra2.release_date IS NULL
    ),
    -- One pair of _final_due_date calls per (assignee, group), not per self-review.
    finals AS MATERIALIZED (
        SELECT
            p.assignee_profile_id,
            p.group_id,
            public._final_due_date(NEW.id, p.assignee_profile_id, p.group_id) AS new_final,
            public._final_due_date(
                NEW.id, p.assignee_profile_id, p.group_id,
                p_base_due_date => OLD.due_date,
                p_base_minutes_due_after_lab => OLD.minutes_due_after_lab
            ) AS old_final
        FROM (SELECT DISTINCT sr.assignee_profile_id, sr.group_id FROM self_reviews sr) p
    ),
    -- MATERIALIZED so the baselines run once per self-review.
    deltas AS MATERIALIZED (
        SELECT
            sr.id,
            public._self_review_readiness_baseline(sr.submission_id, f.new_final)
              - public._self_review_readiness_baseline(sr.submission_id, f.old_final) AS delta
        FROM self_reviews sr
        JOIN finals f
          ON f.assignee_profile_id = sr.assignee_profile_id
         AND f.group_id IS NOT DISTINCT FROM sr.group_id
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
  'When assignments.due_date or minutes_due_after_lab changes, moves each incomplete self-review (no release_date, no release_at) by the change in its assignee''s final deadline (_final_due_date with their group, old schedule against new, once per assignee and group), read through _self_review_readiness_baseline (issue #504). A hand-set due date keeps its offset; a student with an early finalization in force does not move.';

REVOKE ALL ON FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change() FROM PUBLIC, anon, authenticated;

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
                -- Skipped until ready for review by #1544's _submission_review_unready_reason, the
                -- rule review assignments use: files still being ingested; an upload or PR submission
                -- with no files yet; a refused push; an exam scan not finalized; or a newer submission
                -- still syncing that will replace this one. COST 10000, so the planner runs it after
                -- the cheaper filters; NOT s.ingestion_pending in the join drops the common case first.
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
                WHERE public._submission_review_unready_reason(s.id) IS NULL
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
                WHERE public._submission_review_unready_reason(s.id) IS NULL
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
    'Every minute: creates self-review assignments for students past their deadline, one class per statement, each class in its own exception block (a failing class is logged as a WARNING and retried next run; the others go on). Window: due_date or release_at within [now-30d, now+7d], plus assignments due 30-180 days ago whose longest extension reaches into that window. Skips submissions not ready for review by _submission_review_unready_reason (files still being ingested, an upload or PR with no files, a refused push, an exam scan not finalized, a newer submission still syncing to replace it). Due date: release_at + deadline_offset + the student''s and group''s non-negative exceptions when release_at is set, otherwise _self_review_readiness_baseline(submission, calculate_final_due_date) + deadline_offset. Then, in its own block, _enqueue_daily_repo_analytics_refresh(now()). Raises when every class failed, unless that refresh did its work in the run.';

REVOKE ALL ON FUNCTION public.check_assignment_deadlines_passed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_assignment_deadlines_passed() TO service_role;
