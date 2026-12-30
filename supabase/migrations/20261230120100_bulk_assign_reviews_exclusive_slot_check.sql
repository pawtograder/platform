-- Atomic concurrent slot-coverage enforcement for CSV grader imports (#1205).
--
-- Two staff members resolving an empty CSV slot concurrently could both pass the client/edge-function
-- preview check and write different graders for the same (submission, rubric part) slot, because
-- bulk_assign_reviews previously took only a shared advisory lock (against grading automation) and
-- checked only auto_assigned_review_assignments.
--
-- This migration adds an opt-in parameter `p_skip_covered_slots boolean DEFAULT false` to
-- `public.bulk_assign_reviews`, preserving all existing callers (5-arg and 6-arg calls default to
-- false). When `p_skip_covered_slots` is true:
--   1. The RPC acquires an exclusive transaction-level advisory lock per rubric
--      `('pawtograder_bulk_assign_reviews_slot', p_rubric_id)` AFTER the existing shared auto-assign
--      advisory lock `('pawtograder_auto_assign_reviews', p_assignment_id)`. Ordinary callers take
--      the slot lock in shared mode so they still run concurrently with each other while serializing
--      cleanly with exclusive slot-checked imports. Fixed lock order guarantees deadlock freedom.
--   2. Inside the loop (when `p_replace_assignee_profile_id IS NULL`), any draft whose
--      (submission/owner, rubric_part) slot is already covered by an existing review assignment for
--      the rubric on the student's or group's active submission is skipped and reported in
--      `skipped_already_covered`, `skipped_already_covered_submission_ids`, and
--      `skipped_already_covered_slots`.
--   3. A 5s lock_timeout bounds the call's lock waits. Callers that leave p_skip_covered_slots
--      off (Bulk Assign, Reassign, CLI round-robin and --file) keep their previous waits.
--   4. Also reports `skipped_retarget_removed_submission_ids` when Phase 2 removes a newly-created
--      draft whose submission was superseded while the call ran and whose active replacement was
--      already covered, so callers can reflect write-time skips per row.
--
-- Deploy runs this file with psql --single-transaction; SET LOCAL lock_timeout bounds DDL waits.
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid);

CREATE OR REPLACE FUNCTION "public"."bulk_assign_reviews"(
    "p_class_id" bigint,
    "p_assignment_id" bigint,
    "p_rubric_id" bigint,
    "p_draft_assignments" "jsonb",
    "p_due_date" timestamp with time zone,
    "p_replace_assignee_profile_id" uuid DEFAULT NULL,
    "p_skip_covered_slots" boolean DEFAULT false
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
    v_skipped_auto_assigned_slots jsonb := '[]'::jsonb;
    v_submission_profile_id uuid;
    v_submission_group_id bigint;
    v_submission_is_active boolean;
    v_skipped_conflicts integer := 0;
    v_skipped_conflict_submission_ids bigint[] := '{}'::bigint[];
    v_skipped_conflict_slots jsonb := '[]'::jsonb;
    v_replace_conflict_submission_ids bigint[] := '{}'::bigint[];
    v_eligible_assignee_ids uuid[];
    v_bad_assignee_count integer;
    v_bad_assignees text;
    v_replace_tracked_submission_ids bigint[] := '{}'::bigint[];
    v_track_review_assignment_ids bigint[] := '{}'::bigint[];
    v_created_review_assignment_ids bigint[] := '{}'::bigint[];
    v_retarget_skipped_ids bigint[] := '{}'::bigint[];
    v_retarget_removed_ids bigint[] := '{}'::bigint[];
    v_retarget_removed_submission_ids bigint[] := '{}'::bigint[];
    v_skipped_retarget_removed_slots jsonb := '[]'::jsonb;
    v_retarget_removed_parts integer := 0;
    v_retarget_reviews_created integer := 0;
    v_unready_submission_ids bigint[] := '{}'::bigint[];
    v_skipped_unready integer := 0;
    v_skipped_unready_submission_ids bigint[] := '{}'::bigint[];
    v_skipped_unready_slots jsonb := '[]'::jsonb;
    v_skip_covered_slots boolean := COALESCE(p_skip_covered_slots, false);
    v_skipped_already_covered integer := 0;
    v_skipped_already_covered_submission_ids bigint[] := '{}'::bigint[];
    v_skipped_already_covered_slots jsonb := '[]'::jsonb;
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

    -- Concurrent slot coverage (#1205): when p_skip_covered_slots is true (CSV imports), serialize
    -- writes to this rubric so two concurrent imports (or a CSV import and an ordinary bulk assign)
    -- cannot both observe an empty slot and write different graders. Ordinary callers take this
    -- lock shared so they still run concurrently with each other while serializing with exclusive
    -- slot-checked callers. Always acquired after the auto-assign lock above (fixed lock order).
    IF v_skip_covered_slots THEN
        -- Only the opt-in CSV path bounds its lock waits: a queued import fails fast with 55P03
        -- (reported in the result) instead of waiting out the statement timeout behind another
        -- import. Ordinary callers keep waiting as before.
        SET LOCAL lock_timeout = '5s';
        PERFORM pg_advisory_xact_lock(
            hashtext('pawtograder_bulk_assign_reviews_slot'),
            (p_rubric_id % 2147483647)::integer
        );
    ELSE
        PERFORM pg_advisory_xact_lock_shared(
            hashtext('pawtograder_bulk_assign_reviews_slot'),
            (p_rubric_id % 2147483647)::integer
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
        -- Its student, group, and active flag are kept for the conflict and slot-coverage checks below.
        SELECT s.profile_id, s.assignment_group_id, s.is_active
        INTO v_submission_profile_id, v_submission_group_id, v_submission_is_active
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
            v_skipped_unready_slots := v_skipped_unready_slots || jsonb_build_array(
                jsonb_build_object(
                    'submission_id', v_submission_id,
                    'rubric_part_id', v_rubric_part_id,
                    'assignee_profile_id', v_assignee_profile_id
                )
            );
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
            v_skipped_conflict_slots := v_skipped_conflict_slots || jsonb_build_array(
                jsonb_build_object(
                    'submission_id', v_submission_id,
                    'rubric_part_id', v_rubric_part_id,
                    'assignee_profile_id', v_assignee_profile_id
                )
            );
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
            v_skipped_auto_assigned_slots := v_skipped_auto_assigned_slots || jsonb_build_array(
                jsonb_build_object(
                    'submission_id', v_submission_id,
                    'rubric_part_id', v_rubric_part_id,
                    'assignee_profile_id', v_assignee_profile_id
                )
            );
            CONTINUE;
        END IF;

        -- Concurrent slot coverage (#1205): when p_skip_covered_slots is enabled (CSV imports only;
        -- round-robin allocation and Bulk Assign leave it off), verify atomically under the
        -- exclusive per-rubric advisory lock that no review assignment for this student/group and
        -- rubric already covers (or overlaps) this slot. Only reviews on the student's or group's
        -- active submission count, plus any on the draft's own submission if it was superseded
        -- while the call ran: a review left on an older submission is stale, and the CSV planners
        -- (csvReviewAssignment.ts) refuse such rows as stale_assignment rather than treating them
        -- as coverage, so the server applies the same rule:
        --   * whole-rubric draft (v_rubric_part_id IS NULL): any existing review_assignment overlaps.
        --   * specific-part draft: an existing whole-rubric review_assignment (no part rows) or an
        --     existing review_assignment that already links v_rubric_part_id overlaps. Adding an
        --     uncovered part B to a grader who already holds part A is NOT covered and proceeds.
        --   * retarget repair draft (inactive submission matching the same grader's existing stale
        --     row): that row does not block its own Phase 2 move, while any other review on the
        --     active or stale submission still blocks it.
        IF v_skip_covered_slots AND p_replace_assignee_profile_id IS NULL AND EXISTS (
            SELECT 1
            FROM public.review_assignments ra_cov
            JOIN public.submissions s_cov ON s_cov.id = ra_cov.submission_id
            WHERE ra_cov.assignment_id = p_assignment_id
              AND ra_cov.rubric_id = p_rubric_id
              AND (s_cov.is_active OR ra_cov.submission_id = v_submission_id)
              AND NOT (
                    NOT v_submission_is_active
                AND ra_cov.submission_id = v_submission_id
                AND ra_cov.assignee_profile_id = v_assignee_profile_id
              )
              AND (
                    ra_cov.submission_id = v_submission_id
                 OR (v_submission_group_id IS NOT NULL AND s_cov.assignment_group_id = v_submission_group_id)
                 OR (
                        v_submission_group_id IS NULL
                    AND s_cov.assignment_group_id IS NULL
                    AND v_submission_profile_id IS NOT NULL
                    AND s_cov.profile_id = v_submission_profile_id
                 )
              )
              AND (
                    NOT v_has_specific_parts
                 OR NOT EXISTS (
                        SELECT 1
                        FROM public.review_assignment_rubric_parts rarp_cov
                        WHERE rarp_cov.review_assignment_id = ra_cov.id
                    )
                 OR EXISTS (
                        SELECT 1
                        FROM public.review_assignment_rubric_parts rarp_cov
                        WHERE rarp_cov.review_assignment_id = ra_cov.id
                          AND rarp_cov.rubric_part_id = v_rubric_part_id
                    )
              )
        ) THEN
            v_skipped_already_covered := v_skipped_already_covered + 1;
            IF NOT (v_submission_id = ANY (v_skipped_already_covered_submission_ids)) THEN
                v_skipped_already_covered_submission_ids := array_append(
                    v_skipped_already_covered_submission_ids,
                    v_submission_id
                );
            END IF;
            v_skipped_already_covered_slots := v_skipped_already_covered_slots || jsonb_build_array(
                jsonb_build_object(
                    'submission_id', v_submission_id,
                    'rubric_part_id', v_rubric_part_id,
                    'assignee_profile_id', v_assignee_profile_id
                )
            );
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
        SELECT COALESCE(array_agg(DISTINCT ra.submission_id ORDER BY ra.submission_id), '{}'::bigint[])
        INTO v_retarget_removed_submission_ids
        FROM public.review_assignments ra
        WHERE ra.id = ANY (v_retarget_removed_ids);

        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'submission_id', ra.submission_id,
                    'rubric_part_id', rarp.rubric_part_id,
                    'assignee_profile_id', ra.assignee_profile_id
                )
                ORDER BY ra.submission_id, ra.assignee_profile_id, rarp.rubric_part_id NULLS FIRST
            ),
            '[]'::jsonb
        )
        INTO v_skipped_retarget_removed_slots
        FROM public.review_assignments ra
        LEFT JOIN public.review_assignment_rubric_parts rarp
          ON rarp.review_assignment_id = ra.id
        WHERE ra.id = ANY (v_retarget_removed_ids);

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
        'skipped_auto_assigned_slots', v_skipped_auto_assigned_slots,
        'skipped_conflicts', v_skipped_conflicts,
        'skipped_conflict_submission_ids', to_jsonb(v_skipped_conflict_submission_ids),
        'skipped_conflict_slots', v_skipped_conflict_slots,
        'skipped_unready', v_skipped_unready,
        'skipped_unready_submission_ids', to_jsonb(v_skipped_unready_submission_ids),
        'skipped_unready_slots', v_skipped_unready_slots,
        'skipped_already_covered', v_skipped_already_covered,
        'skipped_already_covered_submission_ids', to_jsonb(v_skipped_already_covered_submission_ids),
        'skipped_already_covered_slots', v_skipped_already_covered_slots,
        'skipped_retargets', cardinality(v_retarget_skipped_ids),
        'skipped_retarget_review_assignment_ids', to_jsonb(ARRAY(
            SELECT t.id
            FROM unnest(v_retarget_skipped_ids) AS t(id)
            WHERE NOT (t.id = ANY (v_retarget_removed_ids))
            ORDER BY t.id
        )),
        'skipped_retarget_removed_submission_ids', to_jsonb(v_retarget_removed_submission_ids),
        'skipped_retarget_removed_slots', v_skipped_retarget_removed_slots,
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

REVOKE ALL ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid, boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone, uuid, boolean) IS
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
both cover a part): it stays, or is removed if this call created it, and is reported (skipped_retargets,
skipped_retarget_review_assignment_ids, and skipped_retarget_removed_submission_ids).
Readiness (#1544): it skips and reports (skipped_unready, skipped_unready_submission_ids) any draft whose
review would land on a submission that is not ready to grade (_submission_review_unready_reason): files
still ingesting, an upload or pull request without files, a rejected push, an unfinalized exam scan, or a
newer submission still syncing. The target is the drafted submission, or the submitter''s newest active
one when the drafted one is inactive. When replacing, such a submission keeps the replaced grader.
Concurrent slot coverage (#1205): when p_skip_covered_slots is true (CSV imports only), sets a 5s
lock_timeout, holds an exclusive per-rubric advisory lock (other callers hold it shared so concurrent writers
serialize cleanly without changing multi-leader or partial-coverage planner semantics) and skips any draft
whose (submission/owner, rubric_part) slot is already covered by a review on the active submission,
reporting skipped_already_covered, skipped_already_covered_submission_ids, and skipped_already_covered_slots. Also reports draft-level skip
arrays (skipped_conflict_slots, skipped_unready_slots, skipped_auto_assigned_slots,
skipped_retarget_removed_slots) alongside the existing *_submission_ids fields.';
