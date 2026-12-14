-- Group grading: an assign-to-student rubric part needs a decision (a student, or Skip) before the
-- review completes.
--
-- An `is_assign_to_student` rubric part is graded for one student, chosen per review in
-- `submission_reviews.rubric_part_student_assignments` ({part_id: profile_id}). The completion
-- validators have treated a part with no entry (missing key or '') as skipped: its required checks
-- and criteria were not enforced and the review completed. On a group submission that is wrong. The
-- part's points still count in `total_score` but land in no student's per-student total, so a
-- released group grade silently drops a part for every member.
--
-- Product decision: on a GROUP submission (`submissions.assignment_group_id IS NOT NULL`) a grading
-- review is not completable while any assign-to-student part in scope has no decision. The grading
-- sidebar's dropdown offers the group members and "Skip"; the patch RPC stores Skip as the part's key
-- with a JSON null value. So:
--   key missing, or ''   not decided yet          blocks completion
--   key present, null    Skip: applies to no one  allowed; the part awards nobody, checks not required
--   key present, uuid    that student             allowed while the student is a group member;
--                                                 blocks once they leave the group (the part would
--                                                 otherwise award nobody in the group)
-- The rule applies to staff review rounds only (every round but `self-review`). A self-review's
-- reviewer is a student who may not be offered the choice, and must not be left with a review they
-- cannot complete; there the part keeps its old behavior (no decision = awards nobody).
-- Before this, the dropdown displayed "Skip" when the key was missing, so a grader who meant to skip
-- often never touched it. Prod (2026-11-30): 110 completed group reviews have a missing key, all from
-- April-May 2026 and none with comments on the part; they are left as they are (the block applies
-- only when a review moves to completed). 5 open reviews on active submissions will need a choice. On a
-- non-group submission the part belongs to the sole submitter (`submissions.profile_id`; the
-- per-student score SQL attributes it to them), so nothing is blocked, and the part is no longer
-- skipped: its required checks and min/max criteria are enforced exactly as for an assigned part.
-- (The *_for_uncovered helpers do not read the assignment map; they change only for the NULL
-- comment target fallback.)
--
-- Scope follows the existing rules:
--
--   * `validate_review_assignment_completion` (BEFORE trigger on review_assignments) checks the
--     parts in the review assignment's scope (`review_assignment_rubric_parts`, or every part when
--     it has none) and reports them in their own, first section of the exception, because applying
--     checks cannot clear it;
--   * `_submission_review_is_completable` (used by check_grading_completion_eligibility and
--     complete_eligible_grading_reviews, the "Mark all complete" RPCs) checks every part;
--   * `check_and_complete_submission_review` (auto-complete when the last review assignment
--     completes) checks every part, including ones no review assignment covered. It cannot raise,
--     so it leaves the submission review open and emits a warning, as it does for its other
--     blocking cases;
--   * a new BEFORE UPDATE trigger on submission_reviews covers the remaining path, a direct
--     `completed_at` update (the toolbar's "Complete Review" button on a review with no open
--     review assignments). Nothing validated that path server-side before; this trigger enforces
--     only the assign-to-student rule, not required checks.
--
-- Every per-student comparison in these validators, and in the three *_for_uncovered helpers
-- redefined at the end, treats a NULL comment target on a submission without a group as the
-- submitter's, matching the score recompute in 20261213120100 (see the last section).
--
-- The three redefined functions are copied verbatim from
-- 20260811130100_per_student_completion_fails_closed.sql (still their current definitions) with
-- only the additions above. No data repair is needed (see the prod counts above). Behavior for
-- rubrics without assign-to-student parts, and for group submissions whose assign-to-student parts
-- all have a student or Skip, is unchanged.

-- Names of the assign-to-student parts that block completion. Empty unless the submission is a
-- group submission. p_part_ids NULL or empty = every part of the rubric is in scope.
-- p_assignments is passed in (not read from submission_reviews) so a BEFORE trigger can check the
-- row being written.
CREATE OR REPLACE FUNCTION public._unassigned_assign_to_student_parts(
  p_submission_id bigint,
  p_rubric_id bigint,
  p_assignments jsonb,
  p_part_ids bigint[]
)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT COALESCE(
    array_agg(COALESCE(NULLIF(btrim(rp.name), ''), 'Part #' || rp.id::text) ORDER BY rp.ordinal, rp.id),
    ARRAY[]::text[]
  )
  FROM public.submissions s
  JOIN public.rubrics rb ON rb.id = p_rubric_id
  JOIN public.rubric_parts rp ON rp.rubric_id = p_rubric_id
  WHERE s.id = p_submission_id
    AND s.assignment_group_id IS NOT NULL
    -- Staff rounds only. A self-review's reviewer is a student, and the sidebar offers the
    -- member/Skip choice only to staff and to an assignee it lists, so a student could be left
    -- with a review they cannot complete. The part simply awards nobody in that round.
    AND rb.review_round IS DISTINCT FROM 'self-review'::public.review_round
    AND rp.is_assign_to_student
    AND (
      p_part_ids IS NULL
      OR COALESCE(array_length(p_part_ids, 1), 0) = 0
      OR rp.id = ANY (p_part_ids)
    )
    -- Not decided: key missing, or a value that is not a current group member ('' or a student
    -- who has since left the group, whose part would otherwise award nobody). A JSON null value is
    -- an explicit Skip.
    AND (
      NOT (COALESCE(p_assignments, '{}'::jsonb) ? rp.id::text)
      OR (
        jsonb_typeof(p_assignments -> rp.id::text) <> 'null'
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(public._grade_targets_for_submission(s.id)) AS t(profile_id)
          WHERE t.profile_id::text = p_assignments ->> rp.id::text
        )
      )
    );
$$;

COMMENT ON FUNCTION public._unassigned_assign_to_student_parts(bigint, bigint, jsonb, bigint[]) IS
  'Names of is_assign_to_student rubric parts with no valid decision in the given rubric_part_student_assignments map (key missing, empty string, or a profile that is not a current group member; a JSON null value is an explicit Skip and does not count), for a group submission on a rubric outside the self-review round (empty otherwise). p_part_ids NULL/empty = all parts of the rubric.';

REVOKE ALL ON FUNCTION public._unassigned_assign_to_student_parts(bigint, bigint, jsonb, bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._unassigned_assign_to_student_parts(bigint, bigint, jsonb, bigint[]) TO service_role;

-- One wording for the exception, the auto-complete warning and the direct-completion trigger.
CREATE OR REPLACE FUNCTION public._unassigned_assign_to_student_message(p_part_names text[])
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $$
  SELECT 'Choose a group member, or Skip, for: ' || array_to_string(p_part_names, ', ') ||
    '. These rubric parts are graded for one student. Pick the student who earns each part, or ' ||
    'choose Skip if it applies to no one, then complete the review.';
$$;

REVOKE ALL ON FUNCTION public._unassigned_assign_to_student_message(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._unassigned_assign_to_student_message(text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.validate_review_assignment_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submission_review_id bigint;
  v_rubric_id bigint;
  v_submission_id bigint;
  v_assigned_part_ids bigint[];
  v_assignments jsonb;
  v_targets uuid[];
  v_missing_checks text[] := ARRAY[]::text[];
  v_missing_criteria text[] := ARRAY[]::text[];
  v_exceeding_max text[] := ARRAY[]::text[];
  v_unverifiable text[] := ARRAY[]::text[];
  v_unassigned_parts text[] := ARRAY[]::text[];
  v_error_message text;
  v_check_record record;
  v_criteria_record record;
  v_val text;
  i int;
  v_target uuid;
  v_has_comment boolean;
  v_count int;
  v_num_targets int;
  v_is_group boolean;
  v_sole_target uuid;
BEGIN
  v_submission_review_id := NEW.submission_review_id;
  v_rubric_id := NEW.rubric_id;

  IF v_submission_review_id IS NULL OR v_rubric_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT sr.submission_id, COALESCE(sr.rubric_part_student_assignments, '{}'::jsonb)
  INTO v_submission_id, v_assignments
  FROM public.submission_reviews sr
  WHERE sr.id = v_submission_review_id;

  IF v_submission_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_targets := public._grade_targets_for_submission(v_submission_id);
  v_num_targets := COALESCE(array_length(v_targets, 1), 0);
  SELECT s.assignment_group_id IS NOT NULL,
         CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END
  INTO v_is_group, v_sole_target
  FROM public.submissions s
  WHERE s.id = v_submission_id;
  v_is_group := COALESCE(v_is_group, false);

  SELECT ARRAY_AGG(rubric_part_id) INTO v_assigned_part_ids
  FROM public.review_assignment_rubric_parts
  WHERE review_assignment_id = NEW.id;

  -- Group submission: an assign-to-student part in this review assignment's scope must name its
  -- student before the assignment can be completed. Its points otherwise go to nobody.
  v_unassigned_parts := public._unassigned_assign_to_student_parts(
    v_submission_id, v_rubric_id, v_assignments, v_assigned_part_ids
  );

  FOR v_check_record IN
    SELECT rc.id AS check_id,
           rc.name AS check_name,
           rcrit.id AS criteria_id,
           rcrit.rubric_part_id AS part_id,
           rp.is_individual_grading,
           rp.is_assign_to_student
    FROM public.rubric_checks rc
    INNER JOIN public.rubric_criteria rcrit ON rc.rubric_criteria_id = rcrit.id
    INNER JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
    WHERE rc.rubric_id = v_rubric_id
      AND rc.is_required = true
      AND (
        v_assigned_part_ids IS NULL
        OR array_length(v_assigned_part_ids, 1) IS NULL
        OR array_length(v_assigned_part_ids, 1) = 0
        OR rcrit.rubric_part_id = ANY (v_assigned_part_ids)
      )
  LOOP
    -- Unassigned is skipped only on a group submission (where it blocks completion above).
    -- On a solo submission the part is the submitter's, so its requirements apply.
    IF v_check_record.is_assign_to_student AND v_is_group THEN
      v_val := v_assignments ->> v_check_record.part_id::text;
      IF v_val IS NULL OR v_val = '' THEN
        CONTINUE;
      END IF;
    END IF;

    IF v_check_record.is_individual_grading AND v_num_targets > 0 THEN
      FOR i IN 1..v_num_targets LOOP
        v_target := v_targets[i];
        SELECT EXISTS (
          SELECT 1 FROM public.submission_comments sc
          WHERE sc.submission_review_id = v_submission_review_id
            AND sc.rubric_check_id = v_check_record.check_id
            AND sc.deleted_at IS NULL
            AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
          UNION ALL
          SELECT 1 FROM public.submission_file_comments sfc
          WHERE sfc.submission_review_id = v_submission_review_id
            AND sfc.rubric_check_id = v_check_record.check_id
            AND sfc.deleted_at IS NULL
            AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
          UNION ALL
          SELECT 1 FROM public.submission_artifact_comments sac
          WHERE sac.submission_review_id = v_submission_review_id
            AND sac.rubric_check_id = v_check_record.check_id
            AND sac.deleted_at IS NULL
            AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
        ) INTO v_has_comment;
        IF NOT v_has_comment THEN
          v_missing_checks := array_append(v_missing_checks, v_check_record.check_name);
          EXIT;
        END IF;
      END LOOP;
    ELSIF v_check_record.is_individual_grading THEN
      -- FAIL CLOSED: per-student grading with no students to grade. This used to accept any single
      -- comment on the check, which let one comment stand in for a whole group.
      v_unverifiable := array_append(v_unverifiable, v_check_record.check_name);
    ELSE
      SELECT EXISTS (
        SELECT 1 FROM public.submission_comments sc
        WHERE sc.submission_review_id = v_submission_review_id
          AND sc.rubric_check_id = v_check_record.check_id
          AND sc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM public.submission_file_comments sfc
        WHERE sfc.submission_review_id = v_submission_review_id
          AND sfc.rubric_check_id = v_check_record.check_id
          AND sfc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM public.submission_artifact_comments sac
        WHERE sac.submission_review_id = v_submission_review_id
          AND sac.rubric_check_id = v_check_record.check_id
          AND sac.deleted_at IS NULL
      ) INTO v_has_comment;
      IF NOT v_has_comment THEN
        v_missing_checks := array_append(v_missing_checks, v_check_record.check_name);
      END IF;
    END IF;
  END LOOP;

  FOR v_criteria_record IN
    SELECT
      rcrit.id,
      rcrit.name,
      rcrit.min_checks_per_submission,
      rcrit.max_checks_per_submission,
      rcrit.rubric_part_id AS part_id,
      rp.is_individual_grading,
      rp.is_assign_to_student
    FROM public.rubric_criteria rcrit
    INNER JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
    WHERE rcrit.rubric_id = v_rubric_id
      AND (
        v_assigned_part_ids IS NULL
        OR array_length(v_assigned_part_ids, 1) IS NULL
        OR array_length(v_assigned_part_ids, 1) = 0
        OR rcrit.rubric_part_id = ANY (v_assigned_part_ids)
      )
  LOOP
    -- Unassigned is skipped only on a group submission (where it blocks completion above).
    -- On a solo submission the part is the submitter's, so its requirements apply.
    IF v_criteria_record.is_assign_to_student AND v_is_group THEN
      v_val := v_assignments ->> v_criteria_record.part_id::text;
      IF v_val IS NULL OR v_val = '' THEN
        CONTINUE;
      END IF;
    END IF;

    IF v_criteria_record.is_individual_grading AND v_num_targets > 0 THEN
      FOR i IN 1..v_num_targets LOOP
        v_target := v_targets[i];
        SELECT COALESCE(
          (
            SELECT COUNT(DISTINCT rc2.id)
            FROM public.rubric_checks rc2
            WHERE rc2.rubric_criteria_id = v_criteria_record.id
              AND EXISTS (
                SELECT 1 FROM public.submission_comments sc
                WHERE sc.submission_review_id = v_submission_review_id
                  AND sc.rubric_check_id = rc2.id
                  AND sc.deleted_at IS NULL
                  AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
                UNION ALL
                SELECT 1 FROM public.submission_file_comments sfc
                WHERE sfc.submission_review_id = v_submission_review_id
                  AND sfc.rubric_check_id = rc2.id
                  AND sfc.deleted_at IS NULL
                  AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
                UNION ALL
                SELECT 1 FROM public.submission_artifact_comments sac
                WHERE sac.submission_review_id = v_submission_review_id
                  AND sac.rubric_check_id = rc2.id
                  AND sac.deleted_at IS NULL
                  AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
              )
          ),
          0
        ) INTO v_count;

        IF v_criteria_record.min_checks_per_submission IS NOT NULL
           AND v_count < v_criteria_record.min_checks_per_submission THEN
          v_missing_criteria := array_append(
            v_missing_criteria,
            v_criteria_record.name || ' (need ' || v_criteria_record.min_checks_per_submission ||
            ', have ' || v_count || ' per student)'
          );
        END IF;

        IF v_criteria_record.max_checks_per_submission IS NOT NULL
           AND v_count > v_criteria_record.max_checks_per_submission THEN
          v_exceeding_max := array_append(
            v_exceeding_max,
            v_criteria_record.name || ' (max ' || v_criteria_record.max_checks_per_submission ||
            ', have ' || v_count || ' per student)'
          );
        END IF;
      END LOOP;
    ELSIF v_criteria_record.is_individual_grading THEN
      -- FAIL CLOSED: per-student grading with no students to grade. The submission-wide count that
      -- used to be applied here answers a different question than a per-student bound, so a
      -- per-student min or max cannot be verified at all. With neither bound set there is nothing
      -- per-student to verify and the criterion is ignored, as before.
      IF v_criteria_record.min_checks_per_submission IS NOT NULL
         OR v_criteria_record.max_checks_per_submission IS NOT NULL THEN
        v_unverifiable := array_append(
          v_unverifiable,
          v_criteria_record.name || ' (per-student check count)'
        );
      END IF;
    ELSE
      SELECT COALESCE(
        (
          SELECT COUNT(DISTINCT rc2.id)
          FROM public.rubric_checks rc2
          WHERE rc2.rubric_criteria_id = v_criteria_record.id
            AND EXISTS (
              SELECT 1 FROM public.submission_comments sc
              WHERE sc.submission_review_id = v_submission_review_id
                AND sc.rubric_check_id = rc2.id
                AND sc.deleted_at IS NULL
              UNION ALL
              SELECT 1 FROM public.submission_file_comments sfc
              WHERE sfc.submission_review_id = v_submission_review_id
                AND sfc.rubric_check_id = rc2.id
                AND sfc.deleted_at IS NULL
              UNION ALL
              SELECT 1 FROM public.submission_artifact_comments sac
              WHERE sac.submission_review_id = v_submission_review_id
                AND sac.rubric_check_id = rc2.id
                AND sac.deleted_at IS NULL
            )
        ),
        0
      ) INTO v_count;

      IF v_criteria_record.min_checks_per_submission IS NOT NULL
         AND v_count < v_criteria_record.min_checks_per_submission THEN
        v_missing_criteria := array_append(
          v_missing_criteria,
          v_criteria_record.name || ' (need ' || v_criteria_record.min_checks_per_submission ||
          ', have ' || v_count || ')'
        );
      END IF;

      IF v_criteria_record.max_checks_per_submission IS NOT NULL
         AND v_count > v_criteria_record.max_checks_per_submission THEN
        v_exceeding_max := array_append(
          v_exceeding_max,
          v_criteria_record.name || ' (max ' || v_criteria_record.max_checks_per_submission ||
          ', have ' || v_count || ')'
        );
      END IF;
    END IF;
  END LOOP;

  IF COALESCE(array_length(v_missing_checks, 1), 0) > 0
     OR COALESCE(array_length(v_missing_criteria, 1), 0) > 0
     OR COALESCE(array_length(v_exceeding_max, 1), 0) > 0
     OR COALESCE(array_length(v_unverifiable, 1), 0) > 0
     OR COALESCE(array_length(v_unassigned_parts, 1), 0) > 0 THEN
    v_error_message := '';

    -- First, like the section below it: applying checks cannot clear this one.
    IF COALESCE(array_length(v_unassigned_parts, 1), 0) > 0 THEN
      v_error_message := v_error_message || public._unassigned_assign_to_student_message(v_unassigned_parts) || E'\n';
    END IF;

    -- Named first, and with the cause spelled out: no amount of grading clears this one, so an
    -- instructor needs to be told that the submission has no students rather than being handed a
    -- list of checks to apply.
    IF COALESCE(array_length(v_unverifiable, 1), 0) > 0 THEN
      v_error_message := v_error_message ||
        'Cannot verify per-student grading for: ' || array_to_string(v_unverifiable, ', ') ||
        '. This submission has no students to grade (its assignment group is empty), so there is ' ||
        'no one to require a per-student check for. Add the group''s member(s) back to the ' ||
        'assignment group, or turn off per-student grading for the rubric part, then complete the ' ||
        'review.' || E'\n';
    END IF;

    IF COALESCE(array_length(v_missing_checks, 1), 0) > 0 THEN
      v_error_message := v_error_message || 'Missing required checks: ' ||
        array_to_string(v_missing_checks, ', ') || E'\n';
    END IF;

    IF COALESCE(array_length(v_missing_criteria, 1), 0) > 0 THEN
      v_error_message := v_error_message || 'Missing required criteria: ' ||
        array_to_string(v_missing_criteria, ', ') || E'\n';
    END IF;

    IF COALESCE(array_length(v_exceeding_max, 1), 0) > 0 THEN
      v_error_message := v_error_message || 'Too many checks applied: ' ||
        array_to_string(v_exceeding_max, ', ');
    END IF;

    v_error_message := rtrim(v_error_message, E'\n');
    RAISE EXCEPTION '%', v_error_message;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.validate_review_assignment_completion() IS
  'Validates review assignment completion: required checks/criteria; per-student rules for is_individual_grading. On a group submission, an is_assign_to_student part in scope with no decision in rubric_part_student_assignments (neither a student nor Skip) blocks completion (first section of the exception); on a non-group submission such a part belongs to the submitter and its requirements are enforced. Fails closed when an is_individual_grading part has no students to grade (empty assignment group): per-student requirements are unsatisfiable and the exception names them and the empty group.';

CREATE OR REPLACE FUNCTION public._submission_review_is_completable(p_submission_review_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_rubric_id bigint;
  v_submission_id bigint;
  v_assignments jsonb;
  v_targets uuid[];
  v_check_record record;
  v_criteria_record record;
  v_val text;
  i int;
  v_target uuid;
  v_has_comment boolean;
  v_count int;
  v_num_targets int;
  v_is_group boolean;
  v_sole_target uuid;
BEGIN
  SELECT sr.rubric_id, sr.submission_id, COALESCE(sr.rubric_part_student_assignments, '{}'::jsonb)
  INTO v_rubric_id, v_submission_id, v_assignments
  FROM public.submission_reviews sr
  WHERE sr.id = p_submission_review_id;

  IF v_rubric_id IS NULL OR v_submission_id IS NULL THEN
    RETURN false;
  END IF;

  v_targets := public._grade_targets_for_submission(v_submission_id);
  v_num_targets := COALESCE(array_length(v_targets, 1), 0);
  SELECT s.assignment_group_id IS NOT NULL,
         CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END
  INTO v_is_group, v_sole_target
  FROM public.submissions s
  WHERE s.id = v_submission_id;
  v_is_group := COALESCE(v_is_group, false);

  -- Whole review: every assign-to-student part is in scope.
  IF COALESCE(array_length(
       public._unassigned_assign_to_student_parts(v_submission_id, v_rubric_id, v_assignments, NULL), 1
     ), 0) > 0 THEN
    RETURN false;
  END IF;

  FOR v_check_record IN
    SELECT rc.id AS check_id,
           rcrit.rubric_part_id AS part_id,
           rp.is_individual_grading,
           rp.is_assign_to_student
    FROM public.rubric_checks rc
    INNER JOIN public.rubric_criteria rcrit ON rc.rubric_criteria_id = rcrit.id
    INNER JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
    WHERE rc.rubric_id = v_rubric_id
      AND rc.is_required = true
  LOOP
    -- Unassigned is skipped only on a group submission (where it blocks completion above).
    -- On a solo submission the part is the submitter's, so its requirements apply.
    IF v_check_record.is_assign_to_student AND v_is_group THEN
      v_val := v_assignments ->> v_check_record.part_id::text;
      IF v_val IS NULL OR v_val = '' THEN
        CONTINUE;
      END IF;
    END IF;

    IF v_check_record.is_individual_grading AND v_num_targets > 0 THEN
      FOR i IN 1..v_num_targets LOOP
        v_target := v_targets[i];
        SELECT EXISTS (
          SELECT 1 FROM public.submission_comments sc
          WHERE sc.submission_review_id = p_submission_review_id
            AND sc.rubric_check_id = v_check_record.check_id
            AND sc.deleted_at IS NULL
            AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
          UNION ALL
          SELECT 1 FROM public.submission_file_comments sfc
          WHERE sfc.submission_review_id = p_submission_review_id
            AND sfc.rubric_check_id = v_check_record.check_id
            AND sfc.deleted_at IS NULL
            AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
          UNION ALL
          SELECT 1 FROM public.submission_artifact_comments sac
          WHERE sac.submission_review_id = p_submission_review_id
            AND sac.rubric_check_id = v_check_record.check_id
            AND sac.deleted_at IS NULL
            AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
        ) INTO v_has_comment;
        IF NOT v_has_comment THEN
          RETURN false;
        END IF;
      END LOOP;
    ELSIF v_check_record.is_individual_grading THEN
      -- FAIL CLOSED: per-student grading with no students to grade cannot be verified, so the
      -- review is not completable. This branch used to accept any single comment on the check.
      RETURN false;
    ELSE
      SELECT EXISTS (
        SELECT 1 FROM public.submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id
          AND sc.rubric_check_id = v_check_record.check_id
          AND sc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM public.submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id
          AND sfc.rubric_check_id = v_check_record.check_id
          AND sfc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM public.submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id
          AND sac.rubric_check_id = v_check_record.check_id
          AND sac.deleted_at IS NULL
      ) INTO v_has_comment;
      IF NOT v_has_comment THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  FOR v_criteria_record IN
    SELECT
      rcrit.id,
      rcrit.min_checks_per_submission,
      rcrit.max_checks_per_submission,
      rcrit.rubric_part_id AS part_id,
      rp.is_individual_grading,
      rp.is_assign_to_student
    FROM public.rubric_criteria rcrit
    INNER JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
    WHERE rcrit.rubric_id = v_rubric_id
  LOOP
    -- Unassigned is skipped only on a group submission (where it blocks completion above).
    -- On a solo submission the part is the submitter's, so its requirements apply.
    IF v_criteria_record.is_assign_to_student AND v_is_group THEN
      v_val := v_assignments ->> v_criteria_record.part_id::text;
      IF v_val IS NULL OR v_val = '' THEN
        CONTINUE;
      END IF;
    END IF;

    IF v_criteria_record.is_individual_grading AND v_num_targets > 0 THEN
      FOR i IN 1..v_num_targets LOOP
        v_target := v_targets[i];
        SELECT COALESCE(
          (
            SELECT COUNT(DISTINCT rc2.id)
            FROM public.rubric_checks rc2
            WHERE rc2.rubric_criteria_id = v_criteria_record.id
              AND EXISTS (
                SELECT 1 FROM public.submission_comments sc
                WHERE sc.submission_review_id = p_submission_review_id
                  AND sc.rubric_check_id = rc2.id
                  AND sc.deleted_at IS NULL
                  AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
                UNION ALL
                SELECT 1 FROM public.submission_file_comments sfc
                WHERE sfc.submission_review_id = p_submission_review_id
                  AND sfc.rubric_check_id = rc2.id
                  AND sfc.deleted_at IS NULL
                  AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
                UNION ALL
                SELECT 1 FROM public.submission_artifact_comments sac
                WHERE sac.submission_review_id = p_submission_review_id
                  AND sac.rubric_check_id = rc2.id
                  AND sac.deleted_at IS NULL
                  AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
              )
          ),
          0
        ) INTO v_count;

        IF v_criteria_record.min_checks_per_submission IS NOT NULL
           AND v_count < v_criteria_record.min_checks_per_submission THEN
          RETURN false;
        END IF;
        IF v_criteria_record.max_checks_per_submission IS NOT NULL
           AND v_count > v_criteria_record.max_checks_per_submission THEN
          RETURN false;
        END IF;
      END LOOP;
    ELSIF v_criteria_record.is_individual_grading THEN
      -- FAIL CLOSED: a per-student min/max on a submission with no students cannot be verified.
      -- This used to fall through to the submission-wide count below, which answers a different
      -- question. With neither bound set there is nothing per-student to verify.
      IF v_criteria_record.min_checks_per_submission IS NOT NULL
         OR v_criteria_record.max_checks_per_submission IS NOT NULL THEN
        RETURN false;
      END IF;
    ELSE
      SELECT COALESCE(
        (
          SELECT COUNT(DISTINCT rc2.id)
          FROM public.rubric_checks rc2
          WHERE rc2.rubric_criteria_id = v_criteria_record.id
            AND EXISTS (
              SELECT 1 FROM public.submission_comments sc
              WHERE sc.submission_review_id = p_submission_review_id
                AND sc.rubric_check_id = rc2.id
                AND sc.deleted_at IS NULL
              UNION ALL
              SELECT 1 FROM public.submission_file_comments sfc
              WHERE sfc.submission_review_id = p_submission_review_id
                AND sfc.rubric_check_id = rc2.id
                AND sfc.deleted_at IS NULL
              UNION ALL
              SELECT 1 FROM public.submission_artifact_comments sac
              WHERE sac.submission_review_id = p_submission_review_id
                AND sac.rubric_check_id = rc2.id
                AND sac.deleted_at IS NULL
            )
        ),
        0
      ) INTO v_count;

      IF v_criteria_record.min_checks_per_submission IS NOT NULL
         AND v_count < v_criteria_record.min_checks_per_submission THEN
        RETURN false;
      END IF;
      IF v_criteria_record.max_checks_per_submission IS NOT NULL
         AND v_count > v_criteria_record.max_checks_per_submission THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public._submission_review_is_completable(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._submission_review_is_completable(bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.check_and_complete_submission_review()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  target_submission_review_id bigint;
  target_rubric_id bigint;
  completing_user_id uuid;
  completing_review_assignment_id bigint;
  current_assignment_part_ids bigint[];
  covered_part_ids bigint[];
  has_blocking_uncovered_parts boolean := false;
  v_submission_id bigint;
  v_assignments jsonb;
  v_targets uuid[];
  v_num_targets int;
  v_is_group boolean;
  v_unassigned_parts text[] := ARRAY[]::text[];
BEGIN
  IF OLD.completed_at IS NOT NULL OR NEW.completed_at IS NULL THEN
    RETURN NEW;
  END IF;

  target_submission_review_id := NEW.submission_review_id;
  completing_user_id := NEW.completed_by;
  completing_review_assignment_id := NEW.id;

  -- Acquire the review row lock before the advisory lock, matching direct submission_reviews
  -- UPDATEs (which fire _recompute_submission_review_on_complete_or_release) and
  -- lock_submission_review_for_comment so concurrent completion and grading cannot deadlock.
  PERFORM 1 FROM public.submission_reviews WHERE id = target_submission_review_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(target_submission_review_id);

  SELECT rubric_id INTO target_rubric_id
  FROM submission_reviews
  WHERE id = target_submission_review_id;

  IF NOT FOUND THEN
    RAISE WARNING 'submission_review with id % does not exist', target_submission_review_id;
    RETURN NEW;
  END IF;

  IF target_rubric_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT sr.submission_id, COALESCE(sr.rubric_part_student_assignments, '{}'::jsonb)
  INTO v_submission_id, v_assignments
  FROM submission_reviews sr
  WHERE sr.id = target_submission_review_id;

  v_targets := public._grade_targets_for_submission(v_submission_id);
  v_num_targets := COALESCE(array_length(v_targets, 1), 0);
  SELECT s.assignment_group_id IS NOT NULL INTO v_is_group
  FROM public.submissions s
  WHERE s.id = v_submission_id;
  v_is_group := COALESCE(v_is_group, false);

  IF pg_trigger_depth() = 1 THEN
    SELECT array_agg(rubric_part_id ORDER BY rubric_part_id)
    INTO current_assignment_part_ids
    FROM review_assignment_rubric_parts
    WHERE review_assignment_id = completing_review_assignment_id;

    UPDATE review_assignments ra_target
    SET completed_at = NEW.completed_at,
        completed_by = completing_user_id
    WHERE ra_target.submission_review_id = target_submission_review_id
      AND ra_target.id != completing_review_assignment_id
      AND ra_target.completed_at IS NULL
      AND (
        (current_assignment_part_ids IS NULL)
        OR (
          current_assignment_part_ids IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM review_assignment_rubric_parts rarp
            WHERE rarp.review_assignment_id = ra_target.id
          )
          AND current_assignment_part_ids @> (
            SELECT array_agg(rarp.rubric_part_id)
            FROM review_assignment_rubric_parts rarp
            WHERE rarp.review_assignment_id = ra_target.id
          )
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM review_assignments ra
    WHERE ra.submission_review_id = target_submission_review_id
      AND ra.completed_at IS NULL
  ) THEN
    SELECT CASE
      WHEN EXISTS (
        SELECT 1
        FROM review_assignments ra
        WHERE ra.submission_review_id = target_submission_review_id
          AND NOT EXISTS (
            SELECT 1 FROM review_assignment_rubric_parts rarp
            WHERE rarp.review_assignment_id = ra.id
          )
      ) THEN NULL
      ELSE (
        SELECT array_agg(DISTINCT rarp.rubric_part_id)
        FROM review_assignments ra
        JOIN review_assignment_rubric_parts rarp ON rarp.review_assignment_id = ra.id
        WHERE ra.submission_review_id = target_submission_review_id
      )
    END INTO covered_part_ids;

    IF covered_part_ids IS NOT NULL THEN
      -- The helpers below now return false for an is_individual_grading part with zero grade
      -- targets, so an uncovered per-student requirement blocks completion instead of being
      -- satisfied by any one comment.
      SELECT EXISTS (
        SELECT 1
        FROM rubric_checks rc
        JOIN rubric_criteria rcrit ON rc.rubric_criteria_id = rcrit.id
        JOIN rubric_parts rp ON rcrit.rubric_part_id = rp.id
        WHERE rc.rubric_id = target_rubric_id
          AND rc.is_required = true
          AND rcrit.rubric_part_id IS NOT NULL
          AND NOT (rcrit.rubric_part_id = ANY (covered_part_ids))
          AND NOT (
            v_is_group
            AND rp.is_assign_to_student
            AND (
              (v_assignments ->> rcrit.rubric_part_id::text) IS NULL
              OR (v_assignments ->> rcrit.rubric_part_id::text) = ''
            )
          )
          AND NOT check_required_check_satisfied_for_uncovered(
            target_submission_review_id,
            rc.id,
            rp.is_individual_grading,
            v_targets,
            v_num_targets
          )
      ) INTO has_blocking_uncovered_parts;

      IF NOT has_blocking_uncovered_parts THEN
        SELECT EXISTS (
          SELECT 1
          FROM rubric_criteria rcrit
          JOIN rubric_parts rp ON rcrit.rubric_part_id = rp.id
          WHERE rcrit.rubric_id = target_rubric_id
            AND rcrit.rubric_part_id IS NOT NULL
            AND NOT (rcrit.rubric_part_id = ANY (covered_part_ids))
            AND NOT (
              v_is_group
              AND rp.is_assign_to_student
              AND (
                (v_assignments ->> rcrit.rubric_part_id::text) IS NULL
                OR (v_assignments ->> rcrit.rubric_part_id::text) = ''
              )
            )
            AND (
              (
                rcrit.min_checks_per_submission IS NOT NULL
                AND NOT criteria_min_satisfied_for_uncovered(
                  target_submission_review_id,
                  rcrit.id,
                  rcrit.min_checks_per_submission,
                  rp.is_individual_grading,
                  v_targets,
                  v_num_targets
                )
              )
              OR (
                rcrit.max_checks_per_submission IS NOT NULL
                AND NOT criteria_max_satisfied_for_uncovered(
                  target_submission_review_id,
                  rcrit.id,
                  rcrit.max_checks_per_submission,
                  rp.is_individual_grading,
                  v_targets,
                  v_num_targets
                )
              )
            )
        ) INTO has_blocking_uncovered_parts;
      END IF;
    END IF;

    -- Whole review: every assign-to-student part is in scope, including parts no review
    -- assignment covered (on a group submission the uncovered-part checks above skip unassigned ones).
    v_unassigned_parts := public._unassigned_assign_to_student_parts(
      v_submission_id, target_rubric_id, v_assignments, NULL
    );

    IF COALESCE(array_length(v_unassigned_parts, 1), 0) > 0 THEN
      -- Cannot raise (see below); leave the review open and say why.
      RAISE WARNING 'submission_review % left incomplete: %', target_submission_review_id,
        public._unassigned_assign_to_student_message(v_unassigned_parts);
    ELSIF NOT has_blocking_uncovered_parts THEN
      UPDATE submission_reviews
      SET
        completed_at = NEW.completed_at,
        completed_by = completing_user_id
      WHERE id = target_submission_review_id
        AND completed_at IS NULL;
    ELSIF v_num_targets = 0 AND EXISTS (
      SELECT 1
      FROM rubric_criteria rcrit
      JOIN rubric_parts rp ON rcrit.rubric_part_id = rp.id
      WHERE rcrit.rubric_id = target_rubric_id
        AND rp.is_individual_grading
    ) THEN
      -- This trigger cannot raise: the review assignment completion it fires on is legal, and the
      -- pre-existing contract for a blocking uncovered part is to leave the submission review open.
      -- But "no students to grade" is a data problem an instructor has to fix, so name it rather
      -- than leaving an unexplained incomplete review behind.
      RAISE WARNING 'submission_review % left incomplete: rubric % has per-student (is_individual_grading) parts but submission % has no students to grade (its assignment group is empty). Add the group member(s) back to the assignment group, or turn off per-student grading for the rubric part.',
        target_submission_review_id, target_rubric_id, v_submission_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.check_and_complete_submission_review() IS
  'On review_assignment completion: sibling completion, then submission_review if all assignments done and uncovered parts are non-blocking (individual/assign-to-student aware). Fails closed on an is_individual_grading part with no students to grade (empty assignment group), and on a group submission with an is_assign_to_student part that has no decision (neither a student nor Skip): the submission_review is left incomplete and a warning names the cause.';

-- Direct completion of a submission review (no review assignment involved, e.g. the toolbar's
-- "Complete Review" button). check_and_complete_submission_review never reaches this raise: it only
-- sets completed_at after the same helper came back empty.
CREATE OR REPLACE FUNCTION public.validate_submission_review_assign_to_student_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_unassigned_parts text[];
BEGIN
  IF NEW.rubric_id IS NULL OR NEW.submission_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_unassigned_parts := public._unassigned_assign_to_student_parts(
    NEW.submission_id, NEW.rubric_id, NEW.rubric_part_student_assignments, NULL
  );

  IF COALESCE(array_length(v_unassigned_parts, 1), 0) > 0 THEN
    RAISE EXCEPTION '%', public._unassigned_assign_to_student_message(v_unassigned_parts);
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.validate_submission_review_assign_to_student_completion() IS
  'BEFORE UPDATE on submission_reviews when completed_at goes NULL -> set: refuses the completion of a group submission review while an is_assign_to_student part has no decision (neither a student nor Skip).';

REVOKE ALL ON FUNCTION public.validate_submission_review_assign_to_student_completion() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS enforce_submission_review_assign_to_student_completion ON public.submission_reviews;
CREATE TRIGGER enforce_submission_review_assign_to_student_completion
  BEFORE UPDATE ON public.submission_reviews
  FOR EACH ROW
  WHEN (OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL)
  EXECUTE FUNCTION public.validate_submission_review_assign_to_student_completion();

-- Legacy untargeted comments on a solo submission count toward completion.
--
-- _submission_review_recompute_scores (20261213120100) attributes a NULL comment target on a
-- submission without a group to its submitter, so the check scores and shows as applied. Databases
-- where the target triggers were disabled (every one built from migrations before 20261213120100)
-- can hold such rows. The validators above and these three helpers therefore read
-- COALESCE(target_student_profile_id, sole submitter) instead of the raw target; otherwise a check
-- that already counts toward the student's score would still be reported missing. On a group
-- submission the sole target is NULL and the comparison is unchanged. The helpers are copied from
-- 20260811130100 with only that change; CREATE OR REPLACE keeps their grants (20261015120000).
CREATE OR REPLACE FUNCTION public.check_required_check_satisfied_for_uncovered(
  p_submission_review_id bigint,
  p_rubric_check_id bigint,
  p_is_individual boolean,
  p_targets uuid[],
  p_num_targets int
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  i int;
  v_target uuid;
  v_sole_target uuid;
  v_has boolean;
BEGIN
  -- FAIL CLOSED: a required check on a per-student rubric part cannot be satisfied when the
  -- submission has no students to grade. Zero targets used to share this branch with
  -- "not per-student", so any single comment on the check counted for the whole (empty) group.
  IF p_is_individual AND COALESCE(p_num_targets, 0) = 0 THEN
    RETURN false;
  END IF;

  IF NOT p_is_individual THEN
    RETURN EXISTS (
      SELECT 1 FROM submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id
        AND sc.rubric_check_id = p_rubric_check_id
        AND sc.deleted_at IS NULL
      UNION ALL
      SELECT 1 FROM submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id
        AND sfc.rubric_check_id = p_rubric_check_id
        AND sfc.deleted_at IS NULL
      UNION ALL
      SELECT 1 FROM submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id
        AND sac.rubric_check_id = p_rubric_check_id
        AND sac.deleted_at IS NULL
    );
  END IF;

  -- A solo submission's NULL comment target belongs to its submitter, as in the score recompute.
  SELECT CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END
  INTO v_sole_target
  FROM submission_reviews sr
  JOIN submissions s ON s.id = sr.submission_id
  WHERE sr.id = p_submission_review_id;

  FOR i IN 1..p_num_targets LOOP
    v_target := p_targets[i];
    SELECT EXISTS (
      SELECT 1 FROM submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id
        AND sc.rubric_check_id = p_rubric_check_id
        AND sc.deleted_at IS NULL
        AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
      UNION ALL
      SELECT 1 FROM submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id
        AND sfc.rubric_check_id = p_rubric_check_id
        AND sfc.deleted_at IS NULL
        AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
      UNION ALL
      SELECT 1 FROM submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id
        AND sac.rubric_check_id = p_rubric_check_id
        AND sac.deleted_at IS NULL
        AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
    ) INTO v_has;
    IF NOT v_has THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.criteria_min_satisfied_for_uncovered(
  p_submission_review_id bigint,
  p_rubric_criteria_id bigint,
  p_min int,
  p_is_individual boolean,
  p_targets uuid[],
  p_num_targets int
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  i int;
  v_target uuid;
  v_sole_target uuid;
  v_count int;
BEGIN
  -- FAIL CLOSED: a per-student minimum cannot be verified with no students to grade. Zero targets
  -- used to fall back to the submission-wide count, which answers a different question.
  IF p_is_individual AND COALESCE(p_num_targets, 0) = 0 THEN
    RETURN false;
  END IF;

  IF NOT p_is_individual THEN
    SELECT COUNT(DISTINCT rc.id)
    INTO v_count
    FROM rubric_checks rc
    WHERE rc.rubric_criteria_id = p_rubric_criteria_id
      AND EXISTS (
        SELECT 1 FROM submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id
          AND sc.rubric_check_id = rc.id
          AND sc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id
          AND sfc.rubric_check_id = rc.id
          AND sfc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id
          AND sac.rubric_check_id = rc.id
          AND sac.deleted_at IS NULL
      );
    RETURN v_count >= p_min;
  END IF;

  -- A solo submission's NULL comment target belongs to its submitter, as in the score recompute.
  SELECT CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END
  INTO v_sole_target
  FROM submission_reviews sr
  JOIN submissions s ON s.id = sr.submission_id
  WHERE sr.id = p_submission_review_id;

  FOR i IN 1..p_num_targets LOOP
    v_target := p_targets[i];
    SELECT COUNT(DISTINCT rc.id)
    INTO v_count
    FROM rubric_checks rc
    WHERE rc.rubric_criteria_id = p_rubric_criteria_id
      AND EXISTS (
        SELECT 1 FROM submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id
          AND sc.rubric_check_id = rc.id
          AND sc.deleted_at IS NULL
          AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
        UNION ALL
        SELECT 1 FROM submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id
          AND sfc.rubric_check_id = rc.id
          AND sfc.deleted_at IS NULL
          AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
        UNION ALL
        SELECT 1 FROM submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id
          AND sac.rubric_check_id = rc.id
          AND sac.deleted_at IS NULL
          AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
      );
    IF v_count < p_min THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.criteria_max_satisfied_for_uncovered(
  p_submission_review_id bigint,
  p_rubric_criteria_id bigint,
  p_max int,
  p_is_individual boolean,
  p_targets uuid[],
  p_num_targets int
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  i int;
  v_target uuid;
  v_sole_target uuid;
  v_count int;
BEGIN
  -- FAIL CLOSED: a per-student maximum cannot be verified with no students to grade. Zero targets
  -- used to fall back to the submission-wide count, which answers a different question.
  IF p_is_individual AND COALESCE(p_num_targets, 0) = 0 THEN
    RETURN false;
  END IF;

  IF NOT p_is_individual THEN
    SELECT COUNT(DISTINCT rc.id)
    INTO v_count
    FROM rubric_checks rc
    WHERE rc.rubric_criteria_id = p_rubric_criteria_id
      AND EXISTS (
        SELECT 1 FROM submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id
          AND sc.rubric_check_id = rc.id
          AND sc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id
          AND sfc.rubric_check_id = rc.id
          AND sfc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id
          AND sac.rubric_check_id = rc.id
          AND sac.deleted_at IS NULL
      );
    RETURN v_count <= p_max;
  END IF;

  -- A solo submission's NULL comment target belongs to its submitter, as in the score recompute.
  SELECT CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END
  INTO v_sole_target
  FROM submission_reviews sr
  JOIN submissions s ON s.id = sr.submission_id
  WHERE sr.id = p_submission_review_id;

  FOR i IN 1..p_num_targets LOOP
    v_target := p_targets[i];
    SELECT COUNT(DISTINCT rc.id)
    INTO v_count
    FROM rubric_checks rc
    WHERE rc.rubric_criteria_id = p_rubric_criteria_id
      AND EXISTS (
        SELECT 1 FROM submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id
          AND sc.rubric_check_id = rc.id
          AND sc.deleted_at IS NULL
          AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
        UNION ALL
        SELECT 1 FROM submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id
          AND sfc.rubric_check_id = rc.id
          AND sfc.deleted_at IS NULL
          AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
        UNION ALL
        SELECT 1 FROM submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id
          AND sac.rubric_check_id = rc.id
          AND sac.deleted_at IS NULL
          AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
      );
    IF v_count > p_max THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;
