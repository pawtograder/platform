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
--     or an extension still moves the review's due date.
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

            -- A reassignment hands on automation's work: the new review stays automation's.
            IF v_submission_id = ANY (v_replace_tracked_submission_ids) THEN
                INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id)
                VALUES (v_current_review_assignment_id, p_class_id)
                ON CONFLICT (review_assignment_id) DO NOTHING;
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
    WITH candidate_ra AS (
        SELECT ra.id AS review_assignment_id,
               ra.rubric_id,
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
               s_new.id AS new_submission_id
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
        FROM new_active na
        ORDER BY na.new_submission_id, na.rubric_id, na.review_assignment_id
        ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = public.submission_reviews.tweak
        RETURNING submission_id, rubric_id, id
    ), updated_ra AS (
        SELECT ra.id AS review_assignment_id,
               na.new_submission_id,
               sr.id AS new_submission_review_id
        FROM new_active na
        JOIN public.review_assignments ra ON ra.id = na.review_assignment_id
        JOIN public.submission_reviews sr ON sr.submission_id = na.new_submission_id AND sr.rubric_id = ra.rubric_id
    )
    UPDATE public.review_assignments ra
    SET submission_id = ura.new_submission_id,
        submission_review_id = ura.new_submission_review_id,
        completed_at = NULL,
        completed_by = NULL
    FROM updated_ra ura
    WHERE ra.id = ura.review_assignment_id;

    GET DIAGNOSTICS v_assignments_retargeted = ROW_COUNT;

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
any other assignee refuses the call with insufficient_privilege, before anything is written or removed.';
