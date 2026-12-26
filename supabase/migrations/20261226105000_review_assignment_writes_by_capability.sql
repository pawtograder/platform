-- #1010: the rest of Manage Review Assignments follows manage_review_assignments.
--
-- Why: the page shows Bulk Edit Due Dates, Clear Assignments, Assign Single Review and the edit
-- dialog to everyone who holds manage_review_assignments, and Bulk Assign shows Clear Unfinished
-- Assignments. The database still required the instructor role for all of them, so a grader on a
-- custom role that holds the capability (a "Head TA") saw buttons that failed. Seeing and deleting
-- review assignments moved to the capability in 20261108120000_review_assignments_by_capability.sql,
-- and bulk_assign_reviews and Run Auto-Assign Now in
-- 20261225110000_grading_automation_profiles_and_reminders.sql.
--
-- What:
--   1. bulk_update_review_assignment_due_dates and clear_unfinished_review_assignments check the
--      capability, as bulk_assign_reviews does, instead of authorizeforclassinstructor. Each is
--      redefined from its newest body with only the check and its message changed. The signatures
--      stay, so the grants stay; they are set again below so this file states them.
--   2. review_assignments: the instructor-only INSERT and UPDATE policies become capability
--      policies, written like the SELECT and DELETE ones.
--   3. review_assignment_rubric_parts: the instructor-only FOR ALL policy becomes INSERT, UPDATE and
--      DELETE policies on the capability. SELECT already follows it ("Review assignment managers can
--      view rubric parts"). A part row must be in the class of its review assignment, so a holder
--      can't attach parts to another class's review assignment.
--   4. A trigger gives direct writes the assignee rule bulk_assign_reviews already applies (below).
--
-- Every capability is on the default instructor role, so instructors keep these actions. The new
-- assignee rule applies to them too. Default graders, students and admins don't hold
-- manage_review_assignments, so they gain nothing.
--
-- The assignee rule. Head TAs are often students. bulk_assign_reviews and the auto-assign engine
-- give work only to active graders and instructors whose class role holds grade_submissions
-- (_class_review_assignee_profile_ids), and leave out a grader who has a grading conflict with the
-- submission's student or a member of its group (_submission_conflicted_grader_profile_ids). Without
-- the same rule, Assign Single Review and the edit dialog would be a way around both.
-- review_assignments_direct_write_rules runs BEFORE INSERT OR UPDATE and acts only when current_user
-- is 'authenticated', which is a statement a signed-in user sends through PostgREST. The trigger
-- function is SECURITY INVOKER, so inside a SECURITY DEFINER function current_user is the
-- function's owner: bulk_assign_reviews, the two functions that create self-review assignments
-- (finalize_submission_early and check_assignment_deadlines_passed) and the move to a new
-- submission when one is replaced are not affected. The cron engine runs as postgres and the CLI as
-- service_role.
-- It acts on every INSERT, and on an UPDATE that changes the assignee or what the review assignment
-- is for (class_id, assignment_id, submission_id, rubric_id, submission_review_id). So a due-date
-- change on a row whose assignee has since been disabled still saves.
--
-- The checks read rows a signed-in user may not see, through helpers revoked from authenticated,
-- so the trigger calls _check_direct_review_assignment_write (SECURITY DEFINER). Each refusal is
-- SQLSTATE 42501:
--   * The caller must hold manage_review_assignments in the class. The policies check this too, but
--     on an INSERT they run after BEFORE triggers. Checking first means the function tells a caller
--     without the capability nothing about another grader, so it is safe to grant to authenticated.
--     It also stops an assignee from moving their own review assignment to another submission while
--     marking it complete: "Assignees can mark their review assignments as completed" doesn't look
--     at submission_id.
--   * On an INSERT, or when what the row is for changes: the submission must belong to the row's
--     assignment and class, the rubric to its assignment, and submission_review_id must be the
--     review of that submission for that rubric. authorize_for_submission_review_writable lets the
--     assignee of a review assignment write its submission review, so without this a holder could
--     point a student's self-review assignment at the student's own grading review.
--   * The assignee must be in _class_review_assignee_profile_ids for the class, and not in
--     _submission_conflicted_grader_profile_ids for the submission.
-- Self-review assignments get no exemption. Staff can't create or move one with these controls:
-- Assign Single Review lists no self-review rubric, and the edit dialog changes only a self-review's
-- due date. Students get theirs from the SECURITY DEFINER functions named above.
--
-- Not changed: submission_reviews has no INSERT policy, so Assign Single Review still can't create a
-- submission review that is missing, for anyone. get_grading_progress_for_assignment stays
-- instructor-only, and its tab is shown only to instructors.
--
-- Deploy (charts/pawtograder/images/migrations/migrate.sh) runs this file with
-- psql --single-transaction, so SET LOCAL lasts until it commits. The policy and trigger changes take
-- locks on review_assignments and review_assignment_rubric_parts; give up after 5 seconds rather
-- than queue behind a long transaction.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1a. bulk_update_review_assignment_due_dates
-- ---------------------------------------------------------------------------------------------
-- From 20260413120000_bulk_update_review_assignment_due_dates.sql, its only definition. Only the
-- authorization check changes.
CREATE OR REPLACE FUNCTION public.bulk_update_review_assignment_due_dates(
    p_class_id bigint,
    p_assignment_id bigint,
    p_rubric_id bigint,
    p_due_date timestamp with time zone,
    p_only_incomplete boolean DEFAULT true
) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path TO 'public'
AS $$
DECLARE
    v_updated integer := 0;
BEGIN
    -- Authorization (#1010): manage_review_assignments in the class, as bulk_assign_reviews checks
    -- it. IS NOT TRUE refuses a NULL class id too.
    IF (p_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))) IS NOT TRUE THEN
        RAISE EXCEPTION 'Access denied: manage_review_assignments capability required'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.assignments
        WHERE id = p_assignment_id AND class_id = p_class_id
    ) THEN
        RAISE EXCEPTION 'Assignment % not found in class %', p_assignment_id, p_class_id;
    END IF;

    IF p_rubric_id IS NULL THEN
        RAISE EXCEPTION 'p_rubric_id is required';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.rubrics
        WHERE id = p_rubric_id AND assignment_id = p_assignment_id AND class_id = p_class_id
    ) THEN
        RAISE EXCEPTION 'Rubric % not found for assignment %', p_rubric_id, p_assignment_id;
    END IF;

    UPDATE public.review_assignments ra
    SET due_date = p_due_date
    WHERE ra.id IN (
        SELECT ra2.id
        FROM public.review_assignments ra2
        LEFT JOIN public.submission_reviews sr ON sr.id = ra2.submission_review_id
        WHERE ra2.class_id = p_class_id
          AND ra2.assignment_id = p_assignment_id
          AND ra2.rubric_id = p_rubric_id
          AND (
              NOT p_only_incomplete
              OR (ra2.completed_at IS NULL AND sr.completed_at IS NULL)
          )
    );

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'updated', v_updated
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_update_review_assignment_due_dates(bigint, bigint, bigint, timestamp with time zone, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_update_review_assignment_due_dates(bigint, bigint, bigint, timestamp with time zone, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 1b. clear_unfinished_review_assignments
-- ---------------------------------------------------------------------------------------------
-- From 20250919005007_bulk-assignment-via-rpc.sql, its only definition. Only the authorization
-- check changes. The EXCEPTION handler at the end still reports a refusal in the result
-- (success false, error_code 42501) instead of raising it.
CREATE OR REPLACE FUNCTION public.clear_unfinished_review_assignments(
    p_class_id bigint,
    p_assignment_id bigint,
    p_rubric_id bigint,
    p_rubric_part_ids bigint[] DEFAULT NULL,
    p_class_section_ids bigint[] DEFAULT NULL,
    p_lab_section_ids bigint[] DEFAULT NULL,
    p_student_tag_filters jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_result jsonb := jsonb_build_object('success', true);
    v_assignment record;
    v_assignments_deleted integer := 0;
    v_parts_deleted integer := 0;
    v_assignment_ids bigint[];
BEGIN
    -- Authorization (#1010): manage_review_assignments in the class, as bulk_assign_reviews checks
    -- it. IS NOT TRUE refuses a NULL class id too.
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

    -- Get IDs of unfinished review assignments to delete, applying all filters
    SELECT ARRAY(
        SELECT DISTINCT ra.id
        FROM public.review_assignments ra
        LEFT JOIN public.review_assignment_rubric_parts rarp ON ra.id = rarp.review_assignment_id
        JOIN public.submissions s ON ra.submission_id = s.id
        LEFT JOIN public.assignment_groups ag ON s.assignment_group_id = ag.id
        LEFT JOIN public.assignment_groups_members agm ON ag.id = agm.assignment_group_id
        WHERE ra.assignment_id = p_assignment_id
          AND ra.rubric_id = p_rubric_id
          AND ra.class_id = p_class_id
          AND ra.completed_at IS NULL
          -- Rubric parts filter
          AND (
              p_rubric_part_ids IS NULL
              OR array_length(p_rubric_part_ids, 1) = 0
              OR (
                  -- Either no specific parts assigned (whole rubric)
                  (NOT EXISTS (
                      SELECT 1 FROM public.review_assignment_rubric_parts
                      WHERE review_assignment_id = ra.id
                  ))
                  OR
                  -- Or has specific parts that overlap with the selected parts to clear
                  (rarp.rubric_part_id = ANY(p_rubric_part_ids))
              )
          )
          -- Class section filter
          AND (
              p_class_section_ids IS NULL
              OR array_length(p_class_section_ids, 1) = 0
              OR EXISTS (
                  SELECT 1 FROM public.user_roles ur
                  WHERE ur.class_id = p_class_id
                    AND ur.class_section_id = ANY(p_class_section_ids)
                    AND (
                        ur.private_profile_id = s.profile_id
                        OR ur.private_profile_id = agm.profile_id
                    )
              )
          )
          -- Lab section filter
          AND (
              p_lab_section_ids IS NULL
              OR array_length(p_lab_section_ids, 1) = 0
              OR EXISTS (
                  SELECT 1 FROM public.user_roles ur
                  WHERE ur.class_id = p_class_id
                    AND ur.lab_section_id = ANY(p_lab_section_ids)
                    AND (
                        ur.private_profile_id = s.profile_id
                        OR ur.private_profile_id = agm.profile_id
                    )
              )
          )
          -- Student tags filter
          AND (
              p_student_tag_filters IS NULL
              OR EXISTS (
                  SELECT 1 FROM public.tags t
                  WHERE t.class_id = p_class_id
                    AND (
                        t.profile_id = s.profile_id
                        OR t.profile_id = agm.profile_id
                    )
                    AND EXISTS (
                        SELECT 1 FROM jsonb_array_elements(p_student_tag_filters) AS tag_filter
                        WHERE t.name = (tag_filter->>'name')::text
                          AND t.color = (tag_filter->>'color')::text
                    )
              )
          )
    ) INTO v_assignment_ids;

    -- Delete review assignment rubric parts first (foreign key constraint)
    IF array_length(v_assignment_ids, 1) > 0 THEN
        DELETE FROM public.review_assignment_rubric_parts
        WHERE review_assignment_id = ANY(v_assignment_ids);

        GET DIAGNOSTICS v_parts_deleted = ROW_COUNT;

        -- Delete the review assignments
        DELETE FROM public.review_assignments
        WHERE id = ANY(v_assignment_ids);

        GET DIAGNOSTICS v_assignments_deleted = ROW_COUNT;
    END IF;

    -- Build result
    v_result := jsonb_build_object(
        'success', true,
        'assignments_deleted', v_assignments_deleted,
        'parts_deleted', v_parts_deleted,
        'message', format('Cleared %s unfinished review assignments and %s rubric parts',
                         v_assignments_deleted, v_parts_deleted)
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

REVOKE ALL ON FUNCTION public.clear_unfinished_review_assignments(bigint, bigint, bigint, bigint[], bigint[], bigint[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.clear_unfinished_review_assignments(bigint, bigint, bigint, bigint[], bigint[], bigint[], jsonb) TO authenticated, service_role;

-- The comment's last line said "Requires instructor role for the class."
COMMENT ON FUNCTION public.clear_unfinished_review_assignments(bigint, bigint, bigint, bigint[], bigint[], bigint[], jsonb) IS
'Clears all unfinished review assignments for a given assignment/rubric pair, with comprehensive filtering options.
Only deletes assignments where completed_at IS NULL. Filters can be applied for:
- rubric_part_ids: specific rubric parts (clears assignments with those parts or whole-rubric assignments)
- class_section_ids: only assignments for students in specified class sections
- lab_section_ids: only assignments for students in specified lab sections
- student_tag_filters: only assignments for students with specified tags (jsonb array of {name, color} objects)
Requires manage_review_assignments in the class.';

-- ---------------------------------------------------------------------------------------------
-- 2. review_assignments INSERT and UPDATE
-- ---------------------------------------------------------------------------------------------
-- The two instructor-only policies 20261108120000_review_assignments_by_capability.sql made.
DROP POLICY IF EXISTS "Instructors can create review assignments" ON public.review_assignments;
DROP POLICY IF EXISTS "Instructors can update review assignments" ON public.review_assignments;
DROP POLICY IF EXISTS "Review assignment managers can create review assignments" ON public.review_assignments;
DROP POLICY IF EXISTS "Review assignment managers can update review assignments" ON public.review_assignments;

CREATE POLICY "Review assignment managers can create review assignments"
ON public.review_assignments
FOR INSERT TO authenticated
WITH CHECK (class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')));

CREATE POLICY "Review assignment managers can update review assignments"
ON public.review_assignments
FOR UPDATE TO authenticated
USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')))
WITH CHECK (class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')));

-- ---------------------------------------------------------------------------------------------
-- 3. review_assignment_rubric_parts INSERT, UPDATE and DELETE
-- ---------------------------------------------------------------------------------------------
-- The instructor-only FOR ALL policy from 20250512213308_add_rls_policies_for_reviews.sql (inlined
-- in 20250917002948_optimize-submission-rls.sql). Its SELECT half is covered by "Review assignment
-- managers can view rubric parts", which instructors pass.
DROP POLICY IF EXISTS "Instructors can manage review assignment rubric parts" ON public.review_assignment_rubric_parts;
DROP POLICY IF EXISTS "Review assignment managers can create rubric parts" ON public.review_assignment_rubric_parts;
DROP POLICY IF EXISTS "Review assignment managers can update rubric parts" ON public.review_assignment_rubric_parts;
DROP POLICY IF EXISTS "Review assignment managers can delete rubric parts" ON public.review_assignment_rubric_parts;

CREATE POLICY "Review assignment managers can create rubric parts"
ON public.review_assignment_rubric_parts
FOR INSERT TO authenticated
WITH CHECK (
  class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
  AND EXISTS (
    SELECT 1
    FROM public.review_assignments ra
    WHERE ra.id = review_assignment_rubric_parts.review_assignment_id
      AND ra.class_id = review_assignment_rubric_parts.class_id
  )
);

CREATE POLICY "Review assignment managers can update rubric parts"
ON public.review_assignment_rubric_parts
FOR UPDATE TO authenticated
USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')))
WITH CHECK (
  class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
  AND EXISTS (
    SELECT 1
    FROM public.review_assignments ra
    WHERE ra.id = review_assignment_rubric_parts.review_assignment_id
      AND ra.class_id = review_assignment_rubric_parts.class_id
  )
);

CREATE POLICY "Review assignment managers can delete rubric parts"
ON public.review_assignment_rubric_parts
FOR DELETE TO authenticated
USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')));

-- ---------------------------------------------------------------------------------------------
-- 4. The assignee rule on direct writes
-- ---------------------------------------------------------------------------------------------
-- The checks, in the order the header lists them. p_target_changed is false only for an UPDATE
-- that changes the assignee and nothing about what the row is for; then the row's submission,
-- rubric and review are not checked again, so a row made before this migration can still be
-- handed to another grader.
CREATE OR REPLACE FUNCTION public._check_direct_review_assignment_write(
  p_class_id bigint,
  p_assignment_id bigint,
  p_submission_id bigint,
  p_rubric_id bigint,
  p_submission_review_id bigint,
  p_assignee_profile_id uuid,
  p_target_changed boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_submission_assignment_id bigint;
  v_submission_profile_id uuid;
  v_submission_group_id bigint;
BEGIN
  -- First, so a caller without the capability learns nothing from the checks below.
  IF (p_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))) IS NOT TRUE THEN
    RAISE EXCEPTION 'Assigning or moving a review needs the manage_review_assignments capability in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_target_changed IS NOT FALSE THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.submissions s
      WHERE s.id = p_submission_id AND s.assignment_id = p_assignment_id AND s.class_id = p_class_id
    ) THEN
      RAISE EXCEPTION 'A review assignment''s submission must be a submission of its assignment in its class'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.rubrics r
      WHERE r.id = p_rubric_id AND r.assignment_id = p_assignment_id AND r.class_id = p_class_id
    ) THEN
      RAISE EXCEPTION 'A review assignment''s rubric must be a rubric of its assignment'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.submission_reviews sr
      WHERE sr.id = p_submission_review_id
        AND sr.submission_id = p_submission_id
        AND sr.rubric_id = p_rubric_id
        AND sr.class_id = p_class_id
    ) THEN
      RAISE EXCEPTION 'A review assignment''s submission review must be the review of its submission for its rubric'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  -- bulk_assign_reviews' rule: IS NOT TRUE refuses a NULL assignee too.
  IF (p_assignee_profile_id = ANY (public._class_review_assignee_profile_ids(p_class_id))) IS NOT TRUE THEN
    RAISE EXCEPTION 'This assignee can''t be given reviews: they need an active grader or instructor role in the class that holds grade_submissions'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Group membership is per assignment, so read it for the submission's own assignment.
  SELECT s.assignment_id, s.profile_id, s.assignment_group_id
  INTO v_submission_assignment_id, v_submission_profile_id, v_submission_group_id
  FROM public.submissions s
  WHERE s.id = p_submission_id;

  IF p_assignee_profile_id = ANY (public._submission_conflicted_grader_profile_ids(
    p_class_id, v_submission_assignment_id, v_submission_profile_id, v_submission_group_id
  )) THEN
    RAISE EXCEPTION 'This assignee has a grading conflict with the submission''s student or a member of its group'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;

-- The trigger below runs as the signed-in user, so authenticated needs EXECUTE. service_role keeps
-- its default.
REVOKE ALL ON FUNCTION public._check_direct_review_assignment_write(bigint, bigint, bigint, bigint, bigint, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._check_direct_review_assignment_write(bigint, bigint, bigint, bigint, bigint, uuid, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.review_assignments_direct_write_rules()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_target_changed boolean;
BEGIN
  -- Only statements run by a signed-in user. SECURITY DEFINER functions run as their owner, the
  -- cron engine as postgres and the service role as service_role, so none of them reaches the
  -- checks.
  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_target_changed := true;
  ELSE
    v_target_changed := (NEW.class_id, NEW.assignment_id, NEW.submission_id, NEW.rubric_id, NEW.submission_review_id)
      IS DISTINCT FROM (OLD.class_id, OLD.assignment_id, OLD.submission_id, OLD.rubric_id, OLD.submission_review_id);
    -- The edit dialog sends the assignee with every save; an unchanged one is not checked again.
    IF NOT v_target_changed AND NEW.assignee_profile_id IS NOT DISTINCT FROM OLD.assignee_profile_id THEN
      RETURN NEW;
    END IF;
  END IF;

  PERFORM public._check_direct_review_assignment_write(
    NEW.class_id,
    NEW.assignment_id,
    NEW.submission_id,
    NEW.rubric_id,
    NEW.submission_review_id,
    NEW.assignee_profile_id,
    v_target_changed
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.review_assignments_direct_write_rules() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS review_assignments_direct_write_rules ON public.review_assignments;
CREATE TRIGGER review_assignments_direct_write_rules
BEFORE INSERT OR UPDATE OF assignee_profile_id, class_id, assignment_id, submission_id, rubric_id, submission_review_id
ON public.review_assignments
FOR EACH ROW EXECUTE FUNCTION public.review_assignments_direct_write_rules();
