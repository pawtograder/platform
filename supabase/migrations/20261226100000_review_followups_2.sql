-- Follow-ups to the reviews of #1530 (20261225110000_grading_automation_profiles_and_reminders.sql), #1537
-- (20261224170000_groups_only_no_individual_repos.sql) and #1541 (20261225100000_review_followups.sql): the
-- findings still open on staging at ab86f790.
--
-- #1530, bulk_assign_reviews:
--   * Every draft's assignee is checked before a reassignment removes the replaced grader's reviews, and the error
--     names every assignee that cannot be given work. Before, the check ran per draft after the removal, which was
--     undone only because the function's exception handler rolls the whole call back.
--   * A reassignment of a review that grading automation made keeps it marked as automation's
--     (auto_assigned_review_assignments), so a later bulk assignment still skips the submission, and a resubmission
--     or an extension still moves the review's due date. It is marked only after the call has moved it onto the
--     active submission, so that move keeps the due date the caller chose (#1543 review L2).
--   * A review is not moved from a superseded submission onto the current one when that already has an overlapping
--     review of the rubric, and the skip is reported (#1543 delta L3).
--   * A review on a superseded submission is moved even when the current submission had no review row for the
--     rubric yet; it was left behind and not counted (#1543 delta).
--
-- #1541, _deadline_regrade_active_state: an autograder annotation deleted with its rubric check counts as hand grading
-- again when its regrade request is escalated, since deleting the check does not resolve an escalated request.
--
-- #1541, auto_resolve_regrade_on_comment_delete: a regrade request resolved because its comment was deleted names who
-- deleted the comment, not whoever last edited it.
--
-- #1541, reconcile_stuck_repo_creations: the re-check of a stale row locks it (SKIP LOCKED), so a Retry in flight is not
-- followed by a second create job.
--
-- #1537, check_assignment_for_repo_creation: switching a released assignment from groups-only to both or individual
-- creates the ungrouped students' repositories, as release would have.
--
-- #1543 review L4, tg_create_manual_submissions_on_release: the same switch on a released no_submission assignment
-- creates the ungrouped students' manual stubs.
--
-- #1543 review N2, requeue_uncreated_repositories: only a comment on its lock order changes.
--
-- Every function below is redefined from its newest body on staging, named above it.
--
-- CREATE OR REPLACE FUNCTION takes no lock on a table. Deploy (charts/pawtograder/images/migrations/migrate.sh)
-- runs this file with psql --single-transaction, so SET LOCAL lasts until it commits; give up after 5 seconds rather
-- than queue behind a long transaction.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. bulk_assign_reviews
-- ---------------------------------------------------------------------------------------------
-- From 20261225110000_grading_automation_profiles_and_reminders.sql, the newest definition on staging. The
-- signature is unchanged, so it is replaced in place and keeps its grants; they and the comment are set again below
-- so this file states them.
--   * (#1530 review, delta 3 N4) The assignee check moves out of the loop, ahead of the reassignment's DELETE. It
--     is the same rule on the same set (_class_review_assignee_profile_ids, read once), so the calls it refuses are
--     the same; a refusal no longer depends on the EXCEPTION handler to put the replaced grader's reviews back, and
--     its message lists every assignee that cannot be given work instead of the first.
--   * (#1530 review L4) Deleting the replaced grader's review cascades away its auto_assigned_review_assignments row,
--     and the replacement was not tracked, so two protections stopped applying to the work: the skipped_auto_assigned
--     guard below, and the due-date refreshes (_refresh_auto_assigned_review_due_date and its _on_extension twin),
--     which move an automated review's due date later, never earlier, when the student resubmits or gets an
--     extension. The submissions whose replaced review was tracked are read before the DELETE, and a review this call
--     creates for one of them is tracked too. A review the new grader already had is left as it was.
--   * (#1543 review L2) Those reviews are tracked after Phase 2, not as they are created, so Phase 2's retarget of
--     one drafted on an inactive submission does not run the due-date refresh over the due date the caller chose.
--   * (#1543 delta L3) Phase 2 does not move a review onto a current submission that already has an overlapping
--     review of the rubric, such as one grading automation made after the caller planned. The review stays on the
--     superseded submission, or is removed if this call created it, and the result reports it (skipped_retargets,
--     skipped_retarget_review_assignment_ids). Before, both graders held the current submission.
--   * (#1543 delta) Phase 2 moves a review whose current submission had no submission_reviews row for the rubric.
--     It creates that row in the same statement, but looked the row up in the table, where the statement cannot see
--     it yet, so the review stayed on the superseded submission and was not counted (assignments_retargeted). The
--     rows it creates now count in submission_reviews_created.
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
          AND NOT (ra.submission_id = ANY (v_replace_conflict_submission_ids));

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
          AND NOT (ra.submission_id = ANY (v_replace_conflict_submission_ids));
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
skipped_retarget_review_assignment_ids, the ids of those left in place).';

-- ---------------------------------------------------------------------------------------------
-- 2. An escalated regrade request keeps its annotation counted when the rubric check is deleted
-- ---------------------------------------------------------------------------------------------
-- _deadline_regrade_active_state: from 20261225100000_review_followups.sql. (#1541 review L1) That migration stopped
-- counting an autograder annotation deleted with its rubric check, on the ground that the deletion resolves its
-- regrade request. update_rubric_full_with_report and auto_resolve_regrade_on_comment_delete resolve only a draft or
-- opened request, though; an escalated one stays escalated, waiting for an instructor. Promote then asked for no
-- acknowledgement and left the escalation on an inactive submission's deleted comment. Such an annotation counts
-- again: the regrade request's status is read with its initial points, and the purge exclusion skips an escalated
-- one. The deleted comment has no rubric check, so it adds to the comment count only, not to the hand-graded points.
--
-- The active submission a promotion for this student or group would replace.
--
-- Hand grading leaves out the autograder's annotations. autograder-submit-feedback
-- (insertComments) writes them as grading comments by the author the grader
-- names: a profile of that name in the class, or a new private profile that no
-- user holds. A person's comment always has an author they hold
-- (authorizeforprofile(author) in the comment insert policies), so a comment
-- whose author no user_roles row holds, and who is not assigned to review the
-- submission, is the autograder's.
--
-- An annotation a person has acted on is hand grading, because the preview's
-- grader posts it again as it was: one a person deleted (the grading page and
-- a CLI comment import in sync mode set only deleted_at), one a person edited
-- (its points, rubric check or text; stamp_comment_edit sets edited_at), or one
-- with a regrade request past draft (resolving it can change its points).
-- Deleting a rubric check deletes every comment on it in one statement that
-- also sets edited_at to the same time and clears rubric_check_id; the check is
-- gone for the preview too, so those deletions are not hand grading, even of an
-- annotation with a regrade request the deletion resolved (a draft or opened
-- one). An escalated request is not resolved by the deletion: it stays in the
-- instructor's queue, so its annotation still counts and Promote asks for an
-- acknowledgement before it leaves the request on an inactive submission. Hand-graded
-- points count what a person changed: a deleted annotation's points, and a
-- regraded one's change from its initial points.
--
-- Four cases come out wrong:
--  * An edit made before 20261225100000 left no mark, so it still counts as the
--    autograder's.
--  * An edited annotation counts as a grading comment, but its change in points
--    is not in the hand-graded points: the points it was posted with are not
--    kept.
--  * Annotations by an author named like an enrolled person count as hand
--    grading.
--  * A staff member's comments count as the autograder's once their
--    user_roles row is deleted (an enrollment sync that removes them), unless
--    they were assigned to review the submission.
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
  -- person deleted or edited one or a regrade request was opened on it.
  comment_count integer,
  pushed_at timestamptz,
  hand_graded boolean,
  -- Individual adjustments (per_student_tweaks) that are numbers other than 0.
  student_tweak_count integer,
  -- What the instructor confirms: changes whenever the review, its release or
  -- completion, its total or adjustments, a group member's line or which
  -- member an assign-to-student part belongs to, any grading comment
  -- changes (annotations included), or the count of grading comments does.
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
           )
           -- Nor a person assigned to review this submission, whose user_roles
           -- row may since have been deleted.
           and not exists (
             select 1 from public.review_assignments ra
             where ra.submission_id = a.id and ra.assignee_profile_id = x.author
           ) as annotation,
           rr.regraded is not null as regraded,
           rr.initial_points,
           rr.status as regrade_status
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
      select true as regraded, r.initial_points, r.status
      from public.submission_regrade_requests r
      where r.id = x.regrade_request_id and r.status <> 'draft'
    ) rr on true
  ),
  classified as (
    select c.*,
           c.annotation
             -- Not deleted with its rubric check, unless its regrade request is
             -- escalated: the deletion resolves only a draft or opened one.
             and not (c.deleted_at is not null and c.rubric_check_id is null
                      and c.edited_at is not distinct from c.deleted_at
                      and c.regrade_status is distinct from 'escalated')
             and (c.regraded
                  or c.deleted_at is not null
                  -- Edited by a person (stamp_comment_edit).
                  or c.edited_at is not null) as touched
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
    -- cm.n: opening a regrade request on an annotation makes it hand grading
    -- without changing the comment.
    md5(format('%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s',
      s.id, sr.id, coalesce(sr.released, false), extract(epoch from sr.completed_at), sr.total_score, sr.tweak,
      sr.per_student_tweaks, sr.per_student_grading_totals, sr.rubric_part_student_assignments,
      cm.n_all, extract(epoch from cm.last_change), cm.n)),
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

revoke all on function public._deadline_regrade_active_state(bigint, uuid, bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. A regrade request resolved by deleting its comment names who deleted it
-- ---------------------------------------------------------------------------------------------
-- auto_resolve_regrade_on_comment_delete: from 20260520130000_regrade-unapplied-checks-and-dangling.sql. (#1541 review
-- L2) It recorded resolved_by as coalesce(NEW.edited_by, assignee). Until stamp_comment_edit (20261225100000),
-- edited_by was set only by the rubric editor, which deletes and stamps in one statement, so it named the deleter.
-- Now a person's edit stamps it too, and the grading page's delete sets deleted_at alone: when instructor A edits an
-- annotation's points and grader B later deletes it, the request was resolved in A's name, and the student's
-- notification named A. edited_by counts only when edited_at equals deleted_at (the rubric editor's delete); then
-- comes the signed-in user's profile in the class, then the assignee as before. The trigger and its ACL are
-- unchanged: trigger functions need no EXECUTE grant.
CREATE OR REPLACE FUNCTION public.auto_resolve_regrade_on_comment_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
    affected record;
begin
    if NEW.regrade_request_id is not null
       and OLD.deleted_at is null
       and NEW.deleted_at is not null then
        -- Only auto-resolve requests that have NOT yet reached an instructor. An
        -- 'escalated' request is in the instructor queue awaiting final review; deleting
        -- the backing comment must not silently pull it back out of that queue.
        --
        -- Resolved in the name of who deleted the comment. The rubric editor deletes with
        -- edited_at equal to deleted_at and edited_by its actor, so edited_by is the deleter only
        -- then; a grading-page delete sets deleted_at alone, and edited_by still names whoever
        -- last edited the comment (stamp_comment_edit). Otherwise the signed-in user's profile in
        -- the class, as stamp_comment_edit finds it, and last the request's assignee (a delete
        -- by the service role, which has no user).
        update public.submission_regrade_requests
        set status = 'resolved',
            resolved_by = coalesce(
                case when NEW.edited_at is not distinct from NEW.deleted_at then NEW.edited_by end,
                (select ur.private_profile_id
                   from public.user_roles ur
                  where ur.user_id = auth.uid() and ur.class_id = NEW.class_id and not ur.disabled
                  order by ur.id
                  limit 1),
                assignee),
            resolved_at = now(),
            resolved_points = initial_points,
            resolution_reason = 'comment_deleted',
            last_updated_at = now()
        where id = NEW.regrade_request_id
          and status in ('draft', 'opened')
        returning class_id, submission_id, assignment_id, resolved_by
        into affected;

        -- Notify the submission's student(s). Best-effort: a notification failure must
        -- never abort the comment soft-delete that triggered this.
        if found then
            begin
                insert into public.notifications (class_id, subject, body, style, user_id)
                select
                    affected.class_id,
                    '{}'::jsonb as subject,
                    jsonb_build_object(
                        'type', 'regrade_request',
                        'action', 'auto_resolved',
                        'regrade_request_id', NEW.regrade_request_id,
                        'submission_id', affected.submission_id,
                        'assignment_id', affected.assignment_id,
                        'resolution_reason', 'comment_deleted',
                        'resolved_by', affected.resolved_by,
                        'resolved_by_name', (select name from public.profiles where id = affected.resolved_by)
                    ) as body,
                    'info' as style,
                    ur.user_id
                from public.user_roles ur
                where ur.class_id = affected.class_id
                  and ur.role = 'student'
                  and ur.private_profile_id in (
                    select s.profile_id
                    from public.submissions s
                    where s.id = affected.submission_id

                    union

                    select agm.profile_id
                    from public.submissions s
                    inner join public.assignment_groups_members agm
                        on agm.assignment_group_id = s.assignment_group_id
                    where s.id = affected.submission_id
                      and s.assignment_group_id is not null
                  );
            exception when others then
                -- Non-critical: swallow so the grader's delete/re-grade still succeeds.
                null;
            end;
        end if;
    end if;
    return NEW;
end;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 4. The reconciler skips a row a Retry is queueing
-- ---------------------------------------------------------------------------------------------
-- reconcile_stuck_repo_creations: from 20261225100000_review_followups.sql. (#1541 review L4) Retry and the reconciler
-- both take FOR SHARE on the assignment, which do not conflict, so the reconciler did not wait for a Retry in flight.
-- Its plain re-read of the row then saw it as before the Retry, still stale, and enqueue_create_repo_for_repository
-- sent a second create job before blocking on the row lock the Retry held. The re-read now takes the row lock with
-- SKIP LOCKED and skips a row it cannot lock or that no longer qualifies. Lock order is the assignment, then the row,
-- as in retry_repository_creation and requeue_uncreated_repositories, so this adds no lock cycle. Grants as in
-- 20261225100000.
create or replace function public.reconcile_stuck_repo_creations(p_stale_minutes integer default 15)
returns integer language plpgsql security definer set search_path = public as $$
declare
  r record; v_count integer := 0; v_max_attempts constant integer := 8;
  v_max_backoff_doublings constant integer := 5;  -- caps the interval at 32x p_stale_minutes
  v_inflight_repo_ids text[];
begin
  v_inflight_repo_ids := public.repo_ids_with_queued_create();
  update public.repositories rp set creation_error = format(
           'Repository creation did not succeed after %s automatic attempts. Check the assignment template repository and GitHub org configuration, then use Retry.',
           v_max_attempts) from public.assignments a where a.id = rp.assignment_id and rp.is_github_ready = false
     and rp.git_provider = 'github' and rp.creation_error is null and rp.creation_attempts >= v_max_attempts
     and rp.id::text <> all (v_inflight_repo_ids) and rp.updated_at < now() - make_interval(
           mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
     and a.repo_mode not in ('none', 'no_submission');
  update public.repositories rp
     set creation_error = 'Repository creation failed and the job was dead-lettered, so automatic retries have stopped. Check the assignment template repository and GitHub org configuration (a private template needs org permission to be forked), then use Retry.'
    from public.assignments a where a.id = rp.assignment_id and rp.is_github_ready = false and rp.git_provider = 'github'
     and rp.creation_error is null and rp.last_creation_attempt_at is not null and rp.id::text <> all (v_inflight_repo_ids)
     and a.repo_mode not in ('none', 'no_submission') and exists ( select 1 from public.repo_ids_with_dead_lettered_create() d
            where d.repo_id = rp.id::text and d.dead_lettered_at >= rp.last_creation_attempt_at );
  for r in
    select rp.id, rp.assignment_id from public.repositories rp join public.assignments a on a.id = rp.assignment_id
      join public.classes c on c.id = rp.class_id where rp.is_github_ready = false and rp.git_provider = 'github'
       and rp.creation_error is null and rp.creation_attempts < v_max_attempts and a.repo_mode not in ('none', 'no_submission') and (
         public.is_class_active(c.archived, c.end_date) or rp.last_creation_attempt_at > now() - interval '7 days' )
       and rp.id::text <> all (v_inflight_repo_ids) and rp.updated_at < now() - make_interval(
             mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
  loop
    begin
      -- Wait for a save of the assignment that is in flight, then look at the row again (see above).
      perform 1 from public.assignments where id = r.assignment_id for share;
      -- Lock the row while looking: a Retry in flight holds it, so the row is skipped and left to
      -- the Retry's job. Without the lock this read saw the row as it was before the Retry, and
      -- queued a second job before blocking on the row. Assignment, then row, as Retry and the
      -- save lock them.
      perform 1 from public.repositories rp
       where rp.id = r.id and rp.is_github_ready = false and rp.creation_error is null
         and rp.creation_attempts < v_max_attempts
         and rp.updated_at < now() - make_interval(
               mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
         for update skip locked;
      if not found then
        continue;
      end if;
      perform public.enqueue_create_repo_for_repository(r.id);
      v_count := v_count + 1;
    exception
      when others then
        raise warning 'reconcile: failed to enqueue repository %: %', r.id, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$$;


REVOKE ALL ON FUNCTION public.reconcile_stuck_repo_creations(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_stuck_repo_creations(integer) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. Switching a released assignment away from groups-only creates the personal repositories
-- ---------------------------------------------------------------------------------------------
-- check_assignment_for_repo_creation: from 20261224150000_assignment_repo_source_guards.sql (#1537 did not redefine
-- it). (#1537 review L6) Since #1537, releasing a groups-only assignment creates no personal repositories. Switching
-- it to both or individual afterwards created none either: this trigger reacts to the release date and the handout
-- only, so ungrouped students had no repository until staff ran "create all repos". A third case does that when an
-- update moves a released assignment's group_config off 'groups'. Its ACL is unchanged: trigger functions need no
-- EXECUTE grant.
CREATE OR REPLACE FUNCTION public.check_assignment_for_repo_creation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  now_time_utc timestamp with time zone;
  should_create_repos boolean := false;
BEGIN
  -- Get current time in UTC for consistent timezone handling
  now_time_utc := NOW() AT TIME ZONE 'UTC';

  -- Handle INSERT: check if assignment has past release date
  IF TG_OP = 'INSERT' THEN
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date AT TIME ZONE 'UTC' <= now_time_utc - INTERVAL '1 minute'
       AND public.repo_source_name(NEW.template_repo) IS NOT NULL THEN

      should_create_repos := true;
      RAISE NOTICE 'New assignment inserted with past release date: assignment_id=%, class_id=%, release_date=% (UTC: %)',
        NEW.id, NEW.class_id, NEW.release_date, NEW.release_date AT TIME ZONE 'UTC';
    END IF;

  -- Handle UPDATE: check if release date changed from future/recent to past OR template repo was added
  ELSIF TG_OP = 'UPDATE' THEN
    -- Case 1: Release date changed and now qualifies for repo creation
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date AT TIME ZONE 'UTC' <= now_time_utc - INTERVAL '1 minute'
       AND public.repo_source_name(NEW.template_repo) IS NOT NULL
       AND NEW.release_date IS DISTINCT FROM OLD.release_date THEN

      -- Only create repos if the OLD release_date was either:
      -- 1. NULL (no previous release date)
      -- 2. In the future
      -- 3. Within the last minute (hasn't had repos created yet)
      IF OLD.release_date IS NULL
         OR OLD.release_date AT TIME ZONE 'UTC' > now_time_utc
         OR OLD.release_date AT TIME ZONE 'UTC' > now_time_utc - INTERVAL '1 minute' THEN

        should_create_repos := true;
        RAISE NOTICE 'Assignment updated with past release date: assignment_id=%, class_id=%, old_release_date=% (UTC: %), new_release_date=% (UTC: %)',
          NEW.id, NEW.class_id,
          OLD.release_date, OLD.release_date AT TIME ZONE 'UTC',
          NEW.release_date, NEW.release_date AT TIME ZONE 'UTC';
      END IF;
    END IF;

    -- Case 2: Template repo was added to an already released assignment. No one-minute allowance here, unlike
    -- case 1: the release check looks at a release once, in the minute after it, so a handout that
    -- arrived just after that check used to create nothing. The same save may also move the release
    -- date. Repositories that exist are skipped, so running twice is harmless.
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date <= now()
       AND public.repo_source_name(NEW.template_repo) IS NOT NULL
       AND public.repo_source_name(OLD.template_repo) IS NULL THEN

      should_create_repos := true;
      RAISE NOTICE 'Assignment updated with template repo added to already released assignment: assignment_id=%, class_id=%, release_date=% (UTC: %), old_template_repo=%, new_template_repo=%',
        NEW.id, NEW.class_id, NEW.release_date, NEW.release_date AT TIME ZONE 'UTC',
        OLD.template_repo, NEW.template_repo;
    END IF;

    -- Case 3 (#1537 review L6): a released assignment switched away from groups-only. Its release made
    -- repositories for the groups only (#1195), so its ungrouped students have none; make them now, as
    -- release would have. Modes that create no repositories, and an assignment with nothing to create
    -- them from, are left alone. Repositories that exist are skipped.
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date <= now()
       AND OLD.group_config = 'groups'
       AND NEW.group_config IS DISTINCT FROM 'groups'
       AND NEW.repo_mode NOT IN ('none', 'no_submission')
       AND public.assignment_has_repo_source(NEW.repo_mode, NEW.template_repo, NEW.source_assignment_id) THEN

      should_create_repos := true;
      RAISE NOTICE 'Released assignment switched from groups-only to %: assignment_id=%, class_id=%',
        NEW.group_config, NEW.id, NEW.class_id;
    END IF;
  END IF;

  -- Create repos if needed
  IF should_create_repos THEN
    PERFORM public.create_all_repos_for_assignment(NEW.class_id, NEW.id);
    PERFORM public.requeue_uncreated_repositories(NEW.id);
  END IF;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 6. Switching a released no_submission assignment away from groups-only creates the manual stubs
-- ---------------------------------------------------------------------------------------------
-- tg_create_manual_submissions_on_release: from 20260530120200_assignment-repo-config.sql, its only definition.
-- (#1543 review L4) The same gap as section 5, for no_submission assignments: #1195 gave a released groups-only
-- assignment's stubs to its groups only, and a switch to both or individual afterwards gave the ungrouped students
-- none, so graders saw no row for them. The trigger already reacts to a switch into no_submission; it now also
-- reacts to a switch away from groups-only. create_all_manual_submissions_for_assignment skips stubs that exist and
-- group members. Its ACL is unchanged: trigger functions need no EXECUTE grant.
create or replace function public.tg_create_manual_submissions_on_release()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  now_utc timestamptz := now();
begin
  if NEW.repo_mode is distinct from 'no_submission' or NEW.release_date is null then
    return NEW;
  end if;

  if TG_OP = 'INSERT' then
    if NEW.release_date <= now_utc then
      perform public.create_all_manual_submissions_for_assignment(NEW.class_id, NEW.id);
    end if;
  elsif TG_OP = 'UPDATE' then
    -- Released now/in the past, and either the release just transitioned to the
    -- past or the assignment just switched into no_submission mode.
    if NEW.release_date <= now_utc
       and (
         OLD.release_date is null
         or OLD.release_date > now_utc
         or OLD.repo_mode is distinct from 'no_submission'
         -- (#1543 review L4) Or it was just switched away from groups-only. Its release gave stubs to the groups
         -- only (#1195), so its ungrouped students get theirs now, as release would have given them.
         or (OLD.group_config = 'groups' and NEW.group_config is distinct from 'groups')
       ) then
      perform public.create_all_manual_submissions_for_assignment(NEW.class_id, NEW.id);
    end if;
  end if;
  return NEW;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 7. requeue_uncreated_repositories: correct the lock-order comment
-- ---------------------------------------------------------------------------------------------
-- From 20261225100000_review_followups.sql, its newest definition. (#1543 review N2) Only the comment on the row lock
-- changes: it said the reconciler locks repositories and then the assignment, but it locks the assignment first, and
-- since section 4 it skips a row it cannot lock. The body, comment and grants are otherwise as in 20261225100000.
create or replace function public.requeue_uncreated_repositories(p_assignment_id bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_repository_id bigint;
  v_queued text[];
begin
  if not exists (select 1 from public.assignments a
                  where a.id = p_assignment_id and a.git_provider = 'github' and a.repo_mode not in ('none', 'no_submission')
                    and public.assignment_has_repo_source(a.repo_mode, a.template_repo, a.source_assignment_id)) then
    return;
  end if;
  v_queued := public.repo_ids_with_queued_create();
  for v_repository_id in
    -- synced_repo_sha is set once a repository has been created, so a row with one is a different problem.
    select r.id from public.repositories r
      join public.assignments a on a.id = r.assignment_id
     where r.assignment_id = p_assignment_id and r.git_provider = 'github'
       and not r.is_github_ready and r.synced_repo_sha is null
       and r.id::text <> all (v_queued)
       and (r.profile_id is null or (
             a.group_config <> 'groups'
             and not exists (select 1 from public.assignment_groups_members agm
                               join public.assignment_groups ag on ag.id = agm.assignment_group_id
                              where ag.assignment_id = r.assignment_id and agm.profile_id = r.profile_id)
             and exists (select 1 from public.user_roles ur
                          where ur.private_profile_id = r.profile_id and ur.class_id = r.class_id
                            and ur.role = 'student' and not ur.disabled)))
    -- The caller holds the assignment. A row another transaction holds is in use, by Retry, the reconciler or the
    -- worker, so it is skipped rather than waited for, as cleanup_unprovisioned_repositories() does. Retry queues it if
    -- it is left stuck. Skipping means this never waits on a row, whatever order others lock in: Retry and the loop in
    -- reconcile_stuck_repo_creations() lock the assignment, then the row, and the loop skips a locked row, but the
    -- reconciler's leading bulk updates lock rows without the assignment.
    for update of r skip locked
  loop
    begin
      update public.repositories set creation_error = null, creation_attempts = 0 where id = v_repository_id;
      perform public.enqueue_create_repo_for_repository(v_repository_id);
    exception when others then
      -- One bad row must not undo the instructor's save, or the release of other assignments. The
      -- subtransaction restores its error, so Retry stays.
      raise warning 'Could not queue repository % of assignment %: %', v_repository_id, p_assignment_id, sqlerrm;
    end;
  end loop;
end;
$$;

comment on function public.requeue_uncreated_repositories(bigint) is
  'Queue again the GitHub repositories of a released assignment that have a row but were never created. Skips a student''s own row on a groups-only assignment, when the student is in a group for the assignment, and when their enrollment is gone, disabled or no longer a student''s. Internal: called at release and when the handout is set.';

revoke all on function public.requeue_uncreated_repositories(bigint) from public, anon, authenticated;
